import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { LanePrLand } from "../src/lane-meta-deps";
import { pollPrLanding } from "../src/lanes/pr-land";
import { isFrozen, type PrLandDeps, type PrLandInput } from "../src/lanes/pr-land-steps";
import { landTask, type TaskLandDeps } from "../src/tasks/land";
import type { TaskRow } from "../src/tasks/ledger";
import { passed, TaskPrWorld } from "./helpers/task-pr-harness";
import { trackedRealTempDir } from "./helpers/tracked-temp-dir";

describe("qa-aj PR landing: owner pause vs freeze", () => {
	describe("landTask (AC-5 a)", () => {
		const row = { taskId: "T-1" } as TaskRow;
		const base = (over: Partial<TaskLandDeps>): { deps: TaskLandDeps; prCalls: string[] } => {
			const prCalls: string[] = [];
			const deps = {
				mode: "auto",
				holdReason: () => undefined,
				pr: async (task: TaskRow) => {
					prCalls.push(task.taskId);
					return { state: "pr-open" as const, url: "https://github.com/acme/widgets/pull/1" };
				},
				...over,
			} as TaskLandDeps;
			return { deps, prCalls };
		};

		test("a paused task is blocked before the PR landing: no push, no PR", async () => {
			const { deps, prCalls } = base({ pausedReason: () => "멈춤 중" });
			expect(await landTask(row, deps)).toEqual({ state: "blocked", reason: "멈춤 중" });
			expect(prCalls).toEqual([]);
		});

		test("control: a freeze alone does not stop the PR landing from starting", async () => {
			const { deps, prCalls } = base({ pausedReason: () => undefined, holdReason: () => "동결 중" });
			expect(await landTask(row, deps)).toMatchObject({ state: "pr-open" });
			expect(prCalls).toEqual(["T-1"]);
		});
	});

	describe("the daemon's PR landing (AC-5 a)", () => {
		let w: TaskPrWorld;
		beforeEach(async () => {
			w = await TaskPrWorld.start();
		});
		afterEach(async () => {
			await w.close();
		});

		/** An owner pause on a task in review: `pauseTask` takes working tasks only, so it goes out and back. */
		function pauseInReview(taskId: string): void {
			const tasks = w.daemon.store.tasks;
			tasks.transition(taskId, "working", "bot", "pause");
			tasks.pauseTask(taskId);
			tasks.transition(taskId, "review", "bot");
		}

		test("a pause that comes while planning (right after planTaskPrLand) blocks before any push or PR", async () => {
			const { row } = w.seed();
			w.judge = async (task) => {
				pauseInReview(task.taskId);
				return passed();
			};
			const outcome = await w.daemon.autoLand(row);
			expect(outcome).toMatchObject({ state: "blocked", reason: expect.stringContaining("멈춤 중") });
			expect(w.fake.callsOf("git", "push")).toHaveLength(0);
			expect(w.fake.calls.filter((call) => call.program === "gh")).toHaveLength(0);
			expect(w.row(row.taskId).status).toBe("review");
		});

		test("control: not paused, the same landing opens the PR", async () => {
			const { row } = w.seed();
			expect(await w.daemon.autoLand(row)).toMatchObject({ state: "pr-open" });
			expect(w.fake.callsOf("git", "push").length).toBeGreaterThan(0);
		});

		test("a pause that comes before #rework stops it: the worker is not woken, the record is blocked", async () => {
			const { row } = w.seed();
			expect(await w.daemon.autoLand(row)).toMatchObject({ state: "pr-open" });
			const sha = w.record(row.taskId)?.sha ?? "";
			w.fake.setCi(sha, "failure", ["test"]);
			pauseInReview(row.taskId);
			await w.poll();
			expect(w.record(row.taskId)).toMatchObject({ state: "blocked" });
			expect(w.row(row.taskId).status).toBe("review");
			expect(
				w.herdr.filter((cmd) => cmd[2] === "prompt" && (cmd[4] ?? "").includes("PR 반영을 마치지 못했습니다")),
			).toHaveLength(0);
			expect(w.fake.callsOf("gh", "merge")).toHaveLength(0);
		});
	});

	describe("mergePr re-reads the freeze after checkBeforeMerge (AC-5 b)", () => {
		const SHA = "a".repeat(40);
		const scratch: string[] = [];
		afterEach(() => {
			for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
		});

		function rig(frozenWhen: { value: boolean }) {
			const dir = trackedRealTempDir(scratch, "jabbu-qa-aj-merge-");
			const ghCalls: string[][] = [];
			const saved: LanePrLand[] = [];
			let merged = false;
			const view = () =>
				JSON.stringify({
					state: merged ? "MERGED" : "OPEN",
					headRefOid: SHA,
					mergeCommit: merged ? "b".repeat(40) : null,
					title: "t",
					body: "b",
				});
			const deps: PrLandDeps = {
				git: async () => ({ code: 0, stdout: "", stderr: "" }),
				tools: {
					git: async () => ({ code: 0, stdout: "", stderr: "" }),
					gh: async (argv) => {
						ghCalls.push(argv);
						if (argv[1] === "merge") merged = true;
						return { code: 0, stdout: view(), stderr: "" };
					},
				},
				signal: new AbortController().signal,
				// The freeze comes while the pre-merge checks run.
				checkLeaks: async () => {
					frozenWhen.value = true;
					return { ok: true };
				},
				gitleaks: undefined,
				worktree: { drift: async () => undefined, cleanUp: async () => undefined },
				removeWorktree: async () => {},
				now: () => 10,
				save: (state) => {
					saved.push({ ...state });
				},
			};
			const prLand: LanePrLand = {
				branch: "lane/x",
				number: 1,
				slug: "acme/widgets",
				pushedSha: SHA,
				pushedAt: 0,
				step: "ci-green",
			};
			const input: PrLandInput = {
				repo: dir,
				worktree: join(dir, "none"),
				branch: "lane/x",
				baseBranch: "main",
				sha: SHA,
				checksHead: SHA,
				title: "t",
				summary: "s",
				config: { mode: "pr" },
				denylistFile: join(dir, "denylist.txt"),
				frozen: () => frozenWhen.value,
				allowMerge: "auto",
				prLand,
			};
			return { deps, input, ghCalls, saved };
		}

		test("frozen during checkBeforeMerge: stays ci-green, no merging step, no gh pr merge, waiting", async () => {
			const { deps, input, ghCalls, saved } = rig({ value: false });
			expect(await pollPrLanding(input, deps)).toEqual({ kind: "waiting" });
			expect(ghCalls.some((argv) => argv[1] === "merge")).toBe(false);
			expect(saved.map((state) => state.step)).not.toContain("merging");
			expect(input.prLand?.step).toBe("ci-green");
		});

		test("control: not frozen, the same landing reaches merging and runs gh pr merge", async () => {
			const frozen = { value: false };
			const { deps, input, ghCalls, saved } = rig(frozen);
			// The checks do not freeze this time.
			deps.checkLeaks = async () => ({ ok: true });
			await pollPrLanding(input, deps).catch(() => undefined);
			expect(saved.map((state) => state.step)).toContain("merging");
			expect(ghCalls.filter((argv) => argv[1] === "merge")).toHaveLength(1);
		});

		test("isFrozen reads a getter each time and a boolean as it is", () => {
			let on = false;
			const getter = { frozen: () => on };
			expect(isFrozen(getter)).toBe(false);
			on = true;
			expect(isFrozen(getter)).toBe(true);
			expect(isFrozen({ frozen: true })).toBe(true);
			expect(isFrozen({ frozen: false })).toBe(false);
		});
	});
});
