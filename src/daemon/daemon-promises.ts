// Promise watch: an answer that told the owner a time ("30분 뒤에 결과 알려드릴게요") is read once its delivery is
// confirmed; when the deadline (plus a grace) passes and the model has said or armed nothing since, one `[자동 후속]`
// turn goes into that conversation. Rules only, no model reads an answer (docs/architecture.md §10, I27). The idea
// follows Cataly's `src/relay/promise.rs` (MIT, https://github.com/vntrevx/Cataly): watch confirmed posts only, close
// when a later turn of the same conversation answered, wake once.
import { randomBytes } from "node:crypto";
import { DiscordCallError, DiscordRateLimitedError } from "../channel/discord-errors";
import { cutCodePointSafe, errorFields } from "../channel/text";
import { sentAfterOf } from "../core/mailbox-stop";
import { AUTO_FOLLOWUP_PREFIX, isAutoFollowupRow, isAutonomousRow, originalIdOf } from "../core/mailbox-types";
import { threadRefOfOrigin } from "../core/normalize";
import { parseChatOrigin } from "../core/origin-key";
import { findPromises } from "../core/promise-parse";
import { COMMAND_OP_REF, parseCommand } from "../core/types";
import { discordSentAt } from "../discord/backfill";
import { escapeDiscordMarkdown } from "../discord/format";
import type { Logger } from "../log";
import { redact } from "../redact";
import { INTERIM_INFIX, type Store } from "../store/db";
import type { DeliveryRow } from "../store/db-rows";
import type { PromiseRow, PromiseScope, TurnInboundRow } from "../store/promises";
import { formatLocal } from "../time";
import type { DaemonContext } from "./daemon-context";
import { ingestOwnerText } from "./daemon-owner-ingest";
import { TIMER_TURN_HEAD } from "./daemon-timers";
import { isSideOpRef } from "./restart";

/** How long past its deadline a promise waits for a late answer before the wake. */
export const PROMISE_GRACE_MS = 5 * 60_000;
/** Longest summary of the promising sentence kept and put into the wake text. */
const SAID_MAX = 160;
/** Wake attempts of one promise: a post that keeps failing closes it instead of retrying for a week. */
const WAKE_ATTEMPTS_MAX = 5;
/** How long a claimed wake whose marker post has not become an inbound row yet is left alone before it counts as lost. */
export const WAKE_RECONCILE_GRACE_MS = 10 * 60_000;
/** Reads of one confirmed answer tried before it is given up on (the first one at confirm time, the others in sweeps). */
const READ_ATTEMPTS_MAX = 5;
/** Head of the wake's turn text: builds it, and tells its turn apart from other `[자동 후속]` reports. */
const WAKE_TURN_HEAD = `${AUTO_FOLLOWUP_PREFIX}] 약속 감시 #`;
/** A fired timer's text goes on with its label and `#<n>`: a job whose own name starts with `타이머` does not. */
const TIMER_COUNT = /^[^\n]* #\d+(?:: | — )/;

/** The turn's op ref of a delivery: an interim delivery of a still-running turn carries `<op>:interim:<n>`. */
const turnOpOf = (opRef: string): string => {
	const at = opRef.indexOf(INTERIM_INFIX);
	return at < 0 ? opRef : opRef.slice(0, at);
};

/** Op refs of answers that are not an owner turn's: chat commands, notices, side posts, compaction notices. */
const isTurnOp = (turnOp: string): boolean =>
	!COMMAND_OP_REF.test(turnOp) && !isSideOpRef(turnOp) && !turnOp.startsWith("compact:");

/**
 * An injected `[자동 후속` report whose answer tells the owner something (a detached job's end, a lane landing, an apply
 * receipt): not a turn the promise watch or a timer opened, nor a peer's. A resume row lost its head, so it is classed
 * by the row the restart cut (unknown original: not news). A failed turn's notice is no answer.
 */
function isReportRow(store: Store, row: TurnInboundRow): boolean {
	if (row.peerUserId !== null || row.state === "failed_notified" || !isAutoFollowupRow(row)) return false;
	const id = originalIdOf(row.platformMessageId);
	const text = (id === row.platformMessageId ? row.textRef : store.getInbound(id)?.textRef)?.trimStart();
	return (
		text !== undefined &&
		!text.startsWith(WAKE_TURN_HEAD) &&
		!(text.startsWith(TIMER_TURN_HEAD) && TIMER_COUNT.test(text))
	);
}

