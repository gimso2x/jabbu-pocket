// Preservation of a lane's file evidence: the recorded `<worktree>/<파일>` copies kept in
// `<lanesDir>/<레인>/artifacts/` before the worktree goes. Split out of `progress-evidence.ts` (line ratchet):
// the verifier lives there, the copy that runs at landing time lives here.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { verifyProgressEvidence } from "./progress-evidence";
import type { LaneFileEvidence, LaneProgressEvidence } from "./progress-evidence-types";

/** A file evidence that could not be kept: `artifact_drift` (the file changed or is gone) or `artifact_copy_failed`. */
export interface ArtifactProblem {
	event: "artifact_drift" | "artifact_copy_failed";
	detail: string;
}

const hashFile = async (path: string): Promise<string> => {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
};

/**
 * Copies the lane's file evidence from its worktree to `<artifactsDir>/<sha256>` just before the worktree goes. A file
 * that no longer has the recorded hash (or is no longer a plain file in the worktree) is not copied (`artifact_drift`);
 * a copy that fails or reads back with another hash is dropped (`artifact_copy_failed`). Never throws: the caller
 * removes the worktree whatever came out. `evidence` returns with `preserved` set on the files that were kept.
 */
export async function preserveFileEvidence(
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
		const current = await verifyProgressEvidence(worktree, { file: entry.file });
		if (!current.ok || !("file" in current.value) || current.value.sha256 !== entry.sha256) {
			problems.push({
				event: "artifact_drift",
				detail: `${entry.file}: ${current.ok ? "content changed since it was reported" : current.reason}`,
			});
			kept.push(entry);
			continue;
		}
		const target = join(artifactsDir, entry.sha256);
		// An unpredictable temp name: a link or FIFO planted at a guessed `<sha256>.tmp` is never opened, and
		// the rename still replaces a symlink standing at the target instead of following it.
		const temp = `${target}.tmp-${randomUUID()}`;
		try {
			await mkdir(artifactsDir, { recursive: true });
			await copyFile(resolve(worktree, entry.file), temp);
			if ((await hashFile(temp)) !== entry.sha256) throw new Error("hash differs after the copy");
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
