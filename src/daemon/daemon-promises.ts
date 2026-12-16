// Promise watch: an answer that told the owner a time ("30분 뒤에 결과 알려드릴게요") is read once its delivery is
// confirmed; when the deadline (plus a grace) passes and the model has said or armed nothing since, one `[자동 후속]`
// turn goes into that conversation. Rules only, no model reads an answer (docs/architecture.md §10, I27). The idea
// follows Cataly's `src/relay/promise.rs` (MIT, https://github.com/vntrevx/Cataly): watch confirmed posts only, close
// when a later turn of the same conversation answered, wake once.
import { randomBytes } from "node:crypto";
import { DiscordCallError } from "../channel/discord-errors";
import { cutCodePointSafe, errorFields } from "../channel/text";
import { isAutonomousRow } from "../core/mailbox-types";
import { threadRefOfOrigin } from "../core/normalize";
import { parseChatOrigin } from "../core/origin-key";
import { findPromises } from "../core/promise-parse";
import { COMMAND_OP_REF } from "../core/types";
import { escapeDiscordMarkdown } from "../discord/format";
import type { Logger } from "../log";
import { redact } from "../redact";
import { INTERIM_INFIX, type Store } from "../store/db";
import type { DeliveryRow } from "../store/db-rows";
import type { PromiseRow } from "../store/promises";
import { formatLocal } from "../time";
import type { DaemonContext } from "./daemon-context";
import { ingestOwnerText } from "./daemon-task-land-entry";
import { isSideOpRef } from "./restart";

/** How long past its deadline a promise waits for a late answer before the wake. */
export const PROMISE_GRACE_MS = 5 * 60_000;
/** Longest summary of the promising sentence kept and put into the wake text. */
const SAID_MAX = 160;
/** Wake attempts of one promise: a post that keeps failing closes it instead of retrying for a week. */
const WAKE_ATTEMPTS_MAX = 5;

/** The turn's op ref of a delivery: an interim delivery of a still-running turn carries `<op>:interim:<n>`. */
const turnOpOf = (opRef: string): string => {
	const at = opRef.indexOf(INTERIM_INFIX);
	return at < 0 ? opRef : opRef.slice(0, at);
};

/** Op refs of answers that are not an owner turn's: chat commands, notices, side posts, compaction notices. */
const isTurnOp = (turnOp: string): boolean =>
	!COMMAND_OP_REF.test(turnOp) && !isSideOpRef(turnOp) && !turnOp.startsWith("compact:");

/**
 * A delivery just became `confirmed`: reads the promises of its text and stores them. Only the answer of an owner's
 * turn in a chat conversation counts: not a command or notice (core announcements), a monitor, a lane or a `[TASK]`
 * (no chat origin), nor a turn the bot opened itself (a peer's message, `[자동 후속]`). A turn that already armed a
 * follow-up row or a monitor kept its word another way, so nothing is stored. The same delivery read again stores
 * nothing new. Logs the ids and times, never the text.
 */
export function registerPromises(store: Store, delivery: DeliveryRow, now: number, zone: string, log: Logger): void {
	const { originKey } = delivery;
	const turnOp = turnOpOf(delivery.opRef);
	if (parseChatOrigin(originKey) === undefined || !isTurnOp(turnOp)) return;
	const turn = store.promises.turnInbound(originKey, turnOp);
	if (turn.length === 0 || turn.some((row) => isAutonomousRow(originKey, row))) return;
	const found = findPromises(delivery.body, now, zone);
	if (found.length === 0) return;
	const since = Math.min(delivery.createdAt, ...turn.flatMap((row) => row.dispatchedAt ?? []));
	if (store.promises.coveredSince(threadRefOfOrigin(originKey), since)) {
		log.info("promise_skipped", { origin: originKey, delivery: delivery.deliveryId, reason: "covered" });
		return;
	}
	const epoch = store.getOrigin(originKey)?.epoch ?? 0;
	for (const promise of found) {
		const said = cutCodePointSafe(redact(promise.said), SAID_MAX);
		const id = store.promises.insert({
			originKey,
			deliveryId: delivery.deliveryId,
			sentence: promise.sentence,
			epoch,
			said,
			dueAt: promise.dueAt,
			since,
			now,
		});
		if (id !== undefined) log.info("promise_registered", { id, origin: originKey, due: promise.dueAt });
	}
}

