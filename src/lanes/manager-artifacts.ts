import { join } from "node:path";
import type { LaneManagerDeps } from "./manager-types";
import { preserveFileEvidence } from "./progress-evidence";

/**
 * Copies the lane's recorded file evidence to `<artifactsDir>/<lane>/artifacts/<sha256>` before its worktree is
 * removed. A file that changed is a warning in the lane's history (`artifact_drift`), a copy that failed too
 * (`artifact_copy_failed`); neither stops the removal — nothing would ever clean the worktree up again. Never throws.
 */
export async function preserveLaneArtifacts(
	deps: Pick<LaneManagerDeps, "store" | "log" | "lanesDir">,
	name: string,
	worktree: string,
): Promise<void> {
	const { store, log, lanesDir } = deps;
	const lane = store.getLane(name);
	const files = lane?.meta.evidence?.filter((entry) => "file" in entry) ?? [];
	if (lane === undefined || lanesDir === undefined || files.length === 0) return;
	try {
		const kept = await preserveFileEvidence(worktree, join(lanesDir, name, "artifacts"), lane.meta.evidence ?? []);
		for (const problem of kept.problems) {
			log.warn(problem.event, { lane: name, detail: problem.detail });
			store.patchLane(name, { event: problem.event, detail: problem.detail }, {});
		}
		store.patchLane(name, undefined, { evidence: kept.evidence });
	} catch (error) {
		log.warn("artifact_copy_failed", { lane: name, error: String(error) });
		store.patchLane(name, { event: "artifact_copy_failed", detail: String(error) }, {});
	}
}
