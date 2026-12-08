import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { CLAIM_SHA, type ExternalLandInput, externallyLanded, pushedOutside, statusOf } from "./land";
import { mergeClaimPatched } from "./merge-claim";
import type { LaneRow } from "./status";
import type { GitResult, GitRunner } from "./verify";

/** `git -C <repo> <args>` that throws unless the exit code is allowed. */
type RepoGit = (args: string[], ok?: readonly number[]) => Promise<GitResult>;
const runIn =
	(git: GitRunner, repo: string): RepoGit =>
	async (args, ok = [0]) => {
		const result = await git(["-C", repo, ...args]);
		if (!ok.includes(result.code)) throw new Error(`git ${args.join(" ")} failed (${result.code})`);
		return result;
	};

/** The external-land probe of one lane, at most once per backstop while nothing moved: the pr-watch cadence. */
export const LAND_PROBE_BACKSTOP_MS = 10 * 60_000;

/** The stable cause of a block reason: the manager counts attempts and errors into the reason text (`머지를 3번 끝내지 못함: …`, `… — 3번째라 레인에 다시 맡기지 않았습니다`), so the same block re-requested carries a different reason — the count is not a new cause. */
function blockCause(reason: string): string {
	return reason.replace(/^머지를 \d+번 끝내지 못함: /, "").replace(/ — \d+번째라 [\s\S]*$/, "");
}

/**
 * Whether the tick may skip a lane's external-land probe: the answer can only change when the base tip, the branch
 * tip, the claim, or the worktree moves, so an unchanged key inside the backstop skips the ~18 git spawns (and the
 * probe commit `squashedIn` mints). A key that cannot be read (branch gone) always probes: the full check owns that
 * path. A probe that throws is skipped until the backstop, like any other unchanged lane.
 */
export class LandProbeCache {
	readonly #probes = new Map<string, { key: string; at: number }>();
	/** The `lane:sha:cause` triples whose `land_blocked` was already told: the same claim sha blocking for a new cause is a new block. */
	readonly #toldLandBlocked = new Set<string>();
	/** Per repo, the orphan worktrees last warned about (see `orphans.ts`): the same set again is the same warning. */
	readonly orphansReported = new Map<string, string[]>();

