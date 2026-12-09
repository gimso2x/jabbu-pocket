// The base branch's history was rewritten under a task (a force-updated `origin/main`): the task's `baseSha` is no longer
// in the base branch's line, so a merge would carry the old commits in and a rebuild on the new base would make every
// evidence hash "not a new commit of the task branch". Before anything was pushed, the task's own commits are moved onto
// the new base in its worktree, the moved change is checked against the old one line for line, and the evidence hashes
// are re-paired by patch id (`refreshEvidence`). Any miss puts the branch back at its old tip and stops for the owner.
import type { ProcRunner, PrTools } from "../lanes/pr";
import { failureOf } from "../lanes/pr-land-steps";
import type { GitRunner } from "../lanes/verify";
import type { LanePrLand } from "../store/lane-meta-deps";
import { isAncestor, refreshEvidence } from "./land";
import { refreshTlaCovered } from "./land-tla-covered";
import type { TaskRow } from "./ledger";

/** What the rewrite check came to: nothing to do, why it stops (nothing changed), or the new base and tip. */
export type BaseRewrite =
	| { kind: "none" }
	| { kind: "stop"; reason: string }
	| { kind: "rewritten"; oldBase: string; newBase: string; picked: number; sha: string };

export interface BaseRewriteInput {
	row: TaskRow;
	git: GitRunner;
	tools: PrTools;
	remote: string;
	/** `refs/remotes/<remote>/<base>`, fetched. */
	trackingRef: string;
	/** `land_json.prLand`: a push or a PR of it means the branch's history is no longer the core's to rewrite. */
	saved: LanePrLand | undefined;
	run: ProcRunner;
}

/** The ref the branch's tip is kept under before it is moved (how to undo it by hand). */
export const rewriteBackupRef = (taskId: string): string => `refs/jabbu/rewrite-backup/${taskId}`;

/** The change a diff carries, path by path: the task records (`docs/tasks`) and the TLA+ gate record are not the task's work. */
const NUMSTAT_SPEC = ["--", ".", ":!docs/tasks", ":(exclude,glob)**/covered.blobs"];
const COVERED_BLOBS = /(^|\/)covered\.blobs$/;

/** Moves the task branch onto a rewritten base branch when it may (see the file header); `none` when the base was not rewritten. */
export async function rewriteOntoBase(input: BaseRewriteInput): Promise<BaseRewrite> {
	const { row, git, trackingRef } = input;
	const oldBase = row.baseSha;
	if (oldBase === null || (await isAncestor(git, row.repo, oldBase, trackingRef))) return { kind: "none" };
	const stop = (reason: string): BaseRewrite => ({ kind: "stop", reason: `기준 브랜치 이력 재작성: ${reason}` });
	const pushed =
		input.saved?.pushedSha ?? (input.saved?.number === undefined ? undefined : `PR #${input.saved.number}`);
	if (pushed !== undefined) return stop(`이미 push됨(${pushed}) — 원격 브랜치 이력은 고치지 않습니다`);
	const remote = await input.tools.git(["-C", row.repo, "ls-remote", input.remote, `refs/heads/${row.branch}`], {
		cwd: row.repo,
		signal: new AbortController().signal,
	});
	if (remote.code !== 0) return stop(`git ls-remote 실패: ${failureOf(remote)}`);
	if (remote.stdout.trim() !== "") return stop(`원격에 ${row.branch}가 이미 있음 — 원격 브랜치 이력은 고치지 않습니다`);
	const read = async (dir: string, ...args: string[]): Promise<string> => {
		const result = await git(["-C", dir, ...args]);
		if (result.code !== 0) throw new Error(`git ${args[0]} 실패: ${failureOf(result)}`);
		return result.stdout.trim();
	};
	const oldTip = await read(row.repo, "rev-parse", "--verify", `refs/heads/${row.branch}^{commit}`);
	if (!(await isAncestor(git, row.repo, oldBase, oldTip)))
		return stop(`base_sha ${oldBase.slice(0, 12)}가 ${row.branch}의 조상이 아님`);
	const picks = await ownCommits(read, row.repo, oldBase, oldTip, trackingRef);
	const lastMerge = await read(row.repo, "rev-list", "-n1", "--first-parent", "--merges", `${oldBase}..${oldTip}`);
	const numstat = async (from: string, to: string) =>
		(await read(row.worktree, "diff", "--numstat", from, to, ...NUMSTAT_SPEC)).split("\n").sort().join("\n");
	const before = await numstat(lastMerge === "" ? oldBase : `${lastMerge}^2`, oldTip);
	await read(row.repo, "update-ref", rewriteBackupRef(row.taskId), oldTip);
	const back = async (reason: string): Promise<BaseRewrite> => {
		const reset = await git(["-C", row.worktree, "reset", "-q", "--hard", oldTip]);
		return stop(reset.code === 0 ? reason : `${reason} — 옛 끝으로 되돌리지 못함: ${failureOf(reset)}`);
	};
	try {
		await read(row.worktree, "reset", "-q", "--hard", trackingRef);
		if (picks.length > 0) {
			const picked = await git(["-C", row.worktree, "-c", "commit.gpgsign=false", "cherry-pick", ...picks]);
			if (picked.code !== 0) {
				await git(["-C", row.worktree, "cherry-pick", "--abort"]);
				return await back(`cherry-pick 충돌: ${failureOf(picked)}`);
			}
		}
		const refreshed = await refreshTlaCovered(row.worktree, git, input.run);
		if (refreshed.kind === "stop") return await back(refreshed.reason);
		if (refreshed.kind === "rework") return await back("옮긴 뒤 TLA+ 모델 검사 실패");
		const moved = await read(row.worktree, "rev-parse", "--verify", "HEAD^{commit}");
		if ((await numstat(trackingRef, moved)) !== before) return await back("옮긴 뒤 변경 줄 수가 옛 브랜치와 다름");
		const evidence = await refreshEvidence(git, row, trackingRef, moved);
		if ("unpaired" in evidence) return await back(`증거 해시 짝 없음: ${evidence.unpaired.join(", ")}`);
		const newBase = await read(row.repo, "rev-parse", "--verify", `${trackingRef}^{commit}`);
		return { kind: "rewritten", oldBase, newBase, picked: picks.length, sha: evidence.sha };
	} catch (error) {
		return await back(`옮기기 실패: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * The task's own commits, oldest first: on the branch's first-parent line after `oldBase`, not merges, with no
 * same-patch commit on the new base (`git cherry` `+`), and not a commit that only re-recorded `covered.blobs` (it is
 * made again after the move).
 */
async function ownCommits(
	read: (dir: string, ...args: string[]) => Promise<string>,
	repo: string,
	oldBase: string,
	oldTip: string,
	trackingRef: string,
): Promise<string[]> {
	const lines = (text: string) => text.split("\n").filter((line) => line !== "");
	const fresh = new Set(
		lines(await read(repo, "cherry", trackingRef, oldTip))
			.filter((line) => line.startsWith("+ "))
			.map((line) => line.slice(2)),
	);
	const own: string[] = [];
	for (const commit of lines(
		await read(repo, "rev-list", "--reverse", "--first-parent", "--no-merges", `${oldBase}..${oldTip}`),
	)) {
		if (!fresh.has(commit)) continue;
		const files = lines(await read(repo, "diff-tree", "--no-commit-id", "--name-only", "-r", commit));
		if (files.length > 0 && files.every((file) => COVERED_BLOBS.test(file))) continue;
		own.push(commit);
	}
	return own;
}
