// The delivery loop every adapter shares: claim → send → confirm/fail/defer → finish the thread's status once sent,
// or once the ledger gave up on it (ambiguous, retries spent, expired). The platform part (how one delivery is posted,
// whether its post path is rate limited) is the `DeliverySender`.
import type { Logger } from "../log";
import { classifyStorageError } from "../store/sqlite-error";
import { type DeliveryResolution, type DeliverySendResult, failedDelivery } from "./delivery-result";
import { failureNoticeBody } from "./failure-notice";
import type { RetryAfterGate } from "./retry";
import { errorFields, errorText, type FinalOutcome } from "./text";
import type { AdapterClock, DeliveryItem, DeliveryRetry, DeliverySource, FateOf } from "./types";

export { type DeliveryResolution, type DeliverySendResult, failedDelivery };

export interface DeliverySender {
	/** Whether this platform's post path is rate limited right now; `delivery` narrows it to that delivery's destination. */
	isBlocked(delivery?: DeliveryItem): boolean;
	/** When the current block ends (the retry time of a delivery deferred by it). */
	blockedUntil(delivery?: DeliveryItem): number;
	/** The error text a delivery deferred by the block carries. */
	blockedReason(): string;
	send(delivery: DeliveryItem): Promise<DeliverySendResult>;
	/** After the confirm: the thread's status message and reactions are finished. */
	afterSent(delivery: DeliveryItem): Promise<void>;
	/** The answer will not be sent (ambiguous, retries spent, expired): the status ends as undelivered. Never for a defer. */
	afterUndelivered(delivery: DeliveryItem): Promise<void>;
	/** Checks an ambiguously failed post against the platform's channel history. Absent: the failure stays held. */
	resolveAmbiguous?(
		delivery: DeliveryItem,
		failed: Extract<DeliverySendResult, { kind: "failed" }>,
	): Promise<DeliveryResolution> | DeliveryResolution;
}

/** An adapter's status finish (`finishStatus`), and whether it tracks a running status of an origin in a thread. */
export interface StatusFinisher {
	finishStatus(
		threadRef: string,
		originKey: string,
		outcome: FinalOutcome,
		action: "delete" | "update",
		fateOf?: FateOf,
	): Promise<void>;
	/** Absent: every thread of the delivery is finished, tracked or not. */
	tracks?(threadRef: string, originKey: string): boolean;
	/** Whether an earlier delivery for this thread is held (`failed_ambiguous`). Absent: the finish never downgrades. */
	hasHeld?(threadRef: string, beforeDeliveryId: number): boolean | Promise<boolean>;
	/** `DeliverySource.rowFate`: what of a thread this delivery ends. Absent: all of it. */
	rowFate?: DeliverySource["rowFate"];
}

/**
 * The status finish every adapter's `afterSent`/`afterUndelivered` runs: the answer's thread and every thread its op
 * closed (steered messages sit in their own threads) end ✅/⚠️ (`sent`) or `⚠️ 답을 보내지 못했습니다` (`undelivered`);
 * threads of rows the op discarded end 🚫 취소됨. Only the thread holding a sent answer (and its footer) drops the status
 * message; the others keep the label. An interim delivery leaves the running status alone. Only the delivery's origin's,
 * and of those only the messages this delivery settles (`rowFate`): a turn still running beside it keeps its status.
 */
export async function finishDeliveryStatus(
	delivery: DeliveryItem,
	result: "sent" | "undelivered",
	finisher: StatusFinisher,
): Promise<void> {
	if (delivery.keepStatus) return;
	const outcome: FinalOutcome =
		result === "undelivered" ? "undelivered" : failureNoticeBody(delivery.body) ? "failed" : "done";
	const cancelled = new Set(delivery.cancelThreadRefs ?? []);
	const rowFate = finisher.rowFate;
	const fateOf = rowFate && ((rowId: string) => rowFate(delivery.deliveryId, rowId));
	// One thread's failed finish must not abandon the rest: the delivery is already settled in the ledger, so
	// no later pump retries this finish. The first error still surfaces to the caller's per-delivery catch.
	let firstError: unknown;
	for (const threadRef of new Set([delivery.threadRef, ...(delivery.finishThreadRefs ?? [])])) {
		if (delivery.finishUntracked === false && finisher.tracks?.(threadRef, delivery.originKey) === false) continue;
		// A sent answer must not stamp ✅ on a thread whose earlier delivery is still held: the turn is not whole.
		const held = outcome === "done" && (await finisher.hasHeld?.(threadRef, delivery.deliveryId)) === true;
		const final = cancelled.has(threadRef) ? "cancelled" : held ? "failed" : outcome;
		const action = threadRef === delivery.threadRef && (final === "done" || final === "failed") ? "delete" : "update";
		await finisher.finishStatus(threadRef, delivery.originKey, final, action, fateOf).catch((error) => {
			firstError ??= error;
		});
	}
	if (firstError !== undefined) throw firstError;
}

