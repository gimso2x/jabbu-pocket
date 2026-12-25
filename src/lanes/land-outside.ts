import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { LaneRow } from "../store/lane-rows";
import { claimCoveredByTip } from "./hidden-changes";
import { statusOf } from "./land";
import { claimPairedInTip, mergesAccounted } from "./merge-claim";
import { failureLine, type GitResult, type GitRunner } from "./verify";

/** `git -C <repo> <args>` that throws unless the exit code is allowed. */
type RepoGit = (args: string[], ok?: readonly number[]) => Promise<GitResult>;
const runIn =
	(git: GitRunner, repo: string): RepoGit =>
	async (args, ok = [0]) => {
		const result = await git(["-C", repo, ...args]);
		if (!ok.includes(result.code)) throw new Error(`git ${args.join(" ")} failed (${result.code})`);
		return result;
	};

/** Branch reflog subjects of a commit made on that branch (not a reset, pull or the branch's creation). A merge commit counts — `merge <branch>: …` — since merging the base in to catch up is ordinary branch work; it is still gated by the later checks (every branch commit in the base branch as-is or by equal patch). */
const MADE_ON_BRANCH = /^(commit|commit \(amend\)|merge[^:]*|rebase( -i)? \(finish\)|cherry-pick):/;
/** `merge <branch>: Fast-forward` moved the branch onto a commit made elsewhere: it says nothing about who made it. */
const FAST_FORWARDED = /^merge[^:]*: Fast-forward$/;
export const CLAIM_SHA = /^[0-9a-f]{7,64}$/;

export interface ExternalLandInput {
	repo: string;
	worktree: string;
	branch: string;
	baseBranch: string;
	/** The commit the lane's current working period started from (`meta.baseSha`). */
	baseSha: string;
	/** The commit the lane itself started from (`laneStartOf`); a reopen moves `baseSha`, never this one. */
	start?: string | undefined;
	/** The last claim's commit as the lane named it. */
	claim: string;
}

/**
 * Whether a lane's work reached its base branch outside the lane: the claim carries work (commits beyond `baseSha`,
 * made on the lane branch per its reflog — or, for a claim on a detached HEAD, in the base branch as it is or by an
 * equal patch); the claim is in the base branch as it is or by an equal patch (A), or the branch tip, made on the
 * branch, touching the claim's files and carrying a counterpart of each of its commits (`claimPairedInTip`), is in it
 * as it is (B — a rebase that changed the claim's patch, then the tip merged) or by equal patches (C — the same, cherry-picked or
 * rebased onto a moved base); and nothing on the branch is
 * missing from it, the worktree clean. Returns the claim sha and whether `origin/<baseBranch>` has the work too.
 */