/** Whether a turn other than the promising one answered in the same conversation after the promise. */
function followedUp(store: Store, row: PromiseRow): boolean {
	const promisedOp = turnOpOf(store.getDelivery(row.deliveryId)?.opRef ?? "");
	return store.promises.laterConfirmedOps(row.originKey, row.deliveryId).some((opRef) => {
		const turnOp = turnOpOf(opRef);
		return turnOp !== promisedOp && isTurnOp(turnOp) && store.promises.turnInbound(row.originKey, turnOp).length > 0;
	});
}

/** Why a due promise needs no wake, or `undefined` when it does. */
function closeReasonOf(
	store: Store,
	row: PromiseRow,
): "followed" | "covered" | "origin_gone" | "origin_reset" | undefined {
	const origin = store.getOrigin(row.originKey);
	if (origin === undefined || parseChatOrigin(row.originKey) === undefined) return "origin_gone";
	if (origin.epoch !== row.epoch) return "origin_reset";
	if (followedUp(store, row)) return "followed";
	if (store.promises.coveredSince(threadRefOfOrigin(row.originKey), row.since)) return "covered";
	return undefined;
}

/** The turn text of the wake: the promise, the deadline and what to do about it. */
function wakeText(ctx: DaemonContext, row: PromiseRow): string {
	const due = formatLocal(row.dueAt, ctx.options.config.timezone);
	return `[자동 후속] 약속 감시 #${row.id} — 기한 ${due}: 이 대화에서 "${row.said}"라고 약속했는데 기한이 지나도록 후속 답이 없습니다. 약속을 지키거나, 지킬 수 없으면 이유를 오너에게 알리세요.`;
}

/** One due promise: closes it, or claims the wake in the ledger first and then puts the turn into the conversation. */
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
	if (reason !== undefined || ref === undefined) return close(reason ?? "origin_gone");
	if (row.attempts >= WAKE_ATTEMPTS_MAX) return close("wake_failed");
	if (!store.promises.claim(row.id)) return;
	const channel = ref.conversationId;
	const posted: { ts?: string; onPosted?: (markerTs: string) => void } = {
		onPosted: (markerTs) => store.promises.recordMarker(row.id, `${channel}:${markerTs}`),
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
		ctx.log.warn("promise_wake_failed", { id: row.id, ...errorFields(error) });
	}
	// Not delivered: back to waiting, the next sweep tries again (a bounded number of times).
	store.promises.release(row.id);
}

/**
 * A wake claimed before the daemon stopped: delivered when its marker post became an inbound row, else it never
 * reached the conversation and waits again. Never wakes twice.
 */
function reconcileWaking(ctx: DaemonContext, store: Store): void {
	for (const row of store.promises.waking()) {
		if (row.markerTs !== null && store.getInbound(row.markerTs) !== undefined) {
			if (store.promises.markWoken(row.id, ctx.clock.now()))
				ctx.log.info("promise_woken", { id: row.id, origin: row.originKey });
		} else store.promises.release(row.id);
	}
}

/** Sweep step: every promise whose deadline plus grace has passed closes or wakes, once; nothing wakes while the daemon drains. */
export async function sweepPromises(ctx: DaemonContext): Promise<void> {
	const store = ctx.store;
	const draining = (): boolean => ctx.router?.draining === true;
	if (store === undefined || draining()) return;
	reconcileWaking(ctx, store);
	for (const row of store.promises.due(ctx.clock.now(), PROMISE_GRACE_MS)) {
		// A drain that began during the previous row's post must not claim (and so lose) this one.
		if (draining()) return;
		await settleOne(ctx, row);
	}
}
