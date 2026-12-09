import type { BranchRule } from "../config";
import { branchProblem } from "../ref-safety";
import { TaskSpecError } from "./spec-error";

export function assertBranchSafe(branch: string): void {
	const problem = branchProblem(branch);
	if (problem !== undefined) throw new Error(`unsafe branch: ${branch} (${problem})`);
}

/** `taskSpec.branch` as given: a non-empty string, trimmed; `undefined` when absent. */
export function parseBranchArg(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim() === "")
		throw new TaskSpecError("taskSpec.branch는 비어 있지 않은 문자열이어야 합니다");
	return value.trim();
}

const stripSlashes = (path: string): string => path.replace(/\/+$/, "");
const under = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`);

/** The rule covering `repo`: the longest `repoPrefix` that contains it on a path boundary and does not `exclude` it. */
export function branchRuleFor(rules: readonly BranchRule[] | undefined, repo: string): BranchRule | undefined {
	const path = stripSlashes(repo);
	let best: BranchRule | undefined;
	for (const rule of rules ?? []) {
		const prefix = stripSlashes(rule.repoPrefix);
		if (!under(path, prefix) || (rule.exclude ?? []).some((skip) => under(path, stripSlashes(skip)))) continue;
		if (best === undefined || prefix.length > stripSlashes(best.repoPrefix).length) best = rule;
	}
	return best;
}

/**
 * The branch a new task gets: `branch` when given (and, under a rule, matching it), else `undefined` for the default
 * `task/<TASKID>`; throws the reason (with the rule's example) when the branch is refused.
 */
export function resolveTaskBranch(
	rules: readonly BranchRule[] | undefined,
	repo: string,
	branch: string | undefined,
): string | undefined {
	const rule = branchRuleFor(rules, repo);
	if (rule === undefined && branch === undefined) return undefined;
	if (rule !== undefined) {
		if (branch === undefined)
			throw new Error(`이 저장소는 브랜치 이름 규칙이 있어 taskSpec.branch가 필요합니다. 형식 예: ${rule.example}`);
		if (!new RegExp(rule.pattern).test(branch))
			throw new Error(`taskSpec.branch가 저장소 규칙에 맞지 않습니다: ${branch}. 형식 예: ${rule.example}`);
	}
	const problem = branch === undefined ? undefined : branchProblem(branch);
	if (problem !== undefined) throw new Error(`taskSpec.branch를 쓸 수 없습니다: ${branch} (${problem})`);
	return branch;
}
