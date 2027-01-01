// 레인 파일 증거의 보존: 클레임 때 기록한 `<worktree>/<파일>`의 sha256이 다시 맞는지 보고 맞는 복사본을
// `<lanesDir>/<레인>/artifacts/`에 남긴다. host ops가 주어지면 그것으로 읽고, 없으면 fs로 읽는다.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LaneFileEvidence, LaneProgressEvidence } from "../lane-meta-deps";
import type { Logger } from "../log";
import type { Store } from "../store/db";
import { preserveAcrossRoots } from "./artifact-roots";
import type { LaneHostOps } from "./host";
import { MAX_EVIDENCE_FILE_BYTES } from "./manager-constants";
import { type ArtifactProblem, preserveFileEvidence, verifyProgressEvidence } from "./progress-evidence";

/** Hashes bytes the way `preserveFileEvidence` reads back (sha256 hex). */
const hashOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/**
 * Copies the lane's file evidence through the host `ops` to the local artifacts dir: each recorded file is read from
 * the worktree, its hash is checked against the report, and only a matching copy is kept
 * (`preserved`). A file that changed or is gone is `artifact_drift`, a copy that fails is `artifact_copy_failed` —
 * like the local twin below; neither stops the removal.
 */
async function preserveHostEvidence(
	ops: LaneHostOps,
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

/** The outcome of archiving a lone root `PROGRESS.md` before its lane worktree goes. */
export type ProgressArchiveResult = { ok: true; sha256: string } | { ok: false; reason: string };

/** What `archiveLaneProgress` needs: the registry rows, the info/warn log and `<jabbu home>/lanes`. */
export interface LaneProgressArchiveDeps {
	store: Pick<Store, "getLane" | "patchLane">;
	log: Pick<Logger, "info" | "warn">;
	lanesDir?: string;
}

/**
 * Keeps the lane worktree's root `PROGRESS.md` at `<lanesDir>/<lane>/artifacts/<sha256>` before cleanup removes the
 * worktree: verified as a regular file inside the worktree and within the size cap, written and hash-checked (or
 * reused when the same hash is already kept on disk), and recorded in `lane.meta.evidence` as `preserved`. Never
 * throws: a failure is a warn log and a reason the caller turns into a refused cleanup.
 */
export async function archiveLaneProgress(
	deps: LaneProgressArchiveDeps,
	name: string,
	worktree: string,
): Promise<ProgressArchiveResult> {
	const failed = (reason: string): ProgressArchiveResult => {
		deps.log.warn("lane_progress_archive_failed", { lane: name, reason });
		return { ok: false, reason };
	};
	try {
		if (deps.lanesDir === undefined) return failed("lanesDir가 없습니다");
		const lane = deps.store.getLane(name);
		if (lane === undefined) return failed("레인 기록을 찾지 못했습니다");
		const verified = await verifyProgressEvidence(worktree, { file: "PROGRESS.md" });
		if (!verified.ok) return failed(verified.reason);
		if (!("file" in verified.value)) return failed("PROGRESS.md 증거 형식이 아닙니다");
		const { sha256 } = verified.value;
		const artifactsDir = join(deps.lanesDir, name, "artifacts");
		const kept = await preserveFileEvidence(worktree, artifactsDir, [{ file: "PROGRESS.md", sha256 }]);
		const archived = kept.evidence.find(
			(entry): entry is LaneFileEvidence => "file" in entry && entry.file === "PROGRESS.md" && entry.preserved === true,
		);
		if (archived === undefined) return failed(kept.problems[0]?.detail ?? "PROGRESS.md 보관본을 확인하지 못했습니다");
		const entry: LaneFileEvidence = { file: "PROGRESS.md", sha256, preserved: true };
		const evidence = lane.meta.evidence ?? [];
		// A cleanup asks twice; the same file archived once already is recorded.
		if (
			evidence.some((item) => "file" in item && item.file === "PROGRESS.md" && item.sha256 === sha256 && item.preserved)
		)
			return { ok: true, sha256 };
		const updated = evidence.some((item) => "file" in item && item.file === "PROGRESS.md")
			? evidence.map((item) => ("file" in item && item.file === "PROGRESS.md" ? entry : item))
			: [...evidence, entry];
		deps.store.patchLane(name, undefined, { evidence: updated });
		deps.log.info("lane_progress_archived", { lane: name, sha256 });
		return { ok: true, sha256 };
	} catch (error) {
		return failed(String(error));
	}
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
	ops?: LaneHostOps,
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
