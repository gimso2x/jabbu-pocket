import type { JabbuConfig } from "../config";
import { liveCheckoutRefusal } from "../lanes/hidden-changes";
import { ancestorOf, checkoutOf } from "../lanes/land";
import { defaultPrTools, githubRepoOfUrl, type PrTools } from "../lanes/pr";
import type { RemoteLandMode } from "../lanes/pr-land-remote";
import { failureOf, type LaneLandMode } from "../lanes/pr-land-steps";
import { defaultGit, failureLine } from "../lanes/verify";
import type { ProcessRunner } from "../omp/process-runner-types";
import { baseBranchOf, clip, landTask, rejudge, type TaskLandDeps, type TaskLandResult } from "./land";
import {
	dropTempRef,
	fetchTaskBranch,
	hostOpsOf,
	isRemoteMode,
	type RemoteLandEnv,
	remoteWorktree,
} from "./land-remote";
import type { TaskRow } from "./ledger";

/**
 * The fast-forward landing of a reached [TASK] on a `dispatchHosts` host whose repository is mapped to a clone on this
 * machine (`lanes.land` ff, or no `lanes.land` entry at all): the branch is fetched into the bot's own clone
 * (`refs/jabbu/task/<id>`), judged where it lives, and the local clone's base branch ends exactly at that commit and is
 * pushed; after the merge the host's worktree, branch and base branch are cleaned up over ssh. Nothing is merged in the
 * host's worktree, and a base branch that is not an ancestor of the branch (not ff) hands the landing back.
 */

/** What the landing takes from the daemon's options beyond the landing's own deps (its own subsets of `DaemonOptions`). */
interface LandOptions {
	/** Test seam for the local core landing (`landTask`); the remote fast-forward one has none. */
	taskLand?: (row: TaskRow, deps: TaskLandDeps) => Promise<TaskLandResult>;
	config: Pick<JabbuConfig, "dispatchHosts" | "recordsRepo">;
	herdrRun?: ProcessRunner | undefined;
	prLand?: { tools?: PrTools; seams?: { address?: ((ssh: string, repo: string) => string) | undefined } };
}

/**
 * The landing of one reached [TASK]: the remote fast-forward one when the task is on a host whose repository maps to a
 * clone on this machine, else the core's own (`landTask`, or the `taskLand` seam) — which is also the PR path.
 */
export async function landTaskFor(
	row: TaskRow,
	landMode: LaneLandMode | RemoteLandMode | undefined,
	options: LandOptions,
	deps: TaskLandDeps,
): Promise<TaskLandResult> {
	if (landMode === undefined || !isRemoteMode(landMode) || landMode.config.mode === "pr")
		return (options.taskLand ?? landTask)(row, deps);
	const env: RemoteLandEnv = {
		config: options.config,
		run: options.herdrRun,
		tools: options.prLand?.tools ?? defaultPrTools,
		git: deps.git ?? defaultGit,
		address: options.prLand?.seams?.address,
	};
	return landRemoteFfTask(env, row, landMode, deps);
}

/**
 * Lands one reached task of a host by fast-forward (설계 1–7 of the local landing, with the worktree where it lives).
 * Never rejects: a git, ssh or fetch that cannot run is a `handoff`, and every settle without a merge drops the
 * fetched temporary ref.
 */