/**
 * The inbound rows of an owner's turn answered by `turnOp`; `undefined` for any other answer (a command, a notice, a
 * turn the bot opened itself: a peer's message, `[자동 후속]`). Rows `alsoCounts` accepts pass like the owner's.
 */
function ownerTurnOf(
	store: Store,
	originKey: string,
	turnOp: string,
	alsoCounts: (row: TurnInboundRow) => boolean = () => false,
): TurnInboundRow[] | undefined {
	if (!isTurnOp(turnOp)) return undefined;
	const turn = store.promises.turnInbound(originKey, turnOp);
	return turn.length === 0 || turn.some((row) => isAutonomousRow(originKey, row) && !alsoCounts(row))
		? undefined
		: turn;
}

/**
 * Whether the owner ended `turn` with `!stop` or `/new` since it started: its answer may be confirmed only afterwards.
 * A command sent before the turn and read late does not count.
 */
function stoppedSince(store: Store, originKey: string, turn: readonly TurnInboundRow[]): boolean {
	const lead = turn.reduce((first, row) => (row.inboundId < first.inboundId ? row : first));
	const started = Math.min(...turn.flatMap((row) => row.dispatchedAt ?? []));
	return store.promises.ownerRowsAfter(originKey, lead.inboundId, started).some((row) => {
		const kind = parseCommand(row.textRef)?.kind;
		return (
			(kind === "stop" || kind === "new") && !sentAfterOf(discordSentAt, row.platformMessageId)(lead.platformMessageId)
		);
	});
}

/** Where a promise made in `originKey` counts as kept another way: its thread and its channel. */
function scopeOf(originKey: string): PromiseScope | undefined {
	const ref = parseChatOrigin(originKey);
	return ref === undefined
		? undefined
		: { threadRef: threadRefOfOrigin(originKey), conversationId: ref.conversationId };
}

/**
 * A delivery just became `confirmed`: reads the promises of its text and stores them (all of one answer in one
 * transaction). Only the answer of an owner's turn in a chat conversation counts: not a command or notice (core
 * announcements), a monitor or a lane (no chat origin), nor a turn the bot opened itself (a peer's
 * message, `[자동 후속]`). A turn that already armed a follow-up row or a monitor of this conversation kept its word
 * another way, or one the owner stopped since, stores nothing. The same delivery read again stores nothing new, and a sentence the same turn
 * already promised in the same words (interim, then final answer) is one promise. Logs the ids and times, never the text.
 */
export function registerPromises(store: Store, delivery: DeliveryRow, now: number, zone: string, log: Logger): void {
	const { originKey } = delivery;
	const turnOp = turnOpOf(delivery.opRef);
	const scope = scopeOf(originKey);
	if (scope === undefined) return;
	const turn = ownerTurnOf(store, originKey, turnOp);
	if (turn === undefined) return;
	const found = findPromises(delivery.body, now, zone);
	if (found.length === 0) return;
	if (stoppedSince(store, originKey, turn)) {
		log.info("promise_skipped", { origin: originKey, delivery: delivery.deliveryId, reason: "stopped" });
		return;
	}
	const since = Math.min(delivery.createdAt, ...turn.flatMap((row) => row.dispatchedAt ?? []));
	if (store.promises.coveredSince(scope, since)) {
		log.info("promise_skipped", { origin: originKey, delivery: delivery.deliveryId, reason: "covered" });
		return;
	}
	const epoch = store.getOrigin(originKey)?.epoch ?? 0;
	const ids = store.promises.insertAll(
		found.map((promise) => ({
			originKey,
			deliveryId: delivery.deliveryId,
			sentence: promise.sentence,
			turnOp,
			epoch,
			said: cutCodePointSafe(redact(promise.said), SAID_MAX),
			dueAt: promise.dueAt,
			since,
			now,
		})),
	);
	for (const id of ids) log.info("promise_registered", { id, origin: originKey });
}

/** Confirmed answers whose read failed (a busy ledger): the instant the owner had each and the reads tried; sweeps read them again. */
const unread = new WeakMap<Store, Map<number, { at: number; tries: number }>>();
const unreadOf = (store: Store): Map<number, { at: number; tries: number }> => {
	const known = unread.get(store);
	if (known !== undefined) return known;
	const made = new Map<number, { at: number; tries: number }>();
	unread.set(store, made);
	return made;
};

/** Rate-limited promise wakes waiting out Discord's `retryAfterMs` before retrying (in-memory; a restart retries sooner). */
const wakeRetryAfter = new WeakMap<Store, Map<number, number>>();
const wakeRetryAfterOf = (store: Store): Map<number, number> => {
	const known = wakeRetryAfter.get(store);
	if (known !== undefined) return known;
	const made = new Map<number, number>();
	wakeRetryAfter.set(store, made);
	return made;
};

