import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { claimCoveredByTip } from "./hidden-changes";
import { failureLine, statusOf } from "./land";
import { mergeClaimPatched, mergesAccounted } from "./merge-claim";
import { laneTempRefOf } from "./pr-land-remote";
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

/** Branch reflog subjects of a commit made on that branch (not a reset, pull or the branch's creation). A merge commit counts — `merge <branch>: …` — since merging the base in to catch up is ordinary branch work; it is still gated by the later checks (every branch commit in the base branch as-is or by equal patch). */
const MADE_ON_BRANCH = /^(commit|commit \(amend\)|merge[^:]*|rebase( -i)? \(finish\)|cherry-pick):/;
export const CLAIM_SHA = /^[0-9a-f]{7,64}$/;

export interface ExternalLandInput {
	repo: string;
	worktree: string;
	branch: string;
	baseBranch: string;
	/** The commit the lane's current working period started from (`meta.baseSha`). */
	baseSha: string;
	/** The last claim's commit as the lane named it. */
	claim: string;
}

/**
 * Whether a lane's work reached its base branch outside the lane: the claim carries work (commits beyond `baseSha`,
 * made on the lane branch per its reflog — or, for a claim on a detached HEAD, in the base branch as it is or by an
 * equal patch); the claim is in the base branch as it is or by an equal patch (A), or the branch tip, made on the
 * branch, is in it as it is (B — a rebase that changed the claim's patch, then the tip merged, touching the claim's
 * files) or by equal patches (C — the same, cherry-picked or rebased onto a moved base); and nothing on the branch is
 * missing from it, the worktree clean. Returns the claim sha and whether `origin/<baseBranch>` has the work too.
 */
export async function externallyLanded(
	git: GitRunner,
	input: ExternalLandInput,
): Promise<{ sha: string; pushed: boolean } | undefined> {
	const { repo, worktree, branch, baseBranch, baseSha } = input;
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
		MADE_ON_BRANCH.test(reflog.find((line) => line.startsWith(`${commit} `))?.slice(commit.length + 1) ?? "");
	// A claim made on a detached HEAD is in no branch reflog: judge the claim itself (as it is or by an equal patch),
	// like `claimInBase` does for a gone tree. The `landedIn`/`allIn` checks below still gate on the branch tip; a
	// cherry that cannot run (no merge base) counts as "not in the base".
	const cherryInBase = await run(["cherry", `refs/heads/${baseBranch}`, sha], [0, 1, 128]);
	const inBase = cherryInBase.code === 0 && !cherryInBase.stdout.split("\n").some((l) => l.startsWith("+"));
	if (!madeOnBranch(sha) && !inBase) return undefined;
	if (Number((await run(["rev-list", "--count", `${baseSha}..${sha}`])).stdout.trim()) < 1) return undefined;
	const isAncestor = async (c: string, ref: string) =>
		(await run(["merge-base", "--is-ancestor", c, ref], [0, 1])).code === 0;
	const allIn = async (ref: string, c: string) =>
		!(await run(["cherry", ref, c])).stdout.split("\n").some((l) => l.startsWith("+")) &&
		(await mergesAccounted(git, repo, ref, c));
	const tipStandsIn = madeOnBranch(tip) && (await claimCoveredByTip(git, repo, baseSha, sha, tip));
	const landedIn = async (ref: string): Promise<boolean> =>
		((await isAncestor(sha, ref)) || (await allIn(ref, sha)) || tipStandsIn) && (await allIn(ref, tip));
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
 * rebase onto a base branch someone else pushed): `sha` is in the live remote tip as it is or by an equal patch.
 * The live tip is read with `ls-remote`, not the tracking ref: no tick fetches this repository, so the tracking ref
 * can lag a hand push forever. Only `merged-not-pushed` lanes are checked, so the network cost stays on those lanes.
 * A tip that cannot be read (no `origin`, the remote unreachable) is "not seen pushed", not an error — the old
 * tracking-ref read answered the same way when the ref was absent. Other git failures throw.
 */
