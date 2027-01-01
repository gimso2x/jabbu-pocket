import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { LaneRow } from "../store/lane-rows";
import { claimCoveredByTip } from "./hidden-changes";
import { statusOf } from "./land";
import { claimPairedInTip, mergesAccounted } from "./merge-claim";
import { failureLine, type GitResult, type GitRunner } from "./verify";

/** Questions to one repository; a git that exits with a code the question does not know throws, worded by `why`. */
class Repo {
	constructor(
		readonly git: GitRunner,
		readonly path: string,
		readonly why = (result: GitResult): string => ` failed (${result.code})`,
	) {}
	async run(args: string[], ok: readonly number[] = [0]): Promise<GitResult> {
		const result = await this.git(["-C", this.path, ...args]);
		if (!ok.includes(result.code)) throw new Error(`git ${args.join(" ")}${this.why(result)}`);
		return result;
	}
	async yes(args: string[], ok: readonly number[] = [0, 1]): Promise<boolean> {
		return (await this.run(args, ok)).code === 0;
	}
	async line(args: string[], ok?: readonly number[]): Promise<string | undefined> {
		const result = await this.run(args, ok);
		return result.code === 0 ? result.stdout.trim() : undefined;
	}
	commit = (rev: string) => this.line(["rev-parse", "--verify", "-q", `${rev}^{commit}`], [0, 1]);
	has = (sha: string) => this.yes(["cat-file", "-e", `${sha}^{commit}`], [0, 1, 128]);
	isIn = (commit: string, ref: string) => this.yes(["merge-base", "--is-ancestor", commit, ref]);
	/** The merge base; `undefined` = none, or no such ref. The ref is asked first: a 128 of `merge-base` alone is no answer. */
	async fork(ref: string, commit: string): Promise<string | undefined> {
		return (await this.commit(ref)) === undefined ? undefined : this.line(["merge-base", ref, commit], [0, 1]);
	}
}
/** The probes tell git's own words: nobody but the log reads them. */
const gitSaid = (result: GitResult): string => `: ${failureLine(result)}`;

/** Branch reflog subjects of a commit made on that branch (not a reset, pull or the branch's creation). A merge commit counts — `merge <branch>: …` — since merging the base in to catch up is ordinary branch work; it is still gated by the later checks (every branch commit in the base branch as-is or by equal patch). */
const MADE_ON_BRANCH = /^(commit|commit \(amend\)|merge[^:]*|rebase( -i)? \(finish\)|cherry-pick):/;
/** `merge <branch>: Fast-forward` moved the branch onto a commit made elsewhere: it says nothing about who made it. */
const FAST_FORWARDED = /^merge[^:]*: Fast-forward$/;
export const CLAIM_SHA = /^[0-9a-f]{7,64}$/;

/** A `git cherry` line of a commit whose patch the other side does not have. */
const CHERRY_MISSING = /^\+/m;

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
	const ask = new Repo(git, repo);
	if (await ask.isIn(sha, ref)) return true;
	// `ref` has nothing beyond the claim's own history: no commit there can carry the missing work.
	if (await ask.isIn(ref, sha)) return false;
	const from = await ask.fork(ref, sha);
	if ((await contentIn(ask, ref, sha, from)) || (await squashedIn(ask, ref, sha, from))) return true;
	// The net change since the merge base also holds what others left unpushed under the lane: judge the lane's alone.
	if (start !== undefined && (await ask.isIn(start, sha)) && (await contentIn(ask, ref, sha, start))) return true;
	const own = await ask.run(["cherry", ref, sha, ...(start === undefined ? [] : [start])]);
	return !CHERRY_MISSING.test(own.stdout) && (await mergesAccounted(git, repo, ref, sha, start));
}

/**
 * Whether `commit`'s work reached `ref` as one squashed commit (a PR squash merge): its tree laid on `from`, its merge
 * base with `ref`, as a single commit is an equal patch of a commit in `ref`. The probe commit is written but never referenced.
 */
async function squashedIn(ask: Repo, ref: string, commit: string, from: string | undefined): Promise<boolean> {
	// Nothing beyond the merge base: no work to find (an ancestor of `ref` is found by the other checks).
	if (from === undefined || (await ask.yes(["diff", "--quiet", from, commit]))) return false;
	const identity = ["-c", "user.name=jabbu", "-c", "user.email=jabbu@localhost"];
	// The message carries a nonce: `commit-tree` timestamps are second-resolution, so two probes in the same
	// second would otherwise mint the identical object and a re-probe would be unobservable.
	const message = `squash probe ${randomUUID()}`;
	const probe = await ask.line([...identity, "commit-tree", `${commit}^{tree}`, "-p", from, "-m", message]);
	return (await ask.run(["cherry", ref, String(probe)])).stdout.split("\n").includes(`- ${probe}`);
}

