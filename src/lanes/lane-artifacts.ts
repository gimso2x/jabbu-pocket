// 레인 파일 증거의 보존: 클레임 때 기록한 `<worktree>/<파일>`의 sha256이 다시 맞는지 보고 맞는 복사본을
// `<lanesDir>/<레인>/artifacts/`에 남긴다. host ops가 주어지면 그것으로 읽고, 없으면 fs로 읽는다.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LaneFileEvidence, LaneProgressEvidence } from "../lane-meta-deps";
import type { Logger } from "../log";
import type { Store } from "../store/db";
import type { TaskHostOps } from "../tasks/host";
import { preserveAcrossRoots } from "./artifact-roots";
import { MAX_EVIDENCE_FILE_BYTES } from "./manager-constants";
import { type ArtifactProblem, preserveFileEvidence } from "./progress-evidence";

/** Hashes bytes the way `preserveFileEvidence` reads back (sha256 hex). */
const hashOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/**
 * Copies the lane's file evidence through the host `ops` to the local artifacts dir: each recorded file is read from
 * the worktree, its hash is checked against the report, and only a matching copy is kept
 * (`preserved`). A file that changed or is gone is `artifact_drift`, a copy that fails is `artifact_copy_failed` —
 * like the local twin below; neither stops the removal.
 */
async function preserveHostEvidence(
	ops: TaskHostOps,
	worktree: string,
	artifactsDir: string,
	evidence: readonly LaneProgressEvidence[],
): Promise<{ evidence: LaneProgressEvidence[]; problems: ArtifactProblem[] }> {
	const problems: ArtifactProblem[] = [];
	const kept: LaneProgressEvidence[] = [];
	for (const entry of evidence) {
		if (!("file" in entry)) {
			kept.push(entry);
			continue;
		}
		// A hash check first when the ops can hash without pulling the file: a file that only grew past the
		// read cap is unchanged, not drift — the read below would mislabel it. A hash match then only fetches
		// the bytes to copy; a file past the read cap cannot be pulled, which is a copy failure, not drift.
		let verified = false;
		if (ops.hashFile !== undefined) {
			const hashed = await ops.hashFile(join(worktree, entry.file), worktree, MAX_EVIDENCE_FILE_BYTES);
			if (!hashed.ok || hashed.value === undefined || hashed.value !== entry.sha256) {
				problems.push({
					event: "artifact_drift",
					detail: `${entry.file}: ${!hashed.ok ? hashed.error : hashed.value === undefined ? "file is gone" : "content changed since it was reported"}`,
				});
				kept.push(entry);
				continue;
			}
			verified = true;
		}
		const read = await ops.readBytes(join(worktree, entry.file), worktree);
		if (!read.ok || read.value === undefined || (!verified && hashOf(read.value) !== entry.sha256)) {
			problems.push({
				event: verified ? "artifact_copy_failed" : "artifact_drift",
				detail: `${entry.file}: ${!read.ok ? read.error : read.value === undefined ? "file is gone" : "content changed since it was reported"}`,
			});
			kept.push(entry);
			continue;
		}
		const target = join(artifactsDir, entry.sha256);
		const temp = `${target}.tmp-${randomUUID()}`;
		try {
			await mkdir(artifactsDir, { recursive: true });
			await writeFile(temp, read.value);
			await rename(temp, target);
			const copied: LaneFileEvidence = { ...entry, preserved: true };
			kept.push(copied);
		} catch (error) {
			await rm(temp, { force: true }).catch(() => undefined);
			problems.push({ event: "artifact_copy_failed", detail: `${entry.file}: ${String(error)}` });
			kept.push(entry);
		}
	}
	return { evidence: kept, problems };
}

/** What evidence preservation needs of the caller: the registry rows, the warn log and `<jabbu home>/lanes`. */
export interface LaneArtifactDeps {
	store: Pick<Store, "getLane" | "patchLane">;
	log: Pick<Logger, "warn">;
	lanesDir?: string;
}

/**
 * Copies the lane's recorded file evidence to `<lanesDir>/<lane>/artifacts/<sha256>` before its worktree is removed —
 * through the host `ops` given, or from the local fs (`ops` absent). A file that changed is a
 * warning in the lane's history (`artifact_drift`), a copy that failed too (`artifact_copy_failed`); neither stops
 * the removal — nothing would ever clean the worktree up again. Never throws.
 */
export async function preserveLaneArtifacts(
	deps: LaneArtifactDeps,
	name: string,
	worktree: string,
	ops?: TaskHostOps,
): Promise<void> {
	const lane = deps.store.getLane(name);
	const files = lane?.meta.evidence?.filter((entry) => "file" in entry) ?? [];
	if (lane === undefined || deps.lanesDir === undefined || files.length === 0) return;
	const artifactsDir = join(deps.lanesDir, name, "artifacts");
	try {
		// The work folder is the worktree root or the lane cwd (`worktree/<sub>`): the entry may be relative to either.
		const roots = [...new Set([worktree, lane.meta.worktree ?? worktree, lane.cwd])];
		const kept = await preserveAcrossRoots(roots, lane.meta.evidence ?? [], (root, entries) =>
			ops === undefined
				? preserveFileEvidence(root, artifactsDir, entries)
				: preserveHostEvidence(ops, root, artifactsDir, entries),
		);
		for (const problem of kept.problems) {
			deps.log.warn(problem.event, { lane: name, detail: problem.detail });
			deps.store.patchLane(name, { event: problem.event, detail: problem.detail }, {});
		}
		deps.store.patchLane(name, undefined, { evidence: kept.evidence });
	} catch (error) {
		deps.log.warn("artifact_copy_failed", { lane: name, error: String(error) });
		deps.store.patchLane(name, { event: "artifact_copy_failed", detail: String(error) }, {});
	}
}