export async function externallyLanded(
	git: GitRunner,
	input: ExternalLandInput,
): Promise<{ sha: string; pushed: boolean } | undefined> {
	const { repo, worktree, branch, baseBranch, baseSha, start } = input;
	const run = async (args: string[], ok: readonly number[] = [0]): Promise<GitResult> => {
		const result = await git(["-C", repo, ...args]);
		if (!ok.includes(result.code)) throw new Error(`git ${args.join(" ")}: ${failureLine(result)}`);
		return result;
	};
	if (!CLAIM_SHA.test(input.claim)) return undefined;
	const claimed = await run(["rev-parse", "--verify", "-q", `${input.claim}^{commit}`], [0, 1]);
	if (claimed.code !== 0) return undefined;
	const sha = claimed.stdout.trim();
	const tip = (await run(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`])).stdout.trim();
	const reflog = (await run(["reflog", "show", "--format=%H %gs", `refs/heads/${branch}`])).stdout.split("\n");
	const madeOnBranch = (commit: string): boolean =>
		MADE_ON_BRANCH.test(
			reflog
				.filter((line) => line.startsWith(`${commit} `))
				.map((line) => line.slice(commit.length + 1))
				.find((subject) => !FAST_FORWARDED.test(subject)) ?? "",
		);
	// A claim made on a detached HEAD is in no branch reflog: judge the claim itself (as it is or by an equal patch),
	// like `claimInBase` does for a gone tree. The `landedIn` check below still gates on the branch tip; a
	// cherry that cannot run (no merge base) counts as "not in the base".
	const cherryInBase = await run(["cherry", `refs/heads/${baseBranch}`, sha], [0, 1, 128]);
	const inBase = cherryInBase.code === 0 && !cherryInBase.stdout.split("\n").some((l) => l.startsWith("+"));
	if (!madeOnBranch(sha) && !inBase) return undefined;
	if (Number((await run(["rev-list", "--count", `${baseSha}..${sha}`])).stdout.trim()) < 1) return undefined;
	const from = start ?? baseSha;
	const tipMayStandIn = madeOnBranch(tip) && (await claimCoveredByTip(git, repo, from, sha, tip));
	const landedIn = async (ref: string): Promise<boolean> =>
		(await workLanded(git, { repo, ref, sha: tip, start })) &&
		((tipMayStandIn && (await claimPairedInTip(git, { repo, ref, sha, tip, start: from }))) ||
			(await workLanded(git, { repo, ref, sha, start })));
	if (!(await landedIn(`refs/heads/${baseBranch}`))) return undefined;
	if (existsSync(worktree)) {
		const status = await statusOf(git, worktree);
		if ("failed" in status) throw new Error(status.failed);
		if (status.dirty.length > 0) return undefined;
	}
	const origin = `refs/remotes/origin/${baseBranch}`;
	const tracked = (await run(["rev-parse", "--verify", "-q", `${origin}^{commit}`], [0, 1])).code === 0;
	return { sha, pushed: tracked && (await landedIn(origin)) };
}

/**
 * Whether the work of a `merged-not-pushed` lane reached `origin/<baseBranch>` later (pushed by hand, or after a
 * rebase onto a base branch someone else pushed): the lane's work at `sha` is in the live remote tip (`workLanded`).
 * The live tip is read with `ls-remote`, not the tracking ref: no tick fetches this repository, so the tracking ref
 * can lag a hand push forever. Only `merged-not-pushed` lanes are checked, so the network cost stays on those lanes.
 * A tip that cannot be read (no `origin`, the remote unreachable) is "not seen pushed", not an error — the old
 * tracking-ref read answered the same way when the ref was absent. Other git failures throw.
 */
export async function pushedOutside(
	git: GitRunner,
	input: { repo: string; baseBranch: string; sha: string; start?: string | undefined },
): Promise<boolean> {
	const run = async (args: string[], ok: readonly number[] = [0]): Promise<GitResult> => {
		const result = await git(["-C", input.repo, ...args]);
		if (!ok.includes(result.code)) throw new Error(`git ${args.join(" ")}: ${failureLine(result)}`);
		return result;
	};
	if ((await run(["cat-file", "-e", `${input.sha}^{commit}`], [0, 1, 128])).code !== 0) return false;
	const listed = await git(["-C", input.repo, "ls-remote", "origin", `refs/heads/${input.baseBranch}`]);
	if (listed.code !== 0) return false;
	let tip = listed.stdout.trim().split(/\s+/)[0] ?? "";
	if (tip === "") return false;
	if (tip === input.sha) return true;
	// The tip's objects are not held locally when nothing fetched since it moved: the base is fetched once, and the
	// tracking ref stands in for the tip. A failed fetch leaves the tip as it is (the reads below answer "no").
	if ((await run(["cat-file", "-e", `${tip}^{commit}`], [0, 1, 128])).code !== 0) {
		await git(["-C", input.repo, "fetch", "-q", "origin", input.baseBranch]);
		tip = `refs/remotes/origin/${input.baseBranch}`;
		if ((await run(["rev-parse", "--verify", "-q", `${tip}^{commit}`], [0, 1])).code !== 0) return false;
	}
	return workLanded(git, { repo: input.repo, ref: tip, sha: input.sha, start: input.start });
}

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
 * Whether the claim's work reached the base branch outside the lane (merged, then the lane tree removed by hand), by
 * `workLanded`. The branch is not read, so this still works after it is gone. `pushed`: `origin/<baseBranch>` has it
 * too. Throws when git fails (nothing may change then).
 */
export async function claimInBase(
	git: GitRunner,
	input: { repo: string; baseBranch: string; claim: string; start?: string | undefined },
): Promise<{ sha: string; pushed: boolean } | undefined> {
	const run = runIn(git, input.repo);
	if (!CLAIM_SHA.test(input.claim)) return undefined;
	const claimed = await run(["rev-parse", "--verify", "-q", `${input.claim}^{commit}`], [0, 1]);
	if (claimed.code !== 0) return undefined;
	const sha = claimed.stdout.trim();
	const { repo, baseBranch, start } = input;
	if (!(await workLanded(git, { repo, ref: `refs/heads/${baseBranch}`, sha, start }))) return undefined;
	const pushed = await pushedOutside(git, { repo, baseBranch, sha, start });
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
	// A rename is a removal too: the old name must be gone at `ref` as well.
	const changed = await run(["diff", "--name-only", "--no-renames", "-z", start, commit]);
	const paths = changed.stdout.split("\0").filter((path) => path !== "");
	if (paths.length === 0) return false;
	const specs = paths.map((path) => `:(literal)${path}`);
	return (await run(["diff", "--quiet", commit, ref, "--", ...specs], [0, 1])).code === 0;
}

/** A lane's work at one commit, and where it is looked for. */
export interface LandedInput {
	repo: string;
	ref: string;
	sha: string;
	/**
	 * The commit the lane started from (`laneStartOf`). Commits up to it are not the lane's: someone's unpushed local
	 * commit under the lane does not veto. Unknown = every commit missing from `ref` counts as the lane's.
	 */
	start: string | undefined;
}

/**
 * Whether the lane's whole work at `sha` is in `ref` — the one check of a merged PR, a later push and a merge made
 * outside the lane: ① `sha` is an ancestor; ② its net change is there, as one squashed commit or file by file (the
 * lane's single commits are then not asked: a squash carries none of them); ③ every commit of the lane is there by an
 * equal patch and every merge commit is accounted for. The tip's own patch alone never counts — a commit under it may
 * be missing, and a merge of the base branch carries a patch the base already has. Throws when git fails.
 */
export async function workLanded(git: GitRunner, { repo, ref, sha, start }: LandedInput): Promise<boolean> {
	const run = runIn(git, repo);
	const isIn = async (c: string, of: string) => (await run(["merge-base", "--is-ancestor", c, of], [0, 1])).code === 0;
	if (await isIn(sha, ref)) return true;
	// `ref` has nothing beyond the claim's own history: no commit there can carry the missing work.
	if (await isIn(ref, sha)) return false;
	if ((await claimContentIn(run, ref, sha)) || (await squashedIn(run, ref, sha))) return true;
	// The net change since the merge base also holds what others left unpushed under the lane: judge the lane's alone.
	if (start !== undefined && (await isIn(start, sha)) && (await claimContentIn(run, ref, sha, start))) return true;
	const own = (await run(["cherry", ref, sha, ...(start === undefined ? [] : [start])])).stdout.split("\n");
	return !own.some((line) => line.startsWith("+")) && (await mergesAccounted(git, repo, ref, sha, start));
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
	// the tip is inside the claim's history, the claim's net content covers the tip's work too,
	// and a multi-commit squash still leaves that content at the base tip, blob for blob. A tip outside the claim
	// (a branch reset away, then new commits) may carry work the claim does not, so it stays undetected.
	if ((await run(["merge-base", "--is-ancestor", head, sha], [0, 1])).code !== 0) return undefined;
	if (!(await claimContentIn(run, `refs/heads/${input.baseBranch}`, sha, input.start))) return undefined;
	if (existsSync(input.worktree)) {
		const status = await statusOf(git, input.worktree);
		if ("failed" in status) throw new Error(status.failed);
		if (status.dirty.length > 0) return undefined;
	}
	return { sha, pushed: await claimContentIn(run, `refs/remotes/origin/${input.baseBranch}`, sha, input.start) };
}

/**
 * The outside-merge probe of one lane: a gone tree asks only whether the claim reached the base
 * (`claimInBase` — the branch is not read, so this still works after it is gone); a standing tree asks the full
 * check.
 */
export async function probeLandedOutside(
	git: GitRunner,
	input: ExternalLandInput,
	treeGone: boolean,
): Promise<{ sha: string; pushed: boolean } | undefined> {
	if (treeGone) return claimInBase(git, input);
	return landedOutside(git, input);
}
