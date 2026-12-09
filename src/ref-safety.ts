const BRANCH_MAX = 200;
/** What git's ref format forbids (space and control characters, `~ ^ : ? * [ \`) plus shell metacharacters and format controls. */
const FORBIDDEN_CHARS = /[\p{Cc}\p{Cf}\s~^:?*[\]\\'"`$;&|<>(){}!#]/u;
export const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Absolute, shell-inert path: it is interpolated into ssh command lines, so nothing else is accepted. */
export const TASK_PATH_PATTERN = /^\/[A-Za-z0-9_./-]+$/;

/**
 * Why `branch` must not reach git or a remote shell, `undefined` when it may: `git check-ref-format --branch`'s rules
 * (Hangul and other letters pass) plus no leading `-`, no whitespace, control or shell metacharacter.
 */
export function branchProblem(branch: string): string | undefined {
	if (branch === "" || branch.length > BRANCH_MAX) return `브랜치 이름 길이가 1~${BRANCH_MAX}자가 아님`;
	if (branch.startsWith("-")) return "브랜치 이름이 -로 시작함";
	if (branch === "HEAD") return "브랜치 이름이 HEAD임(git이 브랜치 이름으로 거부함)";
	if (FORBIDDEN_CHARS.test(branch)) return "브랜치 이름에 공백·제어문자·셸 메타문자나 git이 거부하는 문자가 있음";
	if (branch.includes("..") || branch.includes("//") || branch.includes("@{") || branch === "@")
		return "브랜치 이름에 .. // @{ 같은 git이 거부하는 꼴이 있음";
	if (branch.startsWith("/") || branch.endsWith("/") || branch.endsWith("."))
		return "브랜치 이름이 /로 시작하거나 /·.로 끝남";
	if (branch.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock")))
		return "브랜치 이름의 한 부분이 .로 시작하거나 .lock으로 끝남";
	return undefined;
}

/** Why `base` must not reach git, `undefined` when it may: a commit id, or a ref under the branch-name safety rules. */
export function baseProblem(base: string): string | undefined {
	if (COMMIT_ID.test(base)) return undefined;
	// `HEAD` is a ref, not a branch name: the default base (`DEFAULT_BASE`) and a valid `taskSpec.base`.
	if (base === "HEAD") return undefined;
	return branchProblem(base)?.replace("브랜치 이름", "기준 ref");
}
