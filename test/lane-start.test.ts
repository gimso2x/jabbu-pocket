import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { runWorktreeChecks } from "../src/lanes/evaluate";
import { createLaneHostOps } from "../src/lanes/host";
import { laneLandBlockers } from "../src/lanes/land";
import { LaneInputError } from "../src/lanes/manager-constants";
import { assertCheckPlacement, runSignal, type SignalCheck, SignalSyntaxError } from "../src/lanes/signals";
import { parseStartArgs } from "../src/lanes/start-args";
import { silenceParams, stringParam } from "../src/lanes/tool-params";
import { buildWorkStartTool } from "../src/lanes/tools";
import { verifyClaim } from "../src/lanes/verify";
import { resolveLaneRepo } from "../src/lanes/worktree";
import { localDay } from "../src/time";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { git, makeRepo } from "./helpers/git-fixtures";
import { LANE_START, type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("lane-worktree", () => {
	const tempDir = useTempDirs();

	const DAY = localDay(LANE_START, "Asia/Seoul");

	let home: TestHome;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-wt-home-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	/** Lane worktrees git knows for `repo` (the main working tree excluded). */
	const laneWorktrees = (repo: string): string[] =>
		git(repo, "worktree", "list", "--porcelain")
			.split("\n")
			.filter((line) => line.startsWith("worktree "))
			.map((line) => line.slice("worktree ".length))
			.filter((path) => path !== repo);

	/** Directories beside `repo` named like a lane worktree of it. */
	const siblingWorktrees = (repo: string): string[] =>
		readdirSync(dirname(repo)).filter((entry) => entry.startsWith(`${basename(repo)}-l-`));

	describe("lane start creates its own worktree and branch (AC-1)", () => {
		test("worktree `<repo>-l-<day>-01`, branch `lane/L-<day>-01`, cwd keeps the sub path, meta records the lane; the live tree is untouched", async () => {
			const repo = makeRepo(repos);
			mkdirSync(join(repo, "pkg"));
			writeFileSync(join(repo, "pkg", "index.ts"), "export {};\n");
			git(repo, "add", "pkg/index.ts");
			git(repo, "commit", "-q", "-m", "pkg");
			// The owner's own uncommitted work in the live checkout must survive the start as it was.
			writeFileSync(join(repo, "scratch.txt"), "owner wip\n");
			writeFileSync(join(repo, "README.md"), "hello\nedited by owner\n");
			const statusBefore = git(repo, "status", "--porcelain");
			const baseBranch = git(repo, "branch", "--show-current");
			const baseSha = git(repo, "rev-parse", "HEAD");

			const h = laneHarness(home.dir);
			const lane = await h.manager.start({ title: "worktree lane", cwd: join(repo, "pkg"), channel: CHANNEL });
			await h.settle();

			const laneId = `L-${DAY}-01`;
			const worktree = `${repo}-l-${DAY}-01`;
			expect(lane.cwd).toBe(join(worktree, "pkg"));
			expect(existsSync(join(worktree, "pkg", "index.ts"))).toBe(true);
			expect(lane.meta).toMatchObject({
				laneId,
				repo,
				worktree,
				branch: `lane/${laneId}`,
				baseBranch,
				acceptance: [],
				baseSha,
			});
			// No risk named: none is stored, and the lane counts as DEFAULT_LANE_RISK (L3) wherever a risk is compared.
			expect(lane.meta.risk).toBeUndefined();
			expect(h.store.getLane(lane.name)?.meta).toMatchObject({ laneId, worktree, branch: `lane/${laneId}` });
			expect(git(worktree, "branch", "--show-current")).toBe(`lane/${laneId}`);
			expect(git(worktree, "rev-parse", "HEAD")).toBe(baseSha);
			expect(laneWorktrees(repo)).toEqual([worktree]);

			expect(git(repo, "status", "--porcelain")).toBe(statusBefore);
			expect(git(repo, "branch", "--show-current")).toBe(baseBranch);
			expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);

			const prompt = h.prompts(lane.originKey)[0] ?? "";
			expect(prompt.startsWith("prompt:작업: worktree lane\n")).toBe(true);
			expect(prompt).toContain(join(worktree, "pkg"));
			expect(prompt).toContain(`lane/${laneId}`);
			expect(prompt).toContain(baseBranch);
			h.close();
		});
	});

	describe("lane start refusals and concurrency (AC-2)", () => {
		test("a path outside any git repository is refused: no row, no thread, no worktree", async () => {
			const plain = realpathSync(tempDir("jabbu-lane-plain-"));
			repos.push(plain);
			const h = laneHarness(home.dir);
			const refused = await h.manager.start({ title: "plain", cwd: plain, channel: CHANNEL }).catch((e: unknown) => e);
			expect(refused).toBeInstanceOf(LaneInputError);
			expect(String((refused as Error).message)).toContain("git");
			expect(h.store.listLanes()).toHaveLength(0);
			expect(h.transport.posts()).toEqual([]);
			expect(siblingWorktrees(plain)).toEqual([]);
			h.close();
		});

		test("a repository with a detached HEAD is refused: no row, no worktree", async () => {
			const repo = makeRepo(repos);
			git(repo, "checkout", "-q", "--detach");
			const h = laneHarness(home.dir);
			const refused = await h.manager
				.start({ title: "detached", cwd: repo, channel: CHANNEL })
				.catch((e: unknown) => e);
			expect(refused).toBeInstanceOf(LaneInputError);
			expect(String((refused as Error).message)).toContain("HEAD");
			expect(h.store.listLanes()).toHaveLength(0);
			expect(h.transport.posts()).toEqual([]);
			expect(laneWorktrees(repo)).toEqual([]);
			expect(siblingWorktrees(repo)).toEqual([]);
			h.close();
		});

		test("a repository path outside SHELL_SAFE_PATH (space, Hangul) is refused: no row, no worktree", async () => {
			const repo = makeRepo(repos, "jabbu 레인 repo-");
			const h = laneHarness(home.dir);
			const refused = await h.manager.start({ title: "unsafe", cwd: repo, channel: CHANNEL }).catch((e: unknown) => e);
			expect(refused).toBeInstanceOf(LaneInputError);
			expect(h.store.listLanes()).toHaveLength(0);
			expect(h.transport.posts()).toEqual([]);
			expect(laneWorktrees(repo)).toEqual([]);
			expect(siblingWorktrees(repo)).toEqual([]);
			h.close();
		});

		test("two lanes started at once on one repository both start, each in its own worktree and branch (no lease)", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir);
			const [a, b] = await Promise.all([
				h.manager.start({ title: "first", cwd: repo, channel: CHANNEL }),
				h.manager.start({ title: "second", cwd: repo, channel: CHANNEL }),
			]);
			await h.settle();
			expect(h.store.listLanes().map((lane) => lane.status)).toEqual(["working", "working"]);
			const worktrees = [`${repo}-l-${DAY}-01`, `${repo}-l-${DAY}-02`];
			expect([a.meta.worktree, b.meta.worktree].sort()).toEqual(worktrees);
			expect(a.meta.branch).not.toBe(b.meta.branch);
			expect(a.cwd).not.toBe(b.cwd);
			expect(laneWorktrees(repo).sort()).toEqual(worktrees);
			// A third start on the same repository, while both run, takes the next free id.
			const c = await h.manager.start({ title: "third", cwd: repo, channel: CHANNEL });
			expect(c.meta.laneId).toBe(`L-${DAY}-03`);
			await h.settle();
			h.close();
		});

		test("a lane id already taken by a `lane/*` branch is skipped", async () => {
			const repo = makeRepo(repos);
			git(repo, "branch", `lane/L-${DAY}-01`);
			const h = laneHarness(home.dir);
			const lane = await h.manager.start({ title: "skip", cwd: repo, channel: CHANNEL });
			await h.settle();
			expect(lane.meta.laneId).toBe(`L-${DAY}-02`);
			h.close();
		});
	});

	describe("jabbu_work_start acceptance and risk (AC-3)", () => {
		test("the tool schema offers acceptance and risk", () => {
			const h = laneHarness(home.dir);
			const tool = buildWorkStartTool(h.manager, CHANNEL, `discord/ch/${CHANNEL}`);
			expect(tool.parameters).toMatchObject({
				properties: { acceptance: { type: "array" }, risk: { type: "string" } },
			});
			h.close();
		});

		test("acceptance items are stored with AC ids and the given risk", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir);
			const tool = buildWorkStartTool(h.manager, CHANNEL, `discord/ch/${CHANNEL}`);
			const signal = new AbortController().signal;
			const reply = await tool.execute(
				{
					title: "accepted",
					cwd: repo,
					risk: "L1",
					acceptance: ['README에 한 줄 [check: command ["bun","run","check"]]', "AC-2: 문서를 고친다"],
				},
				{ signal },
			);
			expect(reply).toContain("lane accepted started");
			expect(h.store.getLane("accepted")?.meta).toMatchObject({
				risk: "L1",
				acceptance: [
					{ id: "AC-1", text: 'README에 한 줄 [check: command ["bun","run","check"]]' },
					{ id: "AC-2", text: "문서를 고친다" },
				],
			});
			await h.settle();
			const prompt = h.prompts("jabbu/work/accepted")[0] ?? "";
			expect(prompt).toContain("AC-1");
			expect(prompt).toContain("문서를 고친다");
			h.close();
		});

		test("omitted: risk L3 and acceptance []", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir);
			const tool = buildWorkStartTool(h.manager, CHANNEL, `discord/ch/${CHANNEL}`);
			await tool.execute({ title: "defaults", cwd: repo }, { signal: new AbortController().signal });
			const lane = h.store.getLane("defaults");
			if (lane === undefined) throw new Error("no lane defaults");
			expect(lane.meta).toMatchObject({ acceptance: [] });
			// Unrated: no risk is stored (lane-review-confidence E), and the auto-merge compares it as L3.
			expect(lane.meta.risk).toBeUndefined();
			expect(laneLandBlockers(lane, { repos: [repo], maxRisk: "L2" }, true, false)).toContain("위험 L3 > L2");
			const atL3 = laneLandBlockers(lane, { repos: [repo], maxRisk: "L3" }, true, false);
			expect(atL3.some((reason) => reason.startsWith("위험"))).toBe(false);
			await h.settle();
			h.close();
		});

		test("a malformed `[check: …]`, an out-of-range risk or a non-list acceptance is refused before anything is created", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir);
			const tool = buildWorkStartTool(h.manager, CHANNEL, `discord/ch/${CHANNEL}`);
			const signal = new AbortController().signal;
			const cases: Record<string, unknown>[] = [
				{ title: "bad-check", cwd: repo, acceptance: ["테스트가 통과한다 [check: bun test]"] },
				{ title: "unclosed", cwd: repo, acceptance: ['열림 [check: command ["true"]'] },
				{ title: "two-checks", cwd: repo, acceptance: ['x [check: command ["true"]] [check: command ["echo","ok"]]'] },
				{ title: "text-after", cwd: repo, acceptance: ['통과 [check: command ["true"]] (근거는 outcome.md)'] },
				{ title: "bad-risk", cwd: repo, risk: "L5" },
				{ title: "numeric-risk", cwd: repo, risk: 2 },
				{ title: "not-list", cwd: repo, acceptance: "README 고치기" },
				{ title: "empty-item", cwd: repo, acceptance: ["  "] },
			];
			for (const params of cases) {
				const refused = await tool.execute(params, { signal }).catch((e: unknown) => e);
				expect(refused, String(params.title)).toBeInstanceOf(LaneInputError);
			}
			expect(h.store.listLanes()).toHaveLength(0);
			expect(h.transport.posts()).toEqual([]);
			expect(laneWorktrees(repo)).toEqual([]);
			h.close();
		});
	});

	describe("host assertBranch accepts lane branches (AC-7)", () => {
		const okRunner = async (cmd: string[]) => ({
			code: 0,
			stdout: cmd.includes("rev-parse") ? `${"a".repeat(40)}\n` : "",
			timedOut: false,
		});

		test("`lane/L-20261110-01` passes; `task/../x`, `lane/L-20261110-01 ;x` are unsafe", async () => {
			const ops = createLaneHostOps({ run: okRunner });
			const input = (branch: string) => ({ repo: "/srv/repo", worktree: "/srv/repo-l-20261110-01", branch });
			expect(await ops.createWorktree(input("lane/L-20261110-01"))).toEqual({ ok: true, value: null });
			await ops.removeWorktree(input("lane/L-20261110-01"));
			expect(await ops.createWorktree(input("task/T-20261110-01"))).toEqual({ ok: true, value: null });
			for (const bad of ["task/../x", "lane/L-20261110-01 ;x"]) {
				await expect(ops.createWorktree(input(bad))).rejects.toThrow("unsafe branch");
				await expect(ops.removeWorktree(input(bad))).rejects.toThrow("unsafe branch");
			}
		});

		test("a nonzero `git worktree remove` rejects instead of reporting success", async () => {
			const run = async (cmd: string[]) => {
				// The remove fails but the worktree is still listed: the leftover must be reported, not swallowed.
				if (cmd.includes("remove")) return { code: 1, stdout: "fatal: 'l-20261110-01' is locked\n", timedOut: false };
				if (cmd.includes("list"))
					return {
						code: 0,
						stdout: "worktree /srv/repo-l-20261110-01\nHEAD eeeeeeee\nbranch refs/heads/lane/L-20261110-01\n\n",
						timedOut: false,
					};
				return { code: 0, stdout: "", timedOut: false };
			};
			const ops = createLaneHostOps({ run });
			await expect(
				ops.removeWorktree({ repo: "/srv/repo", worktree: "/srv/repo-l-20261110-01", branch: "lane/L-20261110-01" }),
			).rejects.toThrow("/srv/repo-l-20261110-01 제거 실패");
		});

		test("a worktree holding a read-only directory is removed whole, branch included", async () => {
			const repo = makeRepo(repos);
			const worktree = `${repo}-l-20261110-01`;
			const branch = "lane/L-20261110-01";
			const ops = createLaneHostOps();
			expect(await ops.createWorktree({ repo, worktree, branch })).toEqual({ ok: true, value: null });
			const frozen = join(worktree, ".upstream", "package");
			mkdirSync(frozen, { recursive: true });
			writeFileSync(join(frozen, "index.ts"), "export {};\n");
			chmodSync(frozen, 0o555);
			await ops.removeWorktree({ repo, worktree, branch });
			expect(existsSync(worktree)).toBe(false);
			expect(laneWorktrees(repo)).toEqual([]);
			expect(git(repo, "branch", "--list", branch)).toBe("");
		});
	});

	describe("lane start symlink containment", () => {
		test("rejects and rolls back when checked-out HEAD symlink escapes worktree", async () => {
			const outside = realpathSync(tempDir("jabbu-lane-outside-"));
			const repo = makeRepo(repos);
			symlinkSync(outside, join(repo, "escape"));
			git(repo, "add", "--", "escape");
			git(repo, "commit", "-q", "-m", "symlink");
			rmSync(join(repo, "escape"));
			mkdirSync(join(repo, "escape", "nested"), { recursive: true });
			const h = laneHarness(home.dir);
			const refused = await h.manager
				.start({ title: "escape", cwd: join(repo, "escape", "nested"), channel: CHANNEL })
				.catch((e: unknown) => e);
			expect(refused).toBeInstanceOf(LaneInputError);
			expect(existsSync(join(outside, "nested"))).toBe(false);
			expect(laneWorktrees(repo)).toEqual([]);
			expect(siblingWorktrees(repo)).toEqual([]);
			expect(git(repo, "branch", "--list", "lane/*")).toBe("");
			expect(h.store.listLanes()).toHaveLength(0);
			h.close();
		});

		test("rejects and rolls back when checked-out HEAD has a dangling symlink", async () => {
			const outside = realpathSync(tempDir("jabbu-lane-dangling-"));
			const repo = makeRepo(repos);
			symlinkSync(join(outside, "missing"), join(repo, "dangling"));
			git(repo, "add", "--", "dangling");
			git(repo, "commit", "-q", "-m", "dangling");
			rmSync(join(repo, "dangling"));
			mkdirSync(join(repo, "dangling", "sub"), { recursive: true });
			const h = laneHarness(home.dir);
			const refused = await h.manager
				.start({ title: "dangling", cwd: join(repo, "dangling", "sub"), channel: CHANNEL })
				.catch((e: unknown) => e);
			expect(refused).toBeInstanceOf(LaneInputError);
			expect(existsSync(join(outside, "missing"))).toBe(false);
			expect(laneWorktrees(repo)).toEqual([]);
			expect(git(repo, "branch", "--list", "lane/*")).toBe("");
			h.close();
		});

		test("creates untracked subdirectory inside worktree when safe", async () => {
			const repo = makeRepo(repos);
			mkdirSync(join(repo, "untracked", "deep"), { recursive: true });
			const h = laneHarness(home.dir);
			const lane = await h.manager.start({
				title: "untracked-dir",
				cwd: join(repo, "untracked", "deep"),
				channel: CHANNEL,
			});
			await h.settle();
			expect(lane.cwd).toBe(join(lane.meta.worktree ?? "", "untracked", "deep"));
			expect(existsSync(lane.cwd)).toBe(true);
			h.close();
		});
	});
});