/**
 * Whether every file `commit` changed since `from` (the lane's base, or their merge base) has
 * `commit`'s content at `ref`'s tip: the claim's work reached `ref` as a multi-commit squash, or any rewrite that
 * kept the file contents — patch-ids do not matter, so a moved base does not hide it. A claim with no file changes
 * covers nothing; a file the claim changed whose blob differs at `ref` (or is missing there) vetoes. Conservative:
 * a co-squashed commit that rewrote the same file is not recognised. `:(literal)` keeps a glob-looking file name
 * an exact pathspec (an unmatched pathspec would report "no diff").
 */
async function contentIn(ask: Repo, ref: string, commit: string, from: string | undefined): Promise<boolean> {
	if (from === undefined || (await ask.commit(ref)) === undefined) return false;
	// A rename is a removal too: the old name must be gone at `ref` as well.
	const changed = await ask.run(["diff", "--name-only", "--no-renames", "-z", from, commit]);
	const paths = changed.stdout.split("\0").filter((path) => path !== "");
	const specs = paths.map((path) => `:(literal)${path}`);
	return paths.length > 0 && ask.yes(["diff", "--quiet", commit, ref, "--", ...specs]);
}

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
 * The outside-merge probe of one lane: whether its claim's work reached the base branch outside the lane (`sha`: the
 * claim; `shipped`: the commits judged to be there, the only ones a cleanup may drop), and whether
 * `origin/<baseBranch>` has it too. A gone tree asks only for the work itself (`workLanded`: the
 * branch is not read, so this still works after it is gone); a standing tree is asked by the proofs of
 * `standingProofs`, and its worktree must be clean. Throws when git fails (nothing may change then).
 */
export async function probeLandedOutside(
	git: GitRunner,
	input: ExternalLandInput,
	treeGone: boolean,
): Promise<{ sha: string; shipped: string[]; pushed: boolean } | undefined> {
	const { repo, worktree, baseBranch, start, claim } = input;
	const ask = new Repo(git, repo, gitSaid);
	const sha = CLAIM_SHA.test(claim) ? await ask.commit(claim) : undefined;
	if (sha === undefined) return undefined;
	const base = `refs/heads/${baseBranch}`;
	if (treeGone) {
		if (!(await workLanded(git, { repo, ref: base, sha, start }))) return undefined;
		return { sha, shipped: [sha], pushed: await pushedOutside(git, { repo, baseBranch, sha, start }) };
	}
	for await (const { tip, provenIn } of standingProofs(ask, input, sha)) {
		if (!(await provenIn(base))) continue;
		const shipped = [sha, tip];
		// A worktree removed by hand has no status to read.
		if (existsSync(worktree)) {
			const status = await statusOf(git, worktree);
			if ("failed" in status) throw new Error(status.failed);
			if (status.dirty.length > 0) continue;
			// A detached HEAD may be past the claim: its commits are shipped only when their content is in the base too.
			const head = await new Repo(git, worktree, gitSaid).commit("HEAD");
			if (head !== undefined && !shipped.includes(head)) {
				const from = start ?? (await ask.fork(base, head));
				if (await contentIn(ask, base, head, from)) shipped.push(head);
			}
		}
		const origin = `refs/remotes/origin/${baseBranch}`;
		return { sha, shipped, pushed: (await ask.commit(origin)) !== undefined && (await provenIn(origin)) };
	}
	return undefined;
}

/**
 * The proofs that a ref has the work of a standing lane tree, each with the branch `tip` it judged, the strong one first:
 * ① the claim carries work (commits beyond `baseSha`, made on the lane branch per its reflog — or, for a claim on a
 * detached HEAD, in the base branch as it is or by an equal patch), nothing on the branch is missing from the ref, and
 * the claim is in it as it is or by an equal patch (A), or the branch tip, made on the branch, touching the claim's files
 * and carrying a counterpart of each of its commits (`claimPairedInTip`), stands in for it as it is (B — a rebase that
 * changed the claim's patch, then the tip merged) or by equal patches (C — the same, cherry-picked or rebased onto a
 * moved base).
 * ② the claim is on the branch and the branch tip's work is one commit of the ref (squash-merged).
 * ③ a detached-HEAD claim is no ancestor of the tip, so ② cannot see it — but when the tip is inside the claim's
 * history, the claim's net content covers the tip's work too, and a multi-commit squash leaves that content in the ref,
 * blob for blob. A tip outside the claim (a branch reset away, then new commits) may carry work the claim does not, so
 * it stays undetected.
 */
