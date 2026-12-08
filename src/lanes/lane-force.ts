import { type FreezeState, frozenMessage } from "../ops/freeze";
import type { ApprovalDetail, ApprovalOrigin, ApprovalResult } from "../safety/approval";
import { LaneInputError } from "./manager-constants";

/** What a forced lane start asks of the manager: the approval card and the freeze switch (`LaneManagerDeps` slices). */
interface LaneForceSeams {
	requestApproval?(request: {
		channel: string;
		summary: string;
		detail: ApprovalDetail;
		origin: ApprovalOrigin;
		signal: AbortSignal;
	}): Promise<ApprovalResult>;
	frozen?: () => FreezeState | undefined;
}

const FORCE_START_SUMMARY = "시작 거부 사유를 무시하고 레인을 강행 시작합니다";
const FORCE_START_IMPACT = "승인하면 거부 사유를 무시하고 레인의 worktree와 워커를 시작합니다(중간에 실패할 수 있음)";

/** A forced lane start past a capacity/quota/pool refusal asks the owner on a card; only an explicit 승인 counts,
 * and a freeze that began while the card was up stops the start. */
export async function confirmLaneForce(
	deps: LaneForceSeams,
	input: { force?: boolean; parentOrigin?: string; channel: string; borrowThread?: { threadId: string } },
	reasons: readonly string[],
): Promise<boolean> {
	if (input.force !== true || deps.requestApproval === undefined || input.parentOrigin === undefined) return false;
	const answer = await deps.requestApproval({
		channel: input.channel,
		summary: FORCE_START_SUMMARY,
		detail: { action: reasons.join("\n"), impact: FORCE_START_IMPACT },
		origin: {
			originKey: input.parentOrigin,
			channel: input.channel,
			...(input.borrowThread === undefined ? {} : { threadTs: input.borrowThread.threadId }),
		},
		// No external abort source: the card still ends on the broker's own timeout.
		signal: new AbortController().signal,
	});
	if (answer !== "approved") return false;
	const frozenNow = deps.frozen?.();
	if (frozenNow !== undefined) throw new LaneInputError(frozenMessage(frozenNow));
	return true;
}