/**
 * The sender half every adapter shares around its own `send`: the post route's block (one `RetryAfterGate` key) and
 * the status finish after a confirm or once the answer is given up.
 */
export function deliverySender(options: {
	gate: RetryAfterGate;
	/**
	 * The gate key the post path is parked under: one fixed key, or one per delivery (`chat.postMessage`, `post:<channelId>`).
	 * A per-delivery key gets `undefined` for the pump's pre-batch check and must answer a key that is never parked.
	 */
	key: string | ((delivery: DeliveryItem | undefined) => string);
	/** The error text a delivery deferred by the block carries (the platform's own wording). */
	blockedReason: string;
	send(delivery: DeliveryItem): Promise<DeliverySendResult>;
	/** `sent`: the answer is out; `undelivered`: the ledger gave up on it. */
	finish(delivery: DeliveryItem, result: "sent" | "undelivered"): Promise<void>;
	resolveAmbiguous?: DeliverySender["resolveAmbiguous"];
}): DeliverySender {
	const { gate, key, send, finish, resolveAmbiguous } = options;
	return {
		isBlocked: (delivery) => gate.isBlocked(typeof key === "function" ? key(delivery) : key),
		blockedUntil: (delivery) => gate.untilOf(typeof key === "function" ? key(delivery) : key) ?? gate.clock.now(),
		blockedReason: () => options.blockedReason,
		send,
		afterSent: (delivery) => finish(delivery, "sent"),
		afterUndelivered: (delivery) => finish(delivery, "undelivered"),
		...(resolveAmbiguous === undefined ? {} : { resolveAmbiguous }),
	};
}

export { answerFooter } from "./answer-footer";

export interface DeliveryPumpOptions {
	source: DeliverySource;
	sender: DeliverySender;
	clock: AdapterClock;
	log: Logger;
}

const PUMP_BATCH_BUDGET_MS = 30_000; // under the 45s sweep-stalled gate; the rest wait for the next sweep
export class DeliveryPump {
	readonly #options: DeliveryPumpOptions;

	constructor(options: DeliveryPumpOptions) {
		this.#options = options;
	}

	/**
	 * Claims due deliveries and sends them. Does nothing while the post path is blocked; a block that starts mid-batch
	 * (a 429) sends the rest of the batch back unsent to wait for it. Returns how many were confirmed.
	 */
	async pump(): Promise<number> {
		const { source, sender, clock } = this.#options;
		// Finishing a status does not post an answer, so expired rows are finished even while posting is blocked.
		await this.#finishExpired();
		if (sender.isBlocked()) return 0;
		let confirmed = 0;
		const startedAt = clock.now();
		const claimed = await source.claimDue();
		for (const [index, delivery] of claimed.entries()) {
			if (clock.now() - startedAt >= PUMP_BATCH_BUDGET_MS) {
				const rest = claimed.slice(index).map((d) => d.deliveryId);
				await this.#ledger(delivery, "release", () => source.releaseClaimed?.(rest));
				break;
			}
			if (sender.isBlocked(delivery)) {
				const retry = { at: sender.blockedUntil(delivery), sentParts: delivery.sentParts ?? 0 };
				await this.#defer(delivery, sender.blockedReason(), retry);
				continue;
			}
			// An earlier answer for this thread is still waiting (a definitive backoff): this one waits behind it
			// instead of overtaking it (round 42 D-F3). Back to pending as it was, no redelivered mark.
			if ((await source.hasEarlierPending?.(delivery.threadRef, delivery.deliveryId)) === true) {
				await this.#ledger(delivery, "release", () => source.releaseClaimed?.([delivery.deliveryId]));
				continue;
			}
			// The claim holds it in flight; a send that throws may have posted some parts, so it is ambiguous (never resent blindly).
			if (await this.#deliver(delivery)) confirmed += 1;
		}
		return confirmed;
	}

	/** Sends one delivery, resolving an ambiguous failure from platform history when the sender supports it. */
	async #deliver(delivery: DeliveryItem): Promise<boolean> {
		const { sender } = this.#options;
		let current = delivery;
		for (;;) {
			const result = await sender.send(current).catch((err: unknown) => failedDelivery(err, current.sentParts ?? 0));
			if (result.kind === "deferred") {
				await this.#defer(current, errorText(result.error), result.retry);
				return false;
			}
			if (result.kind === "sent") return this.#confirm(current, result.parts, result.path);
			if (result.outcome === "ambiguous" && sender.resolveAmbiguous !== undefined) {
				const step = await this.#checkAmbiguous(current, result);
				if (step.action === "retry") {
					current = step.delivery;
					continue;
				}
				if (step.action === "confirm") return this.#confirm(current, step.parts);
				if (step.action === "stop") return false;
			}
			await this.#fail(current, result);
			return false;
		}
	}

