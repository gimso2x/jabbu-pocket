import { branchProblem } from "../ref-safety";

export function assertBranchSafe(branch: string): void {
	const problem = branchProblem(branch);
	if (problem !== undefined) throw new Error(`unsafe branch: ${branch} (${problem})`);
}
