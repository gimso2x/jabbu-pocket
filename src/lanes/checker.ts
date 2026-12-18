import type { AcceptanceItem, LaneCheckRequest, LaneCheckResult } from "../lane-meta-deps";
import { checkSignalsOf } from "./signals";

/** `deferred`: the checks were not run (e.g. uncommitted changes) and this is why; otherwise every result at `head`. A
 * deferred run carries the HEAD it ran at, so the retry suppression can tell it from a run at another HEAD. */
export type LaneChecksRun = { deferred: string; head?: string } | { head: string; results: LaneCheckResult[] };

/** Every check signal of the registered criteria; a malformed block becomes one signal that fails when run. */
export function laneChecksOf(snapshot: readonly AcceptanceItem[]): LaneCheckRequest[] {
	return snapshot.flatMap((item) => {
		try {
			return checkSignalsOf(item.text).map((signal) => ({ id: item.id, signal }));
		} catch {
			return [{ id: item.id, signal: item.text.slice(item.text.lastIndexOf("[check:")) }];
		}
	});
}