	/** The three things an ambiguous failure can turn into after the sender checks channel history. */
	async #checkAmbiguous(
		delivery: DeliveryItem,
		failed: Extract<DeliverySendResult, { kind: "failed" }>,
	): Promise<
		| { action: "retry"; delivery: DeliveryItem }
		| { action: "confirm"; parts: number }
		| { action: "fail" }
		| { action: "stop" }
	> {
		const { sender, source, log } = this.#options;
		if (sender.resolveAmbiguous === undefined) return { action: "fail" };
		let resolution: DeliveryResolution;
		try {
			resolution = await sender.resolveAmbiguous(delivery, failed);
		} catch (err) {
			log.warn("delivery_history_check_failed", { id: delivery.deliveryId, error: errorText(err) });
			return { action: "fail" };
		}
		const baseSent = delivery.sentParts ?? 0;
		if (resolution.kind === "posted") {
			// History confirmed exactly the one part that failed to post: one more than the failed result's count, of the
			// answer's own part count, and a top-level answer that goes on needs its first part's id to reply under.
			const attempt = failed.attempt;
			const replyTs = resolution.replyTs ?? failed.replyTs ?? delivery.replyTs ?? undefined;
			const valid =
				attempt !== undefined &&
				Number.isInteger(resolution.parts) &&
				resolution.parts === attempt.parts &&
				Number.isInteger(failed.sentParts) &&
				failed.sentParts >= baseSent &&
				resolution.sentParts === failed.sentParts + 1 &&
				resolution.sentParts <= resolution.parts &&
				(resolution.sentParts === resolution.parts || !attempt.topLevel || replyTs !== undefined);
			if (!valid) return { action: "fail" };
			const resumed: DeliveryItem = {
				...delivery,
				sentParts: resolution.sentParts,
				...(replyTs === undefined ? {} : { replyTs }),
			};
			if (resolution.sentParts === resolution.parts) return { action: "confirm", parts: resolution.parts };
			// Write-ahead: the confirmed part is on the row before the rest goes out, so a crash keeps it.
			if (source.recordProgress === undefined) return { action: "fail" };
			const written = await this.#ledger(delivery, "progress", () =>
				source.recordProgress?.(delivery.deliveryId, resolution.sentParts, replyTs),
			);
			if (written !== null) return { action: "stop" };
			log.info("delivery_history_confirmed", {
				id: delivery.deliveryId,
				sent_parts: resolution.sentParts,
				parts: resolution.parts,
			});
			return { action: "retry", delivery: resumed };
		}
		if (resolution.kind === "unknown") return { action: "fail" };
		if (delivery.autoResent === true || source.recordAutoResend === undefined) return { action: "fail" };
		if (!Number.isInteger(failed.sentParts) || failed.sentParts < baseSent) return { action: "fail" };
		const written = await this.#ledger(delivery, "auto_resend", () =>
			source.recordAutoResend?.(delivery.deliveryId, failed.sentParts, failed.replyTs),
		);
		if (written !== null) return { action: "stop" };
		log.info("delivery_auto_resend", { id: delivery.deliveryId, sent_parts: failed.sentParts });
		return {
			action: "retry",
			delivery: {
				...delivery,
				autoResent: true,
				sentParts: failed.sentParts,
				...(failed.replyTs === undefined ? {} : { replyTs: failed.replyTs }),
			},
		};
	}

	/** Confirms a sent (or history-confirmed) delivery, logs it, and finishes its thread status. */
	async #confirm(delivery: DeliveryItem, parts: number, path?: string): Promise<boolean> {
		const { source, sender, log } = this.#options;
		const confirmError = await this.#ledger(delivery, "confirm", () => source.confirm(delivery.deliveryId));
		if (confirmError !== null) {
			// The status finishes only after a real confirm, even for an idempotent sender (round 42 D-F2): the
			// row stays inflight for the sweep recovery to repost and confirm again.
			if (source.repostIsIdempotent !== true) await this.#fail(delivery, failedDelivery(confirmError, parts));
			return false;
		}
		log.info("delivery_sent", {
			id: delivery.deliveryId,
			parts,
			...(path === undefined ? {} : { path }),
			redelivered: delivery.redelivered,
		});
		await sender.afterSent(delivery).catch((err: unknown) => {
			// The answer is out and confirmed with its parts; only the status finish failed.
			log.warn("delivery_after_sent_failed", { id: delivery.deliveryId, parts, error: errorText(err) });
		});
		return true;
	}

	/**
	 * A failed send: an ambiguous one, or a definitive one whose ledger write says its retries are spent, ends the
	 * thread's status as undelivered. A definitive failure with retries left waits for them.
	 */
	async #fail(delivery: DeliveryItem, failed: Extract<DeliverySendResult, { kind: "failed" }>): Promise<void> {
		const { error, outcome, sentParts, replyTs } = failed;
		const { source, log } = this.#options;
		log.warn("delivery_failed", { id: delivery.deliveryId, sent_parts: sentParts, outcome, error });
		let gaveUp = outcome === "ambiguous";
		const written = await this.#ledger(delivery, "fail", async () => {
			if ((await source.fail(delivery.deliveryId, error, outcome, sentParts, replyTs)) === true) gaveUp = true;
		});
		if (written === null && gaveUp) await this.#undelivered(delivery);
	}

	/** Rows the ledger expired since the last pump: their threads' statuses end as undelivered. */
	async #finishExpired(): Promise<void> {
		const { source, log } = this.#options;
		if (source.takeExpired === undefined) return;
		// A `.catch()` on the call misses a synchronous throw (`takeExpired` is synchronous in the daemon's
		// store), so the pump would reject instead of finishing the expired rows: `await` inside try/catch.
		let expired: DeliveryItem[];
		try {
			expired = await source.takeExpired();
		} catch (err) {
			log.error("delivery_take_expired_failed", { ...errorFields(err) });
			return;
		}
		for (const delivery of expired) {
			log.warn("delivery_expired", { id: delivery.deliveryId });
			await this.#undelivered(delivery);
		}
	}

	/** The answer is not going out: a status finish that throws is one warn line, never a stop of the batch. */
	async #undelivered(delivery: DeliveryItem): Promise<void> {
		await this.#options.sender.afterUndelivered(delivery).catch((err: unknown) => {
			this.#options.log.warn("delivery_undelivered_finish_failed", { id: delivery.deliveryId, error: errorText(err) });
		});
	}

	/** Back to pending until the block ends; `retry.sentParts` messages of it are already posted. A defer past the
	 * freshness window expires the row instead: like `#fail`'s gave-up path, its status ends as undelivered. */
	async #defer(delivery: DeliveryItem, error: string, retry: DeliveryRetry): Promise<void> {
		const { source, clock, log } = this.#options;
		log.warn("delivery_deferred", {
			id: delivery.deliveryId,
			sent_parts: retry.sentParts,
			error,
			retry_in_ms: Math.max(0, retry.at - clock.now()),
		});
		let expired = false;
		const written = await this.#ledger(delivery, "defer", async () => {
			expired = (await source.defer(delivery.deliveryId, error, retry)) === true;
		});
		if (written === null && expired) {
			log.warn("delivery_expired", { id: delivery.deliveryId });
			await this.#undelivered(delivery);
		}
	}

	/** One ledger write (confirm/fail/defer/release/auto_resend/progress): a throw (SQLITE_FULL/BUSY) is logged and the batch goes on; the row stays in flight as claimed, which the next start recovers. Null when it wrote, the error when it threw. */
	async #ledger(delivery: DeliveryItem, call: string, write: () => Promise<unknown> | unknown): Promise<unknown> {
		try {
			await write();
			return null;
		} catch (err) {
			const fields = { id: delivery.deliveryId, call, kind: classifyStorageError(err), ...errorFields(err) };
			this.#options.log.error("delivery_ledger_failed", fields);
			return err;
		}
	}
}
