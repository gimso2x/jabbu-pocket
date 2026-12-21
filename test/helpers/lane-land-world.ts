import { expect } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLaneHostOps, type LaneHostOps } from "../../src/lanes/host";
import { createLaneLander, type LandLane } from "../../src/lanes/land";
import { defaultGit, type GitResult, type GitRunner } from "../../src/lanes/verify";
import type { Store } from "../../src/store/db";
import type { LaneRow } from "../../src/store/lane-rows";
import { CHANNEL, type WaitingDiscordTransport } from "./bot-home";
import type { FakeOmpDriver } from "./fake-driver";
import { commitIn, git, makeRepo, makeRepoWithRemote } from "./git-fixtures";
import { CHECK_A, countingLand, requireLane, rootIdOf, useLaneWorld } from "./lane-fixtures-a";
import type { LaneHarness, LaneHarnessExtra } from "./lane-harness";

/** Shared setup of the lane-land test files: real git repositories in temp directories, each with a local bare repository as `origin`. Call inside a `describe`. */
export function useLandWorld() {
	const NO_CHECK = "README를 다듬는다";

	const { home, repos, daemons, tempDir, harness } = useLaneWorld("jabbu-lane-land-home-");

	/** The owner's 머지 of lane `name`, settled. */
	async function ownerLand(h: LaneHarness, name: string) {
		const outcome = await h.manager.requestLand(name, "owner");
		await h.settle();
		return outcome;
	}

	/** One manager tick, settled. */
	async function tick(h: LaneHarness): Promise<void> {
		await h.manager.tick();
		await h.settle();
	}

	const baseOf = (repo: string): string => git(repo, "symbolic-ref", "--short", "HEAD");
	const headOf = (repo: string, ref = "HEAD"): string => git(repo, "rev-parse", ref);

	/** A fresh repository on `main` with a local bare repository as `origin`, holding `main`. */
	function repoWithOrigin(): { repo: string; bare: string; base: string } {
		const bare = tempDir("jabbu-lane-land-bare-");
		return { repo: makeRepoWithRemote(repos, bare, { push: true }), bare, base: "main" };
	}

	/** `defaultGit` with every argv recorded; `intercept` may replace one call (to fail after it ran). */
	function recordingGit(intercept?: (args: string[], run: () => Promise<GitResult>) => Promise<GitResult>) {
		const calls: string[][] = [];
		const run: GitRunner = (args) => {
			calls.push(args);
			return intercept === undefined ? defaultGit(args) : intercept(args, () => defaultGit(args));
		};
		const count = (...words: string[]) => calls.filter((args) => words.every((word) => args.includes(word))).length;
		return { git: run, calls, count };
	}

	/** The real host ops with every `runCheck` counted. */
	function countingOps(): { ops: LaneHostOps; checks: () => number } {
		const real = createLaneHostOps();
		let checks = 0;
		return {
			checks: () => checks,
			ops: {
				...real,
				runCheck(input) {
					checks += 1;
					return real.runCheck(input);
				},
			},
		};
	}

	/** The lane's `jabbu_claim_done` of `commit` in its worktree, settled; the reply is returned. */
	async function claim(
		h: LaneHarness,
		lane: { originKey: string; cwd: string },
		summary: string,
		commit = "HEAD",
	): Promise<string> {
		const reply = await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit, summary });
		await h.settle();
		return reply;
	}

	type CloseOver = { title?: string; acceptance?: string[]; risk?: string; file?: string; summary?: string };

	async function closeLane(
		h: LaneHarness,
		repo: string,
		over: CloseOver = {},
	): Promise<{ lane: LaneRow; sha: string }> {
		const started = await startLandLane(h, repo, over);
		const sha = commitIn(started.cwd, over.file ?? "a.txt");
		expect(await claim(h, started, over.summary ?? "a.txt 추가")).toContain("검증 통과");
		return { lane: requireLane(h, started.name), sha };
	}

	/** A fresh repository with an origin, a harness over `extra` and one lane closed on it by `closeLane`. */
	async function closedLane(extra: LaneHarnessExtra = {}, over: CloseOver = {}) {
		const origin = repoWithOrigin();
		const h = harness(extra);
		return { ...origin, h, ...(await closeLane(h, origin.repo, over)) };
	}

	async function startLandLane(
		h: LaneHarness,
		repo: string,
		over: { title?: string; acceptance?: string[]; risk?: string } = {},
	) {
		const started = await h.manager.start({
			title: over.title ?? "land",
			cwd: repo,
			channel: CHANNEL,
			acceptance: over.acceptance ?? [CHECK_A],
			risk: over.risk ?? "L2",
		});
		await h.settle();
		return started;
	}

	/** A harness over a fresh repository with an origin whose real landings are counted; `extra` may name the repository. */
	function countedHarness(extra: (repo: string) => LaneHarnessExtra = () => ({})) {
		const { repo, bare, base } = repoWithOrigin();
		const counted = countingLand();
		const h = harness({ land: counted.land, ...extra(repo) });
		return { repo, bare, base, counted, h };
	}

	/** `countedHarness` with an auto-merge policy over its repository up to risk L2. */
	function autoLandHarness(extra: LaneHarnessExtra = {}) {
		return countedHarness((repo) => ({ autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }), ...extra }));
	}

	/** `repoWithOrigin` and a harness over it. */
	function originHarness(extra: LaneHarnessExtra = {}) {
		return { ...repoWithOrigin(), h: harness(extra) };
	}

	function plainHarness() {
		return { repo: makeRepo(repos), h: harness() };
	}

	/** The core's rebase git with the harness's throwaway identity: the rebase commits, and a bare HOME has no git config. */
	const identityGit: GitRunner = (args) => defaultGit(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);

	const isRebase = (args: string[]): boolean => args.includes("rebase") && !args.includes("--abort");

	/** A core rebase that first hides an edit of `a.txt` in the lane worktree from `git status` (after the drift check). */
	function hidingRebaseGit(worktree: () => string): GitRunner {
		return async (args) => {
			if (isRebase(args)) {
				writeFileSync(join(worktree(), "a.txt"), "hidden edit\n");
				git(worktree(), "update-index", "--assume-unchanged", "a.txt");
			}
			return identityGit(args);
		};
	}

	/** A core rebase held at its start: `entered` resolves once it begins, and it goes on once `gate` resolves. */
	function gatedRebase() {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const rebaseGit: GitRunner = async (args) => {
			if (isRebase(args)) {
				entered.resolve();
				await gate.promise;
			}
			return identityGit(args);
		};
		return { entered, gate, rebaseGit };
	}

	/** `recordingGit` whose first call with all of `words` runs and then throws, as if the landing was killed right after it. */
	function killedAfter(what: string, ...words: string[]) {
		let fail = true;
		return recordingGit(async (args, run) => {
			const result = await run();
			if (fail && words.every((word) => args.includes(word))) {
				fail = false;
				throw new Error(`killed after the ${what}`);
			}
			return result;
		});
	}

	/** Somebody else pushes `theirs.txt` to `bare`'s `base` first: a push from the repository is no longer a fast-forward. */
	function pushTheirs(bare: string, base: string): { other: string; theirs: string } {
		const other = tempDir("jabbu-lane-land-clone-");
		git(other, "clone", "-q", bare, ".");
		const theirs = commitIn(other, "theirs.txt");
		git(other, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
		return { other, theirs };
	}

	/** The owner's 머지 of `lane` after `pushTheirs`: merged here, the push refused (merged-not-pushed). Returns the clone. */
	async function mergedNotPushed(h: LaneHarness, lane: LaneRow, bare: string, base: string): Promise<string> {
		const { other } = pushTheirs(bare, base);
		await ownerLand(h, lane.name);
		expect(requireLane(h, lane.name).meta.land?.state).toBe("merged-not-pushed");
		return other;
	}

	/** The real host ops, except that a worktree removal leaves the lane branch behind. */
	function branchKeepingOps(): LaneHostOps {
		const real = createLaneHostOps();
		return {
			...real,
			async removeWorktree(input) {
				git(input.repo, "worktree", "remove", "--force", input.worktree);
			},
		};
	}

	/** The owner removes the lane's worktree and branch by hand. */
	function removeByHand(repo: string, lane: LaneRow): void {
		rmSync(lane.meta.worktree ?? "", { recursive: true, force: true });
		git(repo, "worktree", "prune");
		git(repo, "branch", "-D", lane.meta.branch ?? "");
	}

	/** The base branch moves ahead (`c.txt`) and the lane merges it into its branch: a real merge commit, returned. */
	function mergeBaseInto(cwd: string, repo: string): string {
		commitIn(repo, "c.txt");
		git(cwd, "merge", "-q", "--no-ff", "-m", "merge base", baseOf(repo));
		return headOf(cwd);
	}

	/** The lines of the bot home's follow-up ledger. */
	function followupLines(): string[] {
		const file = join(home.dir, "followups.jsonl");
		return existsSync(file)
			? readFileSync(file, "utf8")
					.split("\n")
					.filter((line) => line !== "")
			: [];
	}

	/** What a posted message shows now: its last edit, or the post itself. */
	function shownNow(transport: WaitingDiscordTransport, id: string): { text: string; components: string } {
		const edit = transport.calls.findLast((call) => call.method === "editMessage" && call.messageId === id);
		const post = transport.posts().find((call) => call.id === id);
		const shown = edit?.method === "editMessage" ? edit : post;
		return { text: shown?.content ?? "", components: JSON.stringify(shown?.components ?? []) };
	}

	/** Resolves once `name`'s Outcome card ts is written to the lane (subscribed before the close that posts it). */
	function cardRecorded(store: Store, name: string, timeoutMs = 10_000): Promise<void> {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const original = store.patchLane.bind(store);
		const restore = () => {
			clearTimeout(timer);
			store.patchLane = original;
		};
		const timer = setTimeout(() => {
			restore();
			reject(new Error(`lane ${name}: no card recorded`));
		}, timeoutMs);
		store.patchLane = (...args) => {
			const row = original(...args);
			if (row.name === name && row.meta.land?.cardTs !== undefined) {
				restore();
				resolve();
			}
			return row;
		};
		return promise;
	}

	const mergeId = (lane: LaneRow): string => `jabbu:lane:merge:${lane.name}`;
	const discardId = (lane: LaneRow): string => `jabbu:lane:discard:${lane.name}`;
	const rootUpdates = (transport: WaitingDiscordTransport, lane: LaneRow): string[] =>
		transport.calls.flatMap((call) =>
			call.method === "editMessage" && call.messageId === rootIdOf(lane) ? [call.content ?? ""] : [],
		);

	/** Commits `file` in `dir` with content of its own: a lane that added `file` too conflicts with it on a rebase. */
	function conflictIn(dir: string, file = "a.txt"): string {
		writeFileSync(join(dir, file), "written on the base branch\n");
		git(dir, "add", "--", file);
		git(dir, "commit", "-q", "-m", `conflicting ${file}`);
		return headOf(dir);
	}

	/** The lane worktree is back where it was: on its branch at `sha`, clean, and no rebase in progress. */
	function expectRestored(lane: LaneRow, sha: string): void {
		const worktree = lane.meta.worktree ?? "";
		expect(headOf(worktree)).toBe(sha);
		expect(git(worktree, "symbolic-ref", "HEAD")).toBe(`refs/heads/${lane.meta.branch}`);
		expect(git(worktree, "status", "--porcelain")).toBe("");
		for (const dir of ["rebase-merge", "rebase-apply"]) {
			expect(existsSync(git(worktree, "rev-parse", "--path-format=absolute", "--git-path", dir))).toBe(false);
		}
	}

	/** The rebase steer went to the lane exactly once. */
	function expectSteered(h: LaneHarness, lane: LaneRow, base: string): void {
		const steers = h.steers(lane.originKey);
		expect(steers).toHaveLength(1);
		expect(steers[0]).toContain("rebase");
		expect(steers[0]).toContain(base);
		expect(steers[0]).toContain("jabbu_claim_done");
		expect(requireLane(h, lane.name).status).toBe("working");
		expect(requireLane(h, lane.name).history.some((entry) => entry.event === "core_rebased")).toBe(false);
	}

	/** A real landing that notes, at each worktree removal, whether the watched lane child was still up. */
	function watchedLander(): {
		land: LandLane;
		upAtRemoval: boolean[];
		watch(child: FakeOmpDriver | undefined): void;
		up(): boolean;
	} {
		let exited = false;
		const upAtRemoval: boolean[] = [];
		const land = createLaneLander({
			git: defaultGit,
			pushGit: defaultGit,
			removeWorktree: (input) => {
				upAtRemoval.push(!exited);
				return createLaneHostOps().removeWorktree(input);
			},
		});
		return {
			land,
			upAtRemoval,
			watch: (child) => {
				if (child === undefined) throw new Error("no lane child");
				child.onExit(() => {
					exited = true;
				});
			},
			up: () => !exited,
		};
	}

	/** `closedLane` over a watched landing, its closing turn ended: the lane's child rests, still up. */
	async function restingClosedLane() {
		const watched = watchedLander();
		const closed = await closedLane({ land: watched.land });
		const child = closed.h.drivers.get(closed.lane.originKey);
		watched.watch(child);
		child?.release();
		await closed.h.settle();
		expect(watched.up()).toBe(true);
		return { ...closed, watched, child };
	}

	return {
		NO_CHECK,
		home,
		repos,
		daemons,
		tempDir,
		harness,
		ownerLand,
		tick,
		baseOf,
		headOf,
		repoWithOrigin,
		recordingGit,
		countingOps,
		claim,
		closeLane,
		closedLane,
		startLandLane,
		countedHarness,
		autoLandHarness,
		originHarness,
		plainHarness,
		identityGit,
		isRebase,
		hidingRebaseGit,
		gatedRebase,
		killedAfter,
		pushTheirs,
		mergedNotPushed,
		branchKeepingOps,
		removeByHand,
		mergeBaseInto,
		followupLines,
		shownNow,
		cardRecorded,
		mergeId,
		discardId,
		rootUpdates,
		conflictIn,
		expectRestored,
		expectSteered,
		watchedLander,
		restingClosedLane,
	};
}