/**
 * The read at confirm time. A read is bookkeeping beside the ledger's confirm, which must not fail for it, so a
 * failure is logged and the answer is queued for the sweep to read again (the deadline still counts from `now`).
 */
export function readPromises(store: Store, delivery: DeliveryRow, now: number, zone: string, log: Logger): void {
	try {
		registerPromises(store, delivery, now, zone, log);
	} catch (error) {
		log.warn("promise_register_failed", { id: delivery.deliveryId, ...errorFields(error) });
		unreadOf(store).set(delivery.deliveryId, { at: now, tries: 1 });
	}
}

/** Reads again the answers whose read failed; one that keeps failing is dropped after {@link READ_ATTEMPTS_MAX} reads. */
function retryUnread(ctx: DaemonContext, store: Store): void {
	const queue = unreadOf(store);
	for (const [deliveryId, entry] of [...queue]) {
		const delivery = store.getDelivery(deliveryId);
		if (delivery === undefined || delivery.state !== "confirmed") {
			queue.delete(deliveryId);
			continue;
		}
		try {
			registerPromises(store, delivery, entry.at, ctx.options.config.timezone, ctx.log);
			queue.delete(deliveryId);
		} catch (error) {
			entry.tries += 1;
			ctx.log.warn("promise_register_failed", { id: deliveryId, tries: entry.tries, ...errorFields(error) });
			if (entry.tries >= READ_ATTEMPTS_MAX) queue.delete(deliveryId);
		}
	}
}

/**
 * Whether an owner's turn other than the promising one, or an injected report turn ({@link isReportRow}), answered in
 * the same conversation after the promise.
 */
function followedUp(store: Store, row: PromiseRow): boolean {
	return store.promises.laterConfirmedOps(row.originKey, row.deliveryId).some((opRef) => {
		const turnOp = turnOpOf(opRef);
		return (
			turnOp !== row.turnOp &&
			ownerTurnOf(store, row.originKey, turnOp, (inbound) => isReportRow(store, inbound)) !== undefined
		);
	});
}

/**
 * Why a due promise needs no wake, or `undefined` when it does. `running`: its own turn has not ended, so this sweep
 * leaves it alone (a turn a dead daemon left behind is settled at the next start).
 */
function closeReasonOf(
	store: Store,
	row: PromiseRow,
): "followed" | "covered" | "origin_gone" | "origin_reset" | "running" | undefined {
	const origin = store.getOrigin(row.originKey);
	if (origin === undefined || parseChatOrigin(row.originKey) === undefined) return "origin_gone";
	if (origin.epoch !== row.epoch) return "origin_reset";
	const running = store.promises
		.turnInbound(row.originKey, row.turnOp)
		.some((inbound) => inbound.state === "sending" || inbound.state === "dispatched");
	if (running) return "running";
	if (followedUp(store, row)) return "followed";
	const scope = scopeOf(row.originKey);
	if (scope !== undefined && store.promises.coveredSince(scope, row.since)) return "covered";
	return undefined;
}

/** The turn text of the wake: the promise, the deadline and what to do about it. */
function wakeText(ctx: DaemonContext, row: PromiseRow): string {
	const due = formatLocal(row.dueAt, ctx.options.config.timezone);
	return `${WAKE_TURN_HEAD}${row.id} — 기한 ${due}: 이 대화에서 "${row.said}"라고 약속했는데 기한이 지나도록 후속 답이 없습니다. 약속을 지키거나, 지킬 수 없으면 이유를 오너에게 알리세요.`;
}

