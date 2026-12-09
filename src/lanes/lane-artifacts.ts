// 레인 파일 증거의 보존: 클레임 때 기록한 `<worktree>/<파일>`의 sha256이 다시 맞는지 보고 맞는 복사본을
// `<lanesDir>/<레인>/artifacts/`에 남긴다. 레인이 원격 호스트에 있으면 host ops로 읽고, 로컬이면 fs로 읽는다.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Logger } from "../log";
import type { Store } from "../store/db";
import type { TaskHostOps } from "../tasks/host";
import type { LaneTree } from "./lane-tree";
import { laneTreeLeft } from "./lane-tree";
import { MAX_EVIDENCE_FILE_BYTES } from "./manager-constants";
import { type ArtifactProblem, preserveFileEvidence } from "./progress-evidence";
import type { LaneFileEvidence, LaneProgressEvidence } from "./progress-evidence-types";
import { defaultGit, type GitRunner } from "./verify";

/** Hashes bytes the way `preserveFileEvidence` reads back (sha256 hex). */
const hashOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/**
 * Copies the lane's file evidence from its host (`ops`) to the local artifacts dir: each recorded file is read from
 * the worktree on the lane's host, its hash is checked against the report, and only a matching copy is kept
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
 * from this machine (`ops` absent) or from the lane's host (`ops` of `lane.meta.host`). A file that changed is a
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
		const kept =
			ops === undefined
				? await preserveFileEvidence(worktree, artifactsDir, lane.meta.evidence ?? [])
				: await preserveHostEvidence(ops, worktree, artifactsDir, lane.meta.evidence ?? []);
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

/** What survived a lane-tree removal of a registry lane: the worktree is asked on the lane's host, the branch of its
 * own checkout (`remoteRepo` of the row, not the local repository). */
export function laneLeftOfRow(
	lane: { meta: { host?: string; remoteRepo?: string } },
	ops: TaskHostOps,
	git: GitRunner | undefined,
	tree: LaneTree,
): Promise<string[]> {
	const at = lane.meta.remoteRepo === undefined ? tree : { ...tree, repo: lane.meta.remoteRepo };
	return lane.meta.host === undefined || git === undefined
		? laneTreeLeft(defaultGit, at)
		: remoteLaneTreeLeft(ops, git, at);
}

/**
 * `laneTreeLeft` of a remote tree: the worktree is asked on its host, the branch of its repository. Never throws —
 * the caller (`removeLaneWorktreeOf`) promises the cleanup never throws, and an unreadable host is not a gone
 * worktree: a `pathExists` that cannot answer, or a branch check the host cannot run, reports that side as left.
 */
async function remoteLaneTreeLeft(ops: TaskHostOps, git: GitRunner, tree: LaneTree): Promise<string[]> {
	const left: string[] = [];
	let there: boolean | undefined;
	try {
		const asked = await ops.pathExists(tree.worktree);
		there = asked.ok ? asked.value : undefined;
	} catch {
		there = undefined;
	}
	if (there !== false) left.push(`worktree ${tree.worktree}`);
	let branched: boolean | undefined;
	try {
		branched = (await git(["-C", tree.repo, "rev-parse", "--verify", "-q", `refs/heads/${tree.branch}`])).code === 0;
	} catch {
		branched = undefined;
	}
	if (branched !== false) left.push(`브랜치 ${tree.branch}`);
	return left;
}

/**
 * Removes a remote lane's session dirs on its host (every `e<N>` under the lane's origin dir): the meta records
 * only the frozen `e1` dir from the start, so removing just it leaked every epoch a `/new` bump created (r70 F1).
 * The dirs come from the host's own listing, so an epoch with no files is still covered by the frozen dir itself;
 * without a listing the frozen dir is removed alone, like before. Never throws — a failure (or ops without the
 * removal) warns here and the caller reports the dir as left, like the worktree. Returns the dirs still there.
 */
export async function removeRemoteSessionDirOf(
	deps: LaneArtifactDeps,
	name: string,
	at: LaneTree,
	ops: TaskHostOps,
	dir: string,
): Promise<string[]> {
	if (ops.removeSessionDir === undefined) {
		deps.log.warn("lane_worktree_cleanup_failed", { lane: name, ...at, error: "no session dir removal" });
		return [dir];
	}
	const left: string[] = [];
	for (const epochDir of await epochDirsOf(ops, dir)) {
		try {
			await ops.removeSessionDir(epochDir);
		} catch (error) {
			deps.log.warn("lane_worktree_cleanup_failed", { lane: name, ...at, error: String(error) });
			left.push(epochDir);
		}
	}
	return left;
}

/** The epoch dirs to remove for a close: every `e<N>` the host lists under the origin dir, plus the frozen dir
 * itself (an epoch with no files leaves no listing behind). A listing the ops cannot run falls back to the
 * frozen dir alone. */
async function epochDirsOf(ops: TaskHostOps, dir: string): Promise<string[]> {
	const originDir = dirname(dir);
	const dirs = new Set<string>([dir]);
	if (ops.listRemoteSessionFileStats === undefined) return [...dirs];
	const listed = await ops.listRemoteSessionFileStats(originDir).catch(() => undefined);
	if (listed === undefined || !listed.ok) return [...dirs];
	for (const file of listed.value) dirs.add(dirname(file.path));
	return [...dirs];
}