export async function pushedOutside(
	git: GitRunner,
	input: { repo: string; baseBranch: string; sha: string },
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
	if ((await run(["merge-base", "--is-ancestor", input.sha, tip], [0, 1])).code === 0) return true;
	// Only the claim's own line counts (a merge claim has no cherry line): a merge claim counts by its own equal patch instead.
	const cherry = (await run(["cherry", tip, input.sha])).stdout.split("\n");
	if (cherry.some((line) => line.slice(2) === input.sha && line.startsWith("-"))) return true;
	return mergeClaimPatched(git, input.repo, tip, input.sha);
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
	// A remote lane's branch is not in this clone until a probe fetches it: the key reads the temporary ref the
	// probe leaves behind (absent before the first probe, so the first probe always runs).
	const branchRef =
		lane.meta.host === undefined ? `refs/heads/${branch}` : laneTempRefOf(lane.meta.laneId ?? lane.name);
	const branchTip = await tip(branchRef);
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

/**
 * The branch-tip half of `landedOutside` for a remote lane: the branch tip is the fetched temporary ref's sha and
 * the worktree's cleanliness comes from the host (`headOf`), since the local `statusOf` cannot see it. The claim
 * itself is covered by `claimInBase` (run first by the caller); the reflog-based paths of `externallyLanded` (a
 * claim rebased, then cherry-picked) need the branch reflog, which only exists on the host, so they are not
 * covered here — the lane stays unlanded rather than closing on a guess.
 */
export async function landedOutsideRemote(
	git: GitRunner,
	input: { repo: string; baseBranch: string; claim: string; tip: string; clean: boolean },
): Promise<{ sha: string; pushed: boolean } | undefined> {
	if (!CLAIM_SHA.test(input.claim)) return undefined;
	const run = runIn(git, input.repo);
	const claimed = await run(["rev-parse", "--verify", "-q", `${input.claim}^{commit}`], [0, 1]);
	if (claimed.code !== 0) return undefined;
	const sha = claimed.stdout.trim();
	if ((await run(["merge-base", "--is-ancestor", sha, input.tip], [0, 1])).code !== 0) return undefined;
	if (!(await squashedIn(run, `refs/heads/${input.baseBranch}`, input.tip))) return undefined;
	if (!input.clean) return undefined;
	return { sha, pushed: await squashedIn(run, `refs/remotes/origin/${input.baseBranch}`, input.tip) };
}

/**
 * The outside-merge probe of one lane, local or remote: a gone tree asks only whether the claim reached the base
 * (`claimInBase` — the branch is not read, so this still works after it is gone); a standing tree asks the full
 * check. A remote lane's branch is fetched into the local temporary ref first (`remote.fetchBranch`, which also
 * brings the claim's objects into this clone) and its worktree's cleanliness is read from the host.
 */
export async function probeLandedOutside(
	git: GitRunner,
	input: ExternalLandInput,
	treeGone: boolean,
	remote?: { fetchBranch: () => Promise<string>; clean: () => Promise<boolean> },
): Promise<{ sha: string; pushed: boolean } | undefined> {
	if (treeGone) {
		// Best-effort: the branch is gone, so the fetch usually fails — but the claim's objects are usually
		// already local from an earlier probe, and `claimInBase` needs no branch. A failed fetch must not abort
		// the probe (r57 F1 on the local path): when the objects are absent `claimInBase` returns `undefined`
		// on its own, and the caller then closes the lane as tree-gone when nothing stands.
		if (remote !== undefined) await remote.fetchBranch().catch(() => undefined);
		return claimInBase(git, { repo: input.repo, baseBranch: input.baseBranch, claim: input.claim });
	}
	if (remote === undefined) return landedOutside(git, input);
	const tip = await remote.fetchBranch();
	const clean = await remote.clean();
	// A dirty host worktree blocks the standing-tree check, like the local `landedOutside`: `claimInBase` alone
	// would land the claim over work the host has not committed.
	if (!clean) return undefined;
	const found = await claimInBase(git, { repo: input.repo, baseBranch: input.baseBranch, claim: input.claim });
	return (
		found ??
		(await landedOutsideRemote(git, {
			repo: input.repo,
			baseBranch: input.baseBranch,
			claim: input.claim,
			tip,
			clean,
		}))
	);
}
