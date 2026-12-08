import {
	type ClaimEvidence,
	COMMIT_ARG,
	checkRepoPath,
	defaultGit,
	type GitRunner,
	SHA_PATTERN,
	topLevel,
} from "./verify";
import { localPathOps, type PathOps } from "./verify-paths";

/**
 * The full sha `evidence.commit` names (`HEAD` included) in the lane's own repository, so a later check does not
 * depend on where `HEAD` points then. Undefined when the claimed repo is not the lane's, the commit argument is not a
 * plain commit id, or git cannot resolve it: the caller keeps the claim's own text.
 */
export async function resolveClaimSha(
	evidence: ClaimEvidence,
	laneCwd: string,
	git: GitRunner = defaultGit,
	paths: PathOps = localPathOps,
): Promise<string | undefined> {
	const claimed = checkRepoPath(evidence.repo, paths);
	if ("problem" in claimed || !COMMIT_ARG.test(evidence.commit)) return undefined;
	try {
		const top = await topLevel(laneCwd, git, paths);
		if (top === undefined || (await topLevel(claimed.real, git, paths)) !== top) return undefined;
		const resolved = await git(["-C", top, "rev-parse", `${evidence.commit}^{commit}`]);
		const sha = resolved.stdout.trim();
		return resolved.code === 0 && SHA_PATTERN.test(sha) ? sha : undefined;
	} catch {
		return undefined;
	}
}
