import { dirname } from "node:path";
import { conversationSessionFiles, summarizeSessionFiles, type UsageTotals } from "../turn/usage";
import type { LaneMeta, LaneRow } from "./status";

/**
 * Totals token and cost across every session JSONL of the lane's origin directory (all epochs and subagents).
 * Reads directly from disk using summarizeSessionFiles without modifying any ledger table. A remote lane's session
 * files live on its host, so its cost is unknown here — `undefined`, never a false $0 from the empty local dir.
 */
export async function laneCost(
	lane: Pick<LaneRow, "sessionDir"> & { meta?: Pick<LaneMeta, "host"> },
): Promise<UsageTotals | undefined> {
	if (lane.meta?.host !== undefined) return undefined;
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