	/** Whether `name`'s claim at `sha` blocked for this cause for the first time (remembers it): a changed cause tells history and the log again, a re-request of the same block does not. */
	firstLandBlocked(name: string, sha: string, reason: string): boolean {
		const key = `${name}:${sha}:${blockCause(reason)}`;
		const first = !this.#toldLandBlocked.has(key);
		if (this.#toldLandBlocked.size > 1000) this.#toldLandBlocked.clear();
		this.#toldLandBlocked.add(key);
		return first;
	}

	async shouldProbe(git: GitRunner, name: string, lane: LaneRow, commit: string, now: number): Promise<boolean> {
		const prev = this.#probes.get(name);
		const key = await landProbeKey(git, lane, commit);
		if (key === undefined) return true;
		if (prev !== undefined && prev.key === key && now - prev.at < LAND_PROBE_BACKSTOP_MS) return false;
		if (this.#probes.size > 1000) this.#probes.clear();
		this.#probes.set(name, { key, at: now });
		return true;
	}
}

/** `<base tip>\n<branch tip>\n<claim>\n<baseSha>\n<worktree stamp>`, or `undefined` when a tip cannot be read. */
async function landProbeKey(git: GitRunner, lane: LaneRow, commit: string): Promise<string | undefined> {
	const { repo, worktree, branch, baseBranch, baseSha } = lane.meta;
	if (
		repo === undefined ||
		worktree === undefined ||
		branch === undefined ||
		baseBranch === undefined ||
		baseSha === undefined
	)
		return undefined;
	const tip = async (ref: string): Promise<string | undefined> => {
		const result = await git(["-C", repo, "rev-parse", "--verify", "-q", `${ref}^{commit}`]);
		return result.code === 0 ? result.stdout.trim() : undefined;
	};
	const baseTip = await tip(`refs/heads/${baseBranch}`);
	const branchTip = await tip(`refs/heads/${branch}`);
	if (baseTip === undefined || branchTip === undefined) return undefined;
	return [baseTip, branchTip, commit, baseSha, worktreeStamp(worktree)].join("\n");
}

/**
 * The worktree's stamp: its index (mtime + size) and the top directory's mtime — a `git checkout` or `add` moves the
 * index, a file created or deleted at the top moves the directory. An edit that only rewrites a file in place leaves
 * both alone, so the backstop is what catches it. `gone` when the worktree (or its `.git`) is not there.
 */
function worktreeStamp(worktree: string): string {
	try {
		const dotGit = join(worktree, ".git");
		const gitDir = statSync(dotGit).isDirectory()
			? dotGit
			: resolve(
					worktree,
					readFileSync(dotGit, "utf8")
						.trim()
						.replace(/^gitdir: /, ""),
				);
		const index = statSync(join(gitDir, "index"));
		return `${index.mtimeMs}:${index.size}:${statSync(worktree).mtimeMs}`;
	} catch {
		return "gone";
	}
}

/**
 * Whether the claim commit alone reached the base branch outside the lane (merged, then the lane tree removed by
 * hand): the claim as it is, by an equal patch, or by its content — a multi-commit squash still leaves every file
 * the claim changed with the claim's blob. The branch is not read, so this still works after it is gone.
 * `pushed`: `origin/<baseBranch>` has it too. Throws when git fails (nothing may change then).
 */
export async function claimInBase(
	git: GitRunner,
	input: { repo: string; baseBranch: string; claim: string },
): Promise<{ sha: string; pushed: boolean } | undefined> {
	const run = runIn(git, input.repo);
	if (!CLAIM_SHA.test(input.claim)) return undefined;
	const claimed = await run(["rev-parse", "--verify", "-q", `${input.claim}^{commit}`], [0, 1]);
	if (claimed.code !== 0) return undefined;
	const sha = claimed.stdout.trim();
	const base = `refs/heads/${input.baseBranch}`;
	// Only the claim's own line counts for a plain commit (a merge claim has no cherry line): an unpushed ancestor
	// must not veto a claim that is there by an equal patch. A merge claim counts by its own equal patch instead.
	const patched = async (ref: string): Promise<boolean> => {
		const cherry = await run(["cherry", ref, sha]);
		if (cherry.stdout.split("\n").some((line) => line.slice(2) === sha && line.startsWith("-"))) return true;
		return mergeClaimPatched(git, input.repo, ref, sha);
	};
	const inBase =
		(await run(["merge-base", "--is-ancestor", sha, base], [0, 1])).code === 0 ||
		(await patched(base)) ||
		(await squashedIn(run, base, sha)) ||
		(await claimContentIn(run, base, sha));
	if (!inBase) return undefined;
	const pushed =
		(await pushedOutside(git, { repo: input.repo, baseBranch: input.baseBranch, sha })) ||
		(await squashedIn(run, `refs/remotes/origin/${input.baseBranch}`, sha)) ||
		(await claimContentIn(run, `refs/remotes/origin/${input.baseBranch}`, sha));
	return { sha, pushed };
}

/**
 * Whether `commit`'s work reached `ref` as one squashed commit (a PR squash merge): its tree laid on its merge base
 * with `ref` as a single commit is an equal patch of a commit in `ref`. The probe commit is written but never referenced.
 */
async function squashedIn(run: RepoGit, ref: string, commit: string): Promise<boolean> {
	if ((await run(["rev-parse", "--verify", "-q", `${ref}^{commit}`], [0, 1])).code !== 0) return false;
	const base = await run(["merge-base", ref, commit], [0, 1]);
	if (base.code !== 0) return false;
	const from = base.stdout.trim();
	// Nothing beyond the merge base: no work to find (an ancestor of `ref` is found by the other checks).
	if ((await run(["diff", "--quiet", from, commit], [0, 1])).code === 0) return false;
	const identity = ["-c", "user.name=jabbu", "-c", "user.email=jabbu@localhost"];
	const tree = `${commit}^{tree}`;
	// The message carries a nonce: `commit-tree` timestamps are second-resolution, so two probes in the same
	// second would otherwise mint the identical object and a re-probe would be unobservable.
	const probe = (
		await run([...identity, "commit-tree", tree, "-p", from, "-m", `squash probe ${randomUUID()}`])
	).stdout.trim();
	const cherry = await run(["cherry", ref, probe]);
	return cherry.stdout.split("\n").some((line) => line === `- ${probe}`);
}

/**
 * Whether every file `commit` changed since `from` (the lane's base, or their merge base when omitted) has
 * `commit`'s content at `ref`'s tip: the claim's work reached `ref` as a multi-commit squash, or any rewrite that
 * kept the file contents — patch-ids do not matter, so a moved base does not hide it. A claim with no file changes
 * covers nothing; a file the claim changed whose blob differs at `ref` (or is missing there) vetoes. Conservative:
 * a co-squashed commit that rewrote the same file is not recognised. `:(literal)` keeps a glob-looking file name
 * an exact pathspec (an unmatched pathspec would report "no diff").
 */
async function claimContentIn(run: RepoGit, ref: string, commit: string, from?: string): Promise<boolean> {
	if ((await run(["rev-parse", "--verify", "-q", `${ref}^{commit}`], [0, 1])).code !== 0) return false;
	let start = from;
	if (start === undefined) {
		const base = await run(["merge-base", ref, commit], [0, 1]);
		if (base.code !== 0) return false;
		start = base.stdout.trim();
	}
	const changed = await run(["diff", "--name-only", "-z", start, commit]);
	const paths = changed.stdout.split("\0").filter((path) => path !== "");
	if (paths.length === 0) return false;
	const specs = paths.map((path) => `:(literal)${path}`);
	return (await run(["diff", "--quiet", commit, ref, "--", ...specs], [0, 1])).code === 0;
}

/**
 * `externallyLanded`, or else the branch squash-merged: the claim is on the branch, the worktree is clean and the
 * branch tip's work is one commit of the base branch — or a detached-HEAD claim whose content reached the base as
 * a multi-commit squash. `pushed`: `origin/<baseBranch>` has that commit too.
 */
export async function landedOutside(
	git: GitRunner,
	input: ExternalLandInput,
): Promise<{ sha: string; pushed: boolean } | undefined> {
	const found = await externallyLanded(git, input);
	if (found !== undefined || !CLAIM_SHA.test(input.claim)) return found;
	const run = runIn(git, input.repo);
	const claimed = await run(["rev-parse", "--verify", "-q", `${input.claim}^{commit}`], [0, 1]);
	const tip = await run(["rev-parse", "--verify", "-q", `refs/heads/${input.branch}^{commit}`], [0, 1]);
	if (claimed.code !== 0 || tip.code !== 0) return undefined;
	const [sha, head] = [claimed.stdout.trim(), tip.stdout.trim()];
	if ((await run(["merge-base", "--is-ancestor", sha, head], [0, 1])).code === 0) {
		if (!(await squashedIn(run, `refs/heads/${input.baseBranch}`, head))) return undefined;
		// A worktree removed by hand has no status to read: like `externallyLanded`, the dirty check is skipped.
		if (existsSync(input.worktree)) {
			const status = await statusOf(git, input.worktree);
			if ("failed" in status) throw new Error(status.failed);
			if (status.dirty.length > 0) return undefined;
		}
		return { sha, pushed: await squashedIn(run, `refs/remotes/origin/${input.baseBranch}`, head) };
	}
	// A detached-HEAD claim is no ancestor of the branch tip, so the squash probe above cannot see it — but when
	// the tip is inside the claim's history, the claim's net content (`baseSha..sha`) covers the tip's work too,
	// and a multi-commit squash still leaves that content at the base tip, blob for blob. A tip outside the claim
	// (a branch reset away, then new commits) may carry work the claim does not, so it stays undetected.
	if ((await run(["merge-base", "--is-ancestor", head, sha], [0, 1])).code !== 0) return undefined;
	if (!(await claimContentIn(run, `refs/heads/${input.baseBranch}`, sha, input.baseSha))) return undefined;
	if (existsSync(input.worktree)) {
		const status = await statusOf(git, input.worktree);
		if ("failed" in status) throw new Error(status.failed);
		if (status.dirty.length > 0) return undefined;
	}
	return { sha, pushed: await claimContentIn(run, `refs/remotes/origin/${input.baseBranch}`, sha, input.baseSha) };
}
