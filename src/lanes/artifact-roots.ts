// 파일 증거를 레인의 작업 폴더 후보(worktree 루트, 레인 cwd)에서 차례로 찾고, 같은 판정은 한 번만 남기는 보조.
import type { LaneProgressEvidence } from "../lane-meta-deps";
import type { ArtifactProblem } from "./progress-evidence";

export interface PreservedEvidence {
	evidence: LaneProgressEvidence[];
	problems: ArtifactProblem[];
}

/**
 * Runs `preserve` (one root, one entry) per file evidence over the candidate `roots` in order: the first root that
 * holds the file wins; only an `artifact_drift` moves on to the next root, and when none holds it the first root's
 * verdict is the one reported. Entries already `preserved` are kept untouched (their bytes were copied; a removed
 * worktree necessarily makes them look missing). Identical (event, detail) verdicts are returned once.
 */
export async function preserveAcrossRoots(
	roots: readonly string[],
	evidence: readonly LaneProgressEvidence[],
	preserve: (root: string, entries: LaneProgressEvidence[]) => Promise<PreservedEvidence>,
): Promise<PreservedEvidence> {
	const kept: LaneProgressEvidence[] = [];
	const problems = new Map<string, ArtifactProblem>();
	for (const entry of evidence) {
		if (!("file" in entry) || entry.preserved === true) {
			kept.push(entry);
			continue;
		}
		let chosen: PreservedEvidence | undefined;
		for (const root of roots) {
			const result = await preserve(root, [entry]);
			chosen ??= result;
			if (result.problems.every((problem) => problem.event !== "artifact_drift")) {
				chosen = result;
				break;
			}
		}
		if (chosen === undefined) {
			kept.push(entry);
			continue;
		}
		kept.push(...chosen.evidence);
		for (const problem of chosen.problems) problems.set(`${problem.event}\n${problem.detail}`, problem);
	}
	return { evidence: kept, problems: [...problems.values()] };
}
