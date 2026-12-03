import type { JabbuConfig } from "../config";
import { ownerSilenceFallbackMinutes, silenceFailedNotice, silenceNotice, silencePrompt } from "../owner-silence";
import type { TaskJudgement } from "./checker";
import type { TaskLedger, TaskRow } from "./ledger";
import { blockedNoticeKey, silenceNoticeKey } from "./sweeper-notices";

/**
 * A reversible owner question (`needs_owner: yes` + `fallback_ok: yes` + `recommend`) the owner left unanswered for
 * `ownerSilenceFallbackMinutes` after its card went up: the agent gets one prompt to go on with the recommendation and
 * the thread one line. Keyed by the block and its reason in the ledger (recorded only after the line went out, so a
 * failed post is tried again on the next sweep). A frozen bot or a paused task waits.
 */
export async function silenceFallback(
	deps: { ledger: TaskLedger; config?: Pick<JabbuConfig, "ownerSilenceFallbackMinutes">; frozen: boolean },
	act: { remind(text: string): Promise<boolean>; post(text: string): Promise<boolean> },
	row: TaskRow,
	judgement: TaskJudgement,
	since: number,
	now: number,
): Promise<string | undefined> {
	const { ledger } = deps;
	const minutes = deps.config === undefined ? 0 : ownerSilenceFallbackMinutes(deps.config);
	const recommend = judgement.decision.recommend;
	if (minutes <= 0 || !judgement.needsOwner || !judgement.decision.fallbackOk || recommend === "") return undefined;
	const fresh = ledger.require(row.taskId);
	if (deps.frozen || ledger.isPaused(fresh)) return undefined;
	const askedAt = fresh.notices[blockedNoticeKey(since, judgement.blockedReason)];
	if (askedAt === undefined || now - askedAt < minutes * 60_000) return undefined;
	const key = silenceNoticeKey(since, judgement.blockedReason);
	if (key in ledger.require(row.taskId).notices) return undefined;
	const sent = await act.remind(silencePrompt(minutes, recommend));
	const subject = `TASK ${row.taskId}를 `;
	const posted = await act.post(
		sent ? silenceNotice(minutes, recommend, subject) : silenceFailedNotice(minutes, recommend, subject),
	);
	if (posted) ledger.recordNotice(row.taskId, key);
	return sent ? "owner silence fallback" : "owner silence fallback failed";
}