async function* standingProofs(
	ask: Repo,
	{ repo, branch, baseBranch, baseSha, start }: ExternalLandInput,
	sha: string,
): AsyncGenerator<{ tip: string; provenIn: (ref: string) => Promise<boolean> }> {
	const { git } = ask;
	const tip = String(await ask.line(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]));
	const reflog = (await ask.run(["reflog", "show", "--format=%H %gs", `refs/heads/${branch}`])).stdout.split("\n");
	const madeOnBranch = (commit: string): boolean => {
		const subjects = reflog
			.filter((line) => line.startsWith(`${commit} `))
			.map((line) => line.slice(commit.length + 1));
		return MADE_ON_BRANCH.test(subjects.find((subject) => !FAST_FORWARDED.test(subject)) ?? "");
	};
	// A claim made on a detached HEAD is in no branch reflog: the claim itself is judged. A cherry that cannot run (no
	// merge base) counts as "not in the base".
	const cherry = await ask.run(["cherry", `refs/heads/${baseBranch}`, sha], [0, 1, 128]);
	const ours = madeOnBranch(sha) || (cherry.code === 0 && !CHERRY_MISSING.test(cherry.stdout));
	if (ours && Number(await ask.line(["rev-list", "--count", `${baseSha}..${sha}`])) >= 1) {
		const from = start ?? baseSha;
		const tipMayStandIn = madeOnBranch(tip) && (await claimCoveredByTip(git, repo, from, sha, tip));
		const provenIn = async (ref: string) =>
			(await workLanded(git, { repo, ref, sha: tip, start })) &&
			((tipMayStandIn && (await claimPairedInTip(git, { repo, ref, sha, tip, start: from }))) ||
				(await workLanded(git, { repo, ref, sha, start })));
		yield { tip, provenIn };
	}
	// The branch may have moved while ① was asked: its tip is read again, and a branch gone by now proves nothing.
	const head = await ask.commit(`refs/heads/${branch}`);
	if (head === undefined) return;
	if (await ask.isIn(sha, head))
		yield { tip: head, provenIn: async (ref) => squashedIn(ask, ref, head, await ask.fork(ref, head)) };
	else if (await ask.isIn(head, sha))
		yield { tip: head, provenIn: async (ref) => contentIn(ask, ref, sha, start ?? (await ask.fork(ref, sha))) };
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
	{ repo, baseBranch, sha, start }: { repo: string; baseBranch: string; sha: string; start?: string | undefined },
): Promise<boolean> {
	const ask = new Repo(git, repo, gitSaid);
	if (!(await ask.has(sha))) return false;
	const listed = await git(["-C", repo, "ls-remote", "origin", `refs/heads/${baseBranch}`]);
	const tip = listed.code === 0 ? (listed.stdout.trim().split(/\s+/)[0] ?? "") : "";
	if (tip === "" || tip === sha) return tip === sha;
	if (await ask.has(tip)) return workLanded(git, { repo, ref: tip, sha, start });
	// The tip's objects are not held locally when nothing fetched since it moved: the base is fetched once, and the
	// tracking ref stands in for the tip. A failed fetch leaves the tip as it is (the reads below answer "no").
	await git(["-C", repo, "fetch", "-q", "origin", baseBranch]);
	const ref = `refs/remotes/origin/${baseBranch}`;
	return (await ask.commit(ref)) !== undefined && workLanded(git, { repo, ref, sha, start });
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
async function landProbeKey(git: GitRunner, { meta }: LaneRow, commit: string): Promise<string | undefined> {
	const { repo, worktree, baseSha } = meta;
	if (repo === undefined || worktree === undefined || baseSha === undefined) return undefined;
	const tips: string[] = [];
	for (const branch of [meta.baseBranch, meta.branch]) {
		if (branch === undefined) return undefined;
		const tip = await git(["-C", repo, "rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`]);
		if (tip.code !== 0) return undefined;
		tips.push(tip.stdout.trim());
	}
	return [...tips, commit, baseSha, worktreeStamp(worktree)].join("\n");
}

/**
 * The worktree's stamp: its index (mtime + size) and the top directory's mtime — a `git checkout` or `add` moves the
 * index, a file created or deleted at the top moves the directory. An edit that only rewrites a file in place leaves
 * both alone, so the backstop is what catches it. `gone` when the worktree (or its `.git`) is not there.
 */
function worktreeStamp(worktree: string): string {
	try {
		const dotGit = join(worktree, ".git");
		const linked = (): string =>
			readFileSync(dotGit, "utf8")
				.trim()
				.replace(/^gitdir: /, "");
		const gitDir = statSync(dotGit).isDirectory() ? dotGit : resolve(worktree, linked());
		const index = statSync(join(gitDir, "index"));
		return `${index.mtimeMs}:${index.size}:${statSync(worktree).mtimeMs}`;
	} catch {
		return "gone";
	}
}
