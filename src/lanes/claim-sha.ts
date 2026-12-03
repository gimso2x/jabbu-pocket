import type { Store } from "../store/db";
import {
	type ClaimEvidence,
	COMMIT_ARG,
	checkRepoPath,
	defaultGit,
	type GitRunner,
	SHA_PATTERN,
	topLevel,
} from "./verify";

/**
 * The full sha `evidence.commit` names (`HEAD` included) in the lane's own repository, so a later check does not
 * depend on where `HEAD` points then. Undefined when the claimed repo is not the lane's, the commit argument is not a
 * plain commit id, or git cannot resolve it: the caller keeps the claim's own text.
 */
export async function resolveClaimSha(
	evidence: ClaimEvidence,
	laneCwd: string,
	git: GitRunner = defaultGit,
): Promise<string | undefined> {
	const claimed = checkRepoPath(evidence.repo);
	if ("problem" in claimed || !COMMIT_ARG.test(evidence.commit)) return undefined;
	try {
		const top = await topLevel(laneCwd, git);
		if (top === undefined || (await topLevel(claimed.real, git)) !== top) return undefined;
		const resolved = await git(["-C", top, "rev-parse", `${evidence.commit}^{commit}`]);
		const sha = resolved.stdout.trim();
		return resolved.code === 0 && SHA_PATTERN.test(sha) ? sha : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Awaits `settling` (the verdict on the claim made at `claimedAt`) and `resolving` (its `resolveClaimSha`, started when
 * the claim was written), then stores the sha as the claim's commit when that claim is still the lane's. The write
 * itself stays synchronous: only this record waits for git.
 */
export async function withClaimSha<T>(
	store: Pick<Store, "getLane" | "patchLane">,
	name: string,
	claimedAt: number,
	resolving: Promise<string | undefined>,
	settling: Promise<T>,
): Promise<T> {
	const result = await settling;
	const sha = await resolving;
	const claim = store.getLane(name)?.meta.claim;
	if (sha !== undefined && claim?.claimedAt === claimedAt)
		store.patchLane(name, undefined, { claim: { ...claim, commit: sha } });
	return result;
}