/** One due promise: leaves it, closes it, or claims the wake in the ledger first and then puts the turn into the conversation. */
async function settleOne(ctx: DaemonContext, row: PromiseRow): Promise<void> {
	const store = ctx.store;
	const ref = parseChatOrigin(row.originKey);
	if (store === undefined) return;
	const now = ctx.clock.now();
	const close = (reason: Parameters<typeof store.promises.close>[1]): void => {
		if (store.promises.close(row.id, reason, now))
			ctx.log.info("promise_closed", { id: row.id, origin: row.originKey, reason });
	};
	const reason = closeReasonOf(store, row);
	if (reason === "running") return;
	if (reason !== undefined || ref === undefined) return close(reason ?? "origin_gone");
	if (row.attempts >= WAKE_ATTEMPTS_MAX) return close("wake_failed");
	if (!store.promises.claim(row.id, now)) return;
	const channel = ref.conversationId;
	let markerPosted = false;
	const posted: { ts?: string; onPosted?: (markerTs: string) => void } = {
		onPosted: (markerTs) => {
			markerPosted = true;
			store.promises.recordMarker(row.id, `${channel}:${markerTs}`);
		},
	};
	const marker = `🧪 inject ${randomBytes(6).toString("hex")}\n> ${escapeDiscordMarkdown(`약속 감시 #${row.id}`)}`;
	const woken = (): void => {
		if (store.promises.markWoken(row.id, ctx.clock.now()))
			ctx.log.info("promise_woken", { id: row.id, origin: row.originKey });
	};
	try {
		const { outcome } = await ingestOwnerText(
			ctx,
			{ channel, threadTs: ref.threadId, kind: ref.kind, injected: true },
			wakeText(ctx, row),
			marker,
			undefined,
			posted,
		);
		if (outcome === "recorded" || outcome === "duplicate") return woken();
		ctx.log.warn("promise_wake_rejected", { id: row.id, outcome });
	} catch (error) {
		// The turn was recorded and only a later step threw: the wake reached the conversation, so it counts as sent.
		if (posted.ts !== undefined && store.getInbound(`${channel}:${posted.ts}`) !== undefined) return woken();
		// The thread is gone or the bot lost access to it: no later sweep can wake it either.
		if (
			error instanceof DiscordCallError &&
			(error.code === 10003 || error.code === 50001 || (error.kind === "definitive" && error.status === 404))
		) {
			ctx.log.warn("promise_thread_gone", { id: row.id, ...errorFields(error) });
			return close("thread_gone");
		}
		if (!markerPosted && error instanceof DiscordRateLimitedError) {
			const retryAfterMs = Math.max(0, error.retryAfterMs);
			wakeRetryAfterOf(store).set(row.id, ctx.clock.now() + retryAfterMs);
			ctx.log.warn("promise_wake_rate_limited", {
				id: row.id,
				retry_after_ms: retryAfterMs,
				global: error.global,
			});
		} else {
			ctx.log.warn("promise_wake_failed", { id: row.id, ...errorFields(error) });
		}
	}
	// The marker is up but the wake did not get in: it stays claimed, and the reconcile of a later sweep decides (it
	// may still become an inbound row; waking again now would wake twice).
	if (markerPosted) return;
	// Nothing was posted: back to waiting, the next sweep tries again (a bounded number of times).
	store.promises.release(row.id);
}

/**
 * A wake claimed and not finished (the daemon stopped mid-wake, or the marker post never became a turn): delivered when
 * its marker post became an inbound row, else it never reached the conversation and waits again. A claim younger than
 * {@link WAKE_RECONCILE_GRACE_MS} is left alone: the inbound row of a marker that is up may only be late, and waking
 * again would wake twice.
 */
function reconcileWaking(ctx: DaemonContext, store: Store): void {
	const now = ctx.clock.now();
	for (const row of store.promises.waking()) {
		if (row.markerTs !== null && store.getInbound(row.markerTs) !== undefined) {
			if (store.promises.markWoken(row.id, now)) ctx.log.info("promise_woken", { id: row.id, origin: row.originKey });
		} else if (row.claimedAt === null || now - row.claimedAt >= WAKE_RECONCILE_GRACE_MS) store.promises.release(row.id);
	}
}

/**
 * Sweep step: every promise whose deadline plus grace has passed closes or wakes, once. Nothing is claimed, closed or
 * posted while the daemon drains or the bot is frozen. A freeze still lets `retryUnread` run (its queue lives only in
 * memory, and it only records promises) and `reconcileWaking` (ledger bookkeeping of wakes already claimed: a released
 * one is posted only by the loop below, after the thaw).
 */
export async function sweepPromises(ctx: DaemonContext): Promise<void> {
	const store = ctx.store;
	const draining = (): boolean => ctx.router?.draining === true;
	if (store === undefined || draining()) return;
	retryUnread(ctx, store);
	reconcileWaking(ctx, store);
	const now = ctx.clock.now();
	const deferred = wakeRetryAfterOf(store);
	for (const [id, until] of deferred) if (until <= now) deferred.delete(id);
	for (const row of store.promises.due(now, PROMISE_GRACE_MS)) {
		// Checked per row: a drain or freeze that began during the previous row's post must leave this one unclaimed.
		if (draining() || ctx.frozen() !== undefined) return;
		if ((deferred.get(row.id) ?? 0) > now) continue;
		await settleOne(ctx, row);
	}
}