export async function landRemoteFfTask(
	env: RemoteLandEnv,
	row: TaskRow,
	mode: RemoteLandMode,
	deps: TaskLandDeps,
): Promise<TaskLandResult> {
	const git = env.git;
	const stop = async (reason: string): Promise<TaskLandResult> => {
		await dropTempRef(env, mode, row);
		return { state: "handoff", reason: clip(reason) };
	};
	try {
		await deps.stopChecks?.(row.taskId);
		const baseBranch = await baseBranchOf(git, mode.localRepo);
		if (baseBranch === undefined) return await stop("기준 브랜치(origin/HEAD·main·master)가 없음");
		// The base branch is pushed: a local live checkout of it would be stomped by that push, like a local landing's.
		const live = await liveCheckoutRefusal(git, mode.localRepo, baseBranch);
		if (live !== undefined) return await stop(live);
		const ops = hostOpsOf(env.config, row.host, env.run);
		const exists = await ops.pathExists(row.worktree);
		if (!exists.ok) return await stop(`원격 worktree를 확인하지 못함: ${exists.error}`);
		if (!exists.value) return await stop(`원격 worktree 없음: ${row.worktree}`);
		const head = await ops.headOf(row.worktree);
		if (!head.clean) return await stop(`원격 worktree에 커밋 안 된 변경이 있음: ${row.worktree}`);
		const sha = await fetchTaskBranch(env, row, mode);
		if (sha !== head.sha)
			return await stop(
				`원격 worktree HEAD가 브랜치 끝이 아님(HEAD ${head.sha.slice(0, 12)}, 브랜치 ${sha.slice(0, 12)})`,
			);
		const tipOf = async () => ops.headOf(row.worktree).then((now) => (now.clean ? now.sha : "dirty"));
		const judged = await rejudge(row, sha, deps, tipOf);
		if (judged !== undefined) return await stop(judged);
		const hold = deps.holdReason();
		if (hold !== undefined) {
			await dropTempRef(env, mode, row);
			return { state: "blocked", reason: clip(hold) };
		}
		const baseRef = `refs/heads/${baseBranch}`;
		const pre = await git(["-C", mode.localRepo, "rev-parse", "--verify", "-q", `${baseRef}^{commit}`]);
		if (pre.code !== 0) return await stop(`기준 브랜치 ${baseBranch}가 ${mode.localRepo}에 없음`);
		const oldSha = pre.stdout.trim();
		const ff = await git(["-C", mode.localRepo, "merge-base", "--is-ancestor", baseRef, sha]);
		if (ff.code !== 0)
			return await stop(
				ff.code === 1
					? `${baseBranch}(${oldSha.slice(0, 12)})가 브랜치 커밋보다 앞서 있어 ff 불가`
					: `ff 가능 여부를 확인하지 못함: ${failureLine(ff)}`,
			);
		// A checked-out base branch on this machine follows with its index and working tree; any other is moved as a ref.
		const checkout = await checkoutOf(git, mode.localRepo, baseBranch);
		const moved =
			checkout === undefined
				? await git(["-C", mode.localRepo, "update-ref", baseRef, sha, oldSha])
				: await git(["-C", checkout, "merge", "--ff-only", sha]);
		if (moved.code !== 0) return await stop(`머지 실패: ${failureLine(moved)}`);
		const push = await pushBase(env, mode, baseBranch, sha);
		const origin = await git(["-C", mode.localRepo, "remote", "get-url", "origin"]);
		const slug = origin.code === 0 ? githubRepoOfUrl(origin.stdout) : undefined;
		const cleanup = await remoteWorktree(env, row, mode, { sha, baseBranch, slug }).cleanUp();
		const notes = cleanup === undefined ? [] : [cleanup];
		// A freeze, a pause or an apply rollback's hold that arrived during the merge is the record's, not the merge's.
		const held = deps.holdReason();
		if (held !== undefined) notes.push(clip(`머지 중 반영 보류 발생: ${held}`));
		try {
			deps.ledger.transition(row.taskId, "done", "core-land", `코어 반영 ${baseBranch} ${sha.slice(0, 12)}`);
		} catch (error) {
			const reason = `머지는 됐지만 원장 done 전이 실패: ${error instanceof Error ? error.message : String(error)}`;
			return { state: "blocked", reason: clip(reason) };
		}
		notes.push(...(await deps.afterDone(row)));
		const done = { baseBranch, sha, notes };
		return push !== undefined && "refused" in push
			? { state: "merged-not-pushed", ...done, reason: clip(push.refused) }
			: { state: "landed", ...done, ...(push === undefined ? {} : { pushed: push.pushed }) };
	} catch (error) {
		const reason = `원격 ff 반영 오류: ${error instanceof Error ? error.message : String(error)}`;
		return await stop(reason);
	}
}

/**
 * One push of the merged base branch to `origin`, skipped when `origin` already has it (the lanes' `pushOnce`, for the
 * local clone the host's commits are merged into). `undefined` = the repository has no `origin`.
 */
async function pushBase(
	env: RemoteLandEnv,
	mode: RemoteLandMode,
	baseBranch: string,
	sha: string,
): Promise<{ pushed: string } | { refused: string } | undefined> {
	const repo = mode.localRepo;
	const opts = { cwd: repo, signal: new AbortController().signal };
	if ((await env.git(["-C", repo, "remote", "get-url", "origin"])).code !== 0) return undefined;
	const pushed = `origin/${baseBranch}`;
	const listed = await env.tools.git(["-C", repo, "ls-remote", "origin", `refs/heads/${baseBranch}`], opts);
	if (listed.code !== 0) return { refused: `origin을 읽지 못함: ${failureOf(listed)}` };
	const remoteSha = listed.stdout.trim().split(/\s+/)[0] ?? "";
	if (remoteSha === sha) return { pushed };
	// `origin` already past the commit (a landing that pushed and was cut off, then more work landed): nothing to push.
	if (remoteSha !== "" && (await ancestorOf(env.git, repo, baseBranch, sha, remoteSha))) return { pushed };
	const result = await env.tools.git(["-C", repo, "push", "origin", `${sha}:refs/heads/${baseBranch}`], opts);
	return result.code === 0 ? { pushed } : { refused: failureOf(result) };
}
