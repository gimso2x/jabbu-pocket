import {
	type ClaimEvidence,
	COMMIT_ARG,
	checkRepoPath,
	claimedTopLevel,
	type GitRunner,
	localReadGit,
	revParseBatch,
} from "./verify";

/**
 * The full sha `evidence.commit` names (`HEAD` included) in the lane's own repository, so a later check does not
 * depend on where `HEAD` points then. Undefined when the claimed repo is not the lane's, the commit argument is not a
 * plain commit id, or git cannot resolve it: the caller keeps the claim's own text.
 */
export async function resolveClaimSha(
	evidence: ClaimEvidence,
	laneCwd: string,
	git: GitRunner = localReadGit,
): Promise<string | undefined> {
	const claimed = checkRepoPath(evidence.repo);
	if ("problem" in claimed || !COMMIT_ARG.test(evidence.commit)) return undefined;
	try {
		// The top level and the commit in one call: either one missing leaves the claim's own text.
		const commitRev = `${evidence.commit}^{commit}`;
		const batch = await revParseBatch(git, laneCwd, [commitRev], true);
		const top = batch?.top;
		if (top === undefined || (await claimedTopLevel(claimed.real, laneCwd, top, git)) !== top) return undefined;
		return batch?.ids.get(commitRev);
	} catch {
		return undefined;
	}
}