describe("lane-start-idempotent", () => {
	// Lane start retries are idempotent and a launch-failed lane's thread is archived.

	const signal = new AbortController().signal;
	const PARENT = "discord/dm/1";

	let home: TestHome;
	let repos: string[];
	let h: LaneHarness;
	let repo: string;

	beforeEach(() => {
		home = makeHome("jabbu-lane-idempotent-home-");
		repos = [];
		repo = makeRepo(repos);
	});

	afterEach(() => {
		h?.close();
		home.remove();
		for (const dir of repos) removeRepoAndWorktrees(dir);
	});

	const roots = (title: string) =>
		h.transport.calls.filter((call) => call.method === "createMessage" && call.content === `🔄 ${title}`);
	const archives = () => h.transport.calls.filter((call) => call.method === "patchChannel" && call.archived === true);

	/** A harness whose lane omp has no commands loaded: a `super-plan` start is refused at launch. */
	function refusingHarness(extra: Parameters<typeof laneHarness>[1] = {}): LaneHarness {
		const sessions = new FakeSessionStore();
		return laneHarness(home.dir, {
			...extra,
			driver: (_origin, sessionDir) =>
				new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true, commands: [] }),
		});
	}

	const launchRefusedStart = (title: string) =>
		h.manager.start({
			title,
			cwd: repo,
			channel: CHANNEL,
			parentOrigin: PARENT,
			workflow: { name: "super-plan", reason: "plan" },
		});

	describe("a repeated start of the same request", () => {
		beforeEach(() => {
			h = laneHarness(home.dir);
		});

		test("reuseOpen returns the open lane: one row, one worktree, one root", async () => {
			const first = await h.manager.start({
				title: "same",
				cwd: repo,
				channel: CHANNEL,
				parentOrigin: PARENT,
				reuseOpen: true,
			});
			const second = await h.manager.start({
				title: "same",
				cwd: repo,
				channel: CHANNEL,
				parentOrigin: PARENT,
				reuseOpen: true,
			});
			await h.settle();
			expect(first.reused).toBeUndefined();
			expect(second.reused).toBe(true);
			expect(second.name).toBe(first.name);
			expect(second.startNote).toContain(first.name);
			expect(h.store.listLanes()).toHaveLength(1);
			expect(existsSync(first.meta.worktree ?? "")).toBe(true);
			expect(roots("same")).toHaveLength(1);
			expect(first.meta.requestedCwd).toBe(repo);
		});

		test("a closed (launch-failed) lane of the same key does not block a new start", async () => {
			h.close();
			h = refusingHarness();
			const failed = await launchRefusedStart("retry");
			await h.settle();
			expect(h.store.getLane(failed.name)?.status).toBe("closed");
			const again = await h.manager.start({
				title: "retry",
				cwd: repo,
				channel: CHANNEL,
				parentOrigin: PARENT,
				reuseOpen: true,
			});
			await h.settle();
			expect(again.reused).toBeUndefined();
			expect(again.name).not.toBe(failed.name);
			expect(h.store.listLanes()).toHaveLength(2);
		});

		test("another title or cwd under the same parentOrigin opens its own lane", async () => {
			const other = makeRepo(repos);
			const base = { channel: CHANNEL, parentOrigin: PARENT, reuseOpen: true };
			const a = await h.manager.start({ ...base, title: "alpha", cwd: repo });
			const b = await h.manager.start({ ...base, title: "beta", cwd: repo });
			const c = await h.manager.start({ ...base, title: "alpha", cwd: other });
			await h.settle();
			expect(new Set([a.name, b.name, c.name]).size).toBe(3);
			expect([a, b, c].some((lane) => lane.reused === true)).toBe(false);
		});

		test("two concurrent starts of one key: one is refused, one lane exists", async () => {
			const input = { title: "race", cwd: repo, channel: CHANNEL, parentOrigin: PARENT };
			const results = await Promise.allSettled([h.manager.start(input), h.manager.start(input)]);
			await h.settle();
			const refused = results.filter((r) => r.status === "rejected");
			expect(refused).toHaveLength(1);
			const reason = (refused[0] as PromiseRejectedResult).reason;
			expect(reason).toBeInstanceOf(LaneInputError);
			expect((reason as Error).message).toContain("시작하는 중");
			expect(h.store.listLanes()).toHaveLength(1);
		});

		test("a start that ends in a refusal leaves no key behind", async () => {
			h.close();
			h = laneHarness(home.dir, { maxLanes: () => 1 });
			await h.manager.start({ title: "occupant", cwd: repo, channel: CHANNEL, parentOrigin: PARENT });
			const input = { title: "capped", cwd: repo, channel: CHANNEL, parentOrigin: PARENT };
			for (let attempt = 0; attempt < 2; attempt += 1) {
				const error = await h.manager.start(input).then(
					() => undefined,
					(e: unknown) => e as Error,
				);
				expect(error).toBeDefined();
				expect(error?.message).not.toContain("시작하는 중");
			}
			await h.settle();
			expect(h.store.listLanes()).toHaveLength(1);
		});

		test("a reservation start opens a new lane even if the same key is open", async () => {
			const prereq = await h.manager.start({ title: "prereq", cwd: repo, channel: CHANNEL, parentOrigin: PARENT });
			const twin = await h.manager.start({ title: "next step", cwd: repo, channel: CHANNEL, parentOrigin: PARENT });
			await h.settle();
			const reservation = await h.manager.reserve({
				args: { title: "next step", cwd: repo, channel: CHANNEL },
				after: [prereq.name],
				originKey: PARENT,
				threadRef: prereq.threadRef,
			});
			h.store.transitionLane(prereq.name, "done-claimed", { event: "claimed" });
			h.store.transitionLane(prereq.name, "closed", { event: "landed" }, { land: { state: "landed", attempts: 0 } });
			await h.manager.tick();
			await h.settle();
			const outcome = await h.manager.startReservation(reservation.id);
			await h.settle();
			expect(outcome.handled).toBe(true);
			const started = h.store.getLaneReservation(reservation.id);
			expect(started?.laneName).toBeTruthy();
			expect(started?.laneName).not.toBe(twin.name);
			expect(h.store.listLanes()).toHaveLength(3);
		});
	});

	describe("work_start tool reply", () => {
		test("a reused lane answers already open, not started", async () => {
			h = laneHarness(home.dir);
			const tool = buildWorkStartTool(h.manager, CHANNEL, PARENT);
			const first = String(await tool.execute({ title: "tooled", cwd: repo }, { signal }));
			const second = String(await tool.execute({ title: "tooled", cwd: repo }, { signal }));
			await h.settle();
			expect(first).toContain("started");
			expect(second).toContain("already open");
			expect(second).not.toContain("started");
			expect(h.store.listLanes()).toHaveLength(1);
		});
	});

	describe("thread archive of a failed start", () => {
		test("failLaunch archives the lane thread once, by the thread id", async () => {
			h = refusingHarness();
			const lane = await launchRefusedStart("archived");
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("closed");
			const rootId = lane.threadRef.split(":")[1];
			expect(archives()).toEqual([
				expect.objectContaining({ method: "patchChannel", channelId: rootId, archived: true }),
			]);
		});

		test("an archive that throws leaves the lane closed", async () => {
			h = refusingHarness();
			// Renames and archives share one Discord PATCH: fail only the archived call.
			const patchChannel = h.transport.patchChannel.bind(h.transport);
			h.transport.patchChannel = async (args) => {
				await patchChannel(args);
				if (args.archived === true) throw new Error("archive down");
			};
			const lane = await launchRefusedStart("archive-throws");
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("closed");
			expect(archives()).toHaveLength(1);
			expect(h.logs.some((line) => line.includes("lane_thread_archive_failed"))).toBe(true);
		});

		test("a failed sync edit keeps the thread unarchived", async () => {
			h = refusingHarness();
			h.transport.failNext.editMessage = [new Error("edit down")];
			const lane = await launchRefusedStart("edit-fails");
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("closed");
			expect(archives()).toHaveLength(0);
		});

		test("owner messages queued during a refused lane launch are discarded without dispatch_failed or missing-worktree notices", async () => {
			const hookEntered = Promise.withResolvers<void>();
			const hookGate = Promise.withResolvers<void>();
			h = refusingHarness();
			const originalFailLaunch = h.manager.failLaunch.bind(h.manager);
			h.manager.failLaunch = async (originKey, reason) => {
				hookEntered.resolve();
				await hookGate.promise;
				await originalFailLaunch(originKey, reason);
			};
			const lane = await launchRefusedStart("refused-owner-race");
			await hookEntered.promise;
			const ownerMsg = {
				platform: "discord" as const,
				originKey: lane.originKey,
				threadRef: lane.threadRef,
				platformMessageId: "owner-during-refusal",
				text: "추가 지시",
				userId: "owner-1",
				ownerVerified: true as const,
				createdAt: Date.now(),
			};
			const queued = h.route(ownerMsg);
			hookGate.resolve();
			await queued;
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("closed");
			expect(h.store.getInbound("owner-during-refusal")).toMatchObject({
				state: "discarded",
				opRef: "refused:owner-during-refusal",
			});
			expect(h.store.listInbound({ originKey: lane.originKey, state: "pending" })).toEqual([]);
			const postedTexts = h.transport.calls
				.filter((call) => call.method === "createMessage")
				.map((call) => String(call.content ?? ""));
			expect(postedTexts.some((text) => text.includes("작업 폴더가 없습니다"))).toBe(false);
			expect(h.logs.some((line) => line.includes("dispatch_failed"))).toBe(false);
		});

		test("start failing after openThread archives the thread once", async () => {
			h = laneHarness(home.dir);
			const original = h.transport.createMessage.bind(h.transport);
			let posts = 0;
			h.transport.createMessage = async (args) => {
				posts += 1;
				if (posts === 2) throw new Error("status post down");
				return original(args);
			};
			await expect(h.manager.start({ title: "late", cwd: repo, channel: CHANNEL })).rejects.toThrow();
			expect(archives()).toHaveLength(1);
			expect(h.store.listLanes()).toEqual([]);
		});

		test("start failing before openThread archives nothing", async () => {
			h = laneHarness(home.dir);
			h.transport.failNext.startThread = [new Error("thread down")];
			await expect(h.manager.start({ title: "early", cwd: repo, channel: CHANNEL })).rejects.toThrow();
			expect(archives()).toHaveLength(0);
			h.transport.failNext.createMessage = [new Error("root down")];
			await expect(h.manager.start({ title: "earlier", cwd: repo, channel: CHANNEL })).rejects.toThrow();
			expect(archives()).toHaveLength(0);
		});
	});

	describe("a start that throws after the lane row is inserted", () => {
		test("closes the lane and removes its worktree, so a retry cannot leave a second working lane", async () => {
			const repoB = makeRepo(repos);
			let fail = false;
			h = laneHarness(home.dir, {
				repoMatches: async () => {
					if (fail) throw new Error("spawn EMFILE");
					return false;
				},
			});
			await h.manager.start({ title: "first", cwd: repo, channel: CHANNEL, parentOrigin: PARENT });
			await h.settle();
			const first = h.store.listLanes().find((lane) => lane.title === "first");
			fail = true;
			await expect(
				h.manager.start({ title: "second", cwd: repoB, channel: CHANNEL, parentOrigin: PARENT }),
			).rejects.toThrow("spawn EMFILE");
			await h.settle();
			const second = h.store.listLanes().find((lane) => lane.title === "second");
			expect(second?.status).toBe("closed");
			expect(existsSync(second?.meta.worktree ?? "")).toBe(false);
			expect(h.prompts(second?.originKey ?? "")).toHaveLength(0);
			// Nothing unrelated is touched, and the retry opens exactly one new live lane.
			expect(existsSync(first?.meta.worktree ?? "")).toBe(true);
			fail = false;
			const retry = await h.manager.start({ title: "second", cwd: repoB, channel: CHANNEL, parentOrigin: PARENT });
			await h.settle();
			const live = h.store.listLanes().filter((lane) => lane.status === "working");
			expect(live.map((lane) => lane.name).sort()).toEqual([first?.name ?? "", retry.name].sort());
		});
	});

	describe("round 35 F5: a wrong-typed brief is refused", () => {
		beforeEach(() => {
			h = laneHarness(home.dir);
		});

		test("a wrong-typed brief refuses instead of starting a lane with no task description", async () => {
			const tool = buildWorkStartTool(h.manager, CHANNEL, PARENT);
			await expect(tool.execute({ title: "do it", cwd: repo, brief: 123 }, { signal })).rejects.toThrow(
				"brief must be a string",
			);
			expect(h.store.listLanes()).toEqual([]);
		});
	});
});

