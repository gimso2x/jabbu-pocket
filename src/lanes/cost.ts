import { dirname } from "node:path";
import { conversationSessionFiles, summarizeSessionFiles, type UsageTotals } from "../turn/usage";
import { type LaneCostLane, type LaneCostRemoteSeams, remoteLaneCost } from "./cost-remote";

/**
 * Totals token and cost across every session JSONL of the lane's origin directory (all epochs and subagents).
 * Reads directly from disk using summarizeSessionFiles without modifying any ledger table. A lane on a
 * `dispatchHosts` host reads its totals from the host instead; an unreachable host is `undefined` (unknown),
 * never $0.
 */
export async function laneCost(lane: LaneCostLane, seams?: LaneCostRemoteSeams): Promise<UsageTotals | undefined> {
	if (lane.meta?.host !== undefined) return remoteLaneCost(lane, seams);
	if (!lane.sessionDir) {
		return {
			calls: 0,
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			costTotal: 0,
			files: 0,
			badLines: 0,
		};
	}
	const originDir = dirname(lane.sessionDir);
	const files = conversationSessionFiles(originDir);
	return summarizeSessionFiles(files);
}
