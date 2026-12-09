import { randomBytes } from "node:crypto";
import { errorFields } from "../channel/text";
import { parseThreadRef, TOP_LEVEL_TS, threadRefOf } from "../core/normalize";
import { parseChatOrigin } from "../core/origin-key";
import { isReportOrigin, reportThreadPattern } from "../ops/apply";
import { adapterOfThread, type DaemonContext } from "./daemon-context";
import {
	fireDueTimers,
	settleMissedTimers,
	skipMissedCronTimer,
	timerExpiryText,
	timerSkippedText,
} from "./daemon-timers";
import { NOTIFY_OP_PREFIX } from "./restart";

export interface NotifyRequest {
	origin: string;
	text: string;
	thread?: string | undefined;
	stamp?: string | undefined;
}

/**
 * IPC `notify` (`apply --report-plain`): one bot post in `thread` (or at the top level) of a report origin, put on the
 * delivery ledger like an answer under `notify:<stamp>` — no inbound row, no turn, no omp session; a same stamp no-ops.
 */
export function recordReportNotice(
	ctx: DaemonContext,
	request: NotifyRequest,
): { ok: true; opRef: string } | { ok: false; error: string } {
	const store = ctx.store;
	if (store === undefined) return { ok: false, error: "daemon not started" };
	const { origin, thread } = request;
	const ref = parseChatOrigin(origin);
	if (ref === undefined || !isReportOrigin(origin))
		return { ok: false, error: `notify origin must be discord/(dm|ch)/<id>: ${origin}` };
	if (thread !== undefined && !reportThreadPattern().test(thread))
		return { ok: false, error: `notify thread is not a message id: ${thread}` };
	if (!ctx.adapters.has(ref.platform)) return { ok: false, error: `${ref.platform} is not configured` };
	const text = request.text.trim();
	if (text === "") return { ok: false, error: "notify needs a non-empty text" };
	const opRef = `${NOTIFY_OP_PREFIX}${request.stamp ?? randomBytes(6).toString("hex")}`;
	store.recordAnswer({
		originKey: origin,
		opRef,
		threadRef: threadRefOf(ref.conversationId, thread ?? TOP_LEVEL_TS),
		parts: [text],
	});
	ctx.log.info("notify_recorded", { origin, opRef });
	return { ok: true, opRef };
}

/** Re-derives the title word of threads whose open follow-ups changed while no turn of them ran. Never throws. */
export async function settleThreads(ctx: DaemonContext, threadRefs: Iterable<string>): Promise<void> {
	for (const threadRef of new Set(threadRefs)) {
		try {
			await adapterOfThread(ctx, threadRef)?.settleThread?.(threadRef);
		} catch (error) {
			ctx.log.warn("followup_settle_failed", { thread: threadRef, ...errorFields(error) });
		}
	}
}

/**
 * Sweep step: every open row past its time closes together with its one warning line (the same transaction), then the
 * threads that no longer wait settle. A repeated sweep or a restart finds the rows closed and warns no more. Timers
 * bracket it: undelivered occurrences settle first (so no expiry text closes them), due ones fire last.
 */
export async function sweepFollowups(ctx: DaemonContext): Promise<void> {
	const store = ctx.store;
	if (store === undefined) return;
	const io = { notice: recordReportNotice, settle: settleThreads };
	await settleMissedTimers(ctx, io);
	const now = ctx.clock.now();
	const touched: string[] = [];
	for (const id of store.followups.dueIds(now)) {
		// A cron timer past its window skips just the missed occurrence (the series stays armed); only a
		// one-shot or a wait closes here. The skip warning is recorded inside the move's transaction (the
		// `expire()` pattern): a notice that fails to record throws, the move rolls back, and the next sweep
		// retries it instead of losing the warning forever.
		let skipped: ReturnType<typeof skipMissedCronTimer>;
		try {
			skipped = skipMissedCronTimer(ctx, id, now, (row, nextAt) => {
				const parsed = parseThreadRef(row.threadRef);
				const notice = recordReportNotice(ctx, {
					origin: row.origin,
					thread: parsed?.threadTs,
					text: timerSkippedText(ctx, row, nextAt),
				});
				if (!notice.ok) throw new Error(`skip notice not recorded: ${notice.error}`);
			});
		} catch (error) {
			ctx.log.warn("followup_skip_notice_failed", { id, ...errorFields(error) });
			continue;
		}
		if (skipped !== undefined) continue;
		const row = store.followups.expire(id, now, (expired) => {
			const parsed = parseThreadRef(expired.threadRef);
			const minutes = Math.round((expired.expiresAt - expired.armedAt) / 60_000);
			const notice = recordReportNotice(ctx, {
				origin: expired.origin,
				thread: parsed?.threadTs,
				text:
					expired.setAt === null
						? `⚠️ ${expired.label} 자동 후속이 ${minutes}분 안에 안 왔습니다`
						: timerExpiryText(ctx, expired),
			});
			// A notice that fails to record throws, so the close rolls back and the next sweep retries it
			// instead of losing the warning forever (the `expire()` hook already runs inside its transaction).
			if (!notice.ok) throw new Error(`expiry notice not recorded: ${notice.error}`);
		});
		if (row !== undefined) touched.push(row.threadRef);
	}
	await settleThreads(ctx, touched);
	await fireDueTimers(ctx, io);
}