describe("lane-qa-j", () => {
	const repos: string[] = [];
	afterEach(() => {
		for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	describe("lane start in a nested repository (qa-j 51)", () => {
		function nestedRepo(): { outer: string; inner: string } {
			const outer = makeRepo(repos);
			const inner = join(outer, "inner");
			mkdirSync(inner);
			git(inner, "init", "-q");
			writeFileSync(join(inner, "a.txt"), "a\n");
			git(inner, "add", "a.txt");
			git(inner, "commit", "-q", "-m", "init");
			return { outer, inner };
		}

		test("refused while the sibling worktree path would show up in the outer repository", async () => {
			const { inner } = nestedRepo();
			const found = await resolveLaneRepo(inner);
			expect(found.ok).toBe(false);
			if (!found.ok) expect(found.problem).toContain("바깥");
		});

		test("allowed when the outer repository ignores that path", async () => {
			const { outer, inner } = nestedRepo();
			writeFileSync(join(outer, ".gitignore"), "inner-l-*\n");
			const found = await resolveLaneRepo(inner);
			expect(found.ok).toBe(true);
		});
	});

	describe("clean-tree check sees changes hidden from status (qa-j 113)", () => {
		test("an --assume-unchanged edit refuses the claim; an untouched skip-worktree path does not", async () => {
			const repo = makeRepo(repos);
			writeFileSync(join(repo, "b.txt"), "b\n");
			git(repo, "add", "b.txt");
			git(repo, "commit", "-q", "-m", "b");
			git(repo, "update-index", "--skip-worktree", "b.txt");
			const clean = await verifyClaim({ repo, commit: "HEAD", summary: "x" }, repo);
			expect(clean.ok).toBe(true);
			git(repo, "update-index", "--assume-unchanged", "README.md");
			writeFileSync(join(repo, "README.md"), "hidden edit\n");
			expect(git(repo, "status", "--porcelain")).toBe("");
			const refused = await verifyClaim({ repo, commit: "HEAD", summary: "x" }, repo);
			expect(refused.ok).toBe(false);
			if (!refused.ok) expect(refused.reasons.join("\n")).toContain("README.md");
		});
	});

	describe("[check:] runs (qa-j 53, 54)", () => {
		test("a check that dirties the worktree defers the judgement and is not remembered (53)", async () => {
			const repo = makeRepo(repos);
			const known = new Map<string, SignalCheck>();
			const run = await runWorktreeChecks(createLaneHostOps(), repo, () => known, [
				{
					id: "AC-1",
					signal: 'command ["bun","-e","require(\\"node:fs\\").writeFileSync(\\"made-by-check.txt\\",\\"x\\")"]',
				},
			]);
			expect("deferred" in run).toBe(true);
			if ("deferred" in run) expect(run.deferred).toContain("worktree");
			expect(known.size).toBe(0);
		});

		test("a tail-anchored stdout regex sees the end of an output larger than 64KB (54)", async () => {
			const repo = makeRepo(repos);
			const ops = createLaneHostOps();
			const result = await runSignal(
				'command ["bun","-e","process.stdout.write(\\"line\\\\n\\".repeat(40000)+\\"END\\\\n\\")"] stdout~"END\\\\s*$"',
				{
					runCheck: (argv) => ops.runCheck({ worktree: repo, argv, timeoutMs: 20_000 }),
					readBytes: async () => undefined,
				},
			);
			expect(result).toMatchObject({ ok: true });
		});
	});

	// A read that blocked on a FIFO would never settle: the test's own timeout catches it, with room for a loaded machine
	// (a fixed 3s race here failed under a parallel full run).
	const HANG_LIMIT_MS = 30_000;

	describe("task document and check-file reads never block or leave the worktree (qa-j 57, 121, 115)", () => {
		const fifoIn = (dir: string, name: string): string => {
			const path = join(dir, name);
			expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
			return path;
		};

		test(
			"a FIFO in place of a document: readBytes refuses at once (57)",
			async () => {
				const repo = makeRepo(repos);
				const fifo = fifoIn(repo, "spec.md");
				const ops = createLaneHostOps();
				expect(await ops.readBytes(fifo)).toMatchObject({ ok: false });
			},
			HANG_LIMIT_MS,
		);

		test(
			"[check: file] refuses a symlink, a path through a symlinked directory, and a FIFO (115)",
			async () => {
				const repo = makeRepo(repos);
				const outside = makeRepo(repos);
				symlinkSync(join(outside, "README.md"), join(repo, "link.txt"));
				symlinkSync(outside, join(repo, "linkdir"));
				git(repo, "add", "link.txt", "linkdir");
				git(repo, "commit", "-q", "-m", "links");
				const fifo = fifoIn(repo, "pipe.txt");
				const ops = createLaneHostOps();
				const read = (path: string) =>
					runWorktreeChecks(ops, repo, () => new Map(), [{ id: "AC-1", signal: `file ${path}` }]).then((run) =>
						"results" in run ? run.results[0] : undefined,
					);
				for (const path of ["link.txt", "linkdir/README.md", "pipe.txt"]) {
					const outcome = await read(path).catch((error: unknown) => String(error));
					expect(typeof outcome === "object" && outcome?.ok).not.toBe(true);
				}
				expect(fifo).toContain("pipe.txt");
			},
			HANG_LIMIT_MS,
		);
	});

	describe("a second [check:] block behind an unpaired double quote (qa-j 120)", () => {
		test("is refused at registration", () => {
			const text = 'x "unclosed [check: command ["ls","a"]] [check: command ["ls","b"]]';
			expect(() => assertCheckPlacement(text)).toThrow(SignalSyntaxError);
		});
	});
});

// Work lanes always run on this machine: a `host` other than blank/"local" is refused with `remote_lane_removed`.
describe("parseStartArgs host (remote lanes removed)", () => {
	test('blank, absent and any-case "local" are accepted', () => {
		expect(() => parseStartArgs({ host: "local" }, undefined)).not.toThrow();
		expect(() => parseStartArgs({ host: "LOCAL" }, undefined)).not.toThrow();
		expect(() => parseStartArgs({ host: "  local  " }, undefined)).not.toThrow();
		expect(() => parseStartArgs({ host: "" }, undefined)).not.toThrow();
		expect(() => parseStartArgs({}, undefined)).not.toThrow();
	});

	test('host "build-box" is refused with remote_lane_removed', () => {
		expect(() => parseStartArgs({ host: "build-box" }, undefined)).toThrow("remote_lane_removed");
		expect(() => parseStartArgs({ host: "auto" }, undefined)).toThrow("remote_lane_removed");
	});
});

describe("stringParam", () => {
	test("a missing value is required", () => {
		expect(() => stringParam({}, "title")).toThrow(LaneInputError);
		expect(() => stringParam({}, "title")).toThrow("title is required");
	});

	test("a present wrong-typed value is a type error, not 'required'", () => {
		for (const bad of [123, true, null, {}, ["x"]]) {
			expect(() => stringParam({ title: bad }, "title")).toThrow(LaneInputError);
			expect(() => stringParam({ title: bad }, "title")).toThrow("title must be a non-empty string");
			expect(() => stringParam({ title: bad }, "title")).not.toThrow("title is required");
		}
	});

	test("a blank string is a type error, not 'required'", () => {
		expect(() => stringParam({ title: "   " }, "title")).toThrow("title must be a non-empty string");
	});

	test("a non-empty string passes through", () => {
		expect(stringParam({ title: "  work  " }, "title")).toBe("  work  ");
	});
});

describe("silenceParams", () => {
	test("a wrong-typed reversible refuses instead of silently disabling the fallback", () => {
		for (const bad of ["yes", 1, 0, {}, null]) {
			expect(() => silenceParams({ reversible: bad })).toThrow(LaneInputError);
			expect(() => silenceParams({ reversible: bad })).toThrow("reversible must be true or false");
		}
	});

	test("a wrong-typed recommend refuses instead of being dropped", () => {
		for (const bad of [42, true, {}, ["A"]]) {
			expect(() => silenceParams({ recommend: bad })).toThrow(LaneInputError);
			expect(() => silenceParams({ recommend: bad })).toThrow("recommend must be a string");
		}
	});

	test("correctly typed values pass through unchanged", () => {
		expect(silenceParams({})).toEqual({ reversible: false });
		expect(silenceParams({ reversible: true, recommend: "A로 진행" })).toEqual({
			reversible: true,
			recommend: "A로 진행",
		});
		expect(silenceParams({ reversible: false })).toEqual({ reversible: false });
	});
});
