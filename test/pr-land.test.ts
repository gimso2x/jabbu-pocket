import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type PrLandCtx, PrLandHost } from "../src/lanes/manager-pr-land";
import { runPrLandSerialized } from "../src/lanes/pr-land-queue";
import type { LaneLand } from "../src/store/lane-meta";
import type { LaneRow } from "../src/store/lane-rows";
import type { TaskRow } from "../src/tasks/ledger";
import { git } from "./helpers/git-fixtures";
import { passed, TaskPrWorld } from "./helpers/task-pr-harness";

// A waiting poll is a successful, non-terminal run: it resets the consecutive land-error budget (guide: "세 번
// 연속"), as the task side deletes its counter on every successful run. No fixture: `settle` is stubbed at the
// manager boundary, so this runs where the lane-pr-land fixtures cannot (the hatch-git wrapper drops `insteadOf`).

describe("PrLandHost.settle waiting (r39 B-F2)", () => {
	test("a successful waiting poll resets the consecutive land-error budget", async () => {
		const saved = {
			branch: "lane/x",
			number: 1,
			slug: "acme/widgets",
			pushedSha: "a".repeat(40),
			pushedAt: 0,
			step: "pr-created" as const,
			lastPolledAt: 5,
		};
		const patches: Partial<LaneLand>[] = [];
		const lane = {
			name: "land",
			meta: { land: { state: "pr-open", errors: 2, prLand: saved } },
		} as unknown as LaneRow;
		const ctx = {
			deps: {
				store: { getLane: () => lane },
				clock: { now: () => 10 },
				log: { warn: () => undefined, info: () => undefined },
			},
			patchLand: (_name: string, patch: Partial<LaneLand>) => {
				patches.push(patch);
				return lane;
			},
		} as unknown as PrLandCtx;
		const host = new PrLandHost(ctx);
		const text = await host.settle(lane, { kind: "waiting" }, false);
		expect(text).toContain("CI를 기다리는");
		expect(patches).toHaveLength(1);
		const patch = patches[0];
		if (patch === undefined) throw new Error("no patch recorded");
		expect("errors" in patch).toBe(true);
		expect(patch.errors).toBeUndefined();
		expect(patch.prLand).toMatchObject({ ...saved, lastPolledAt: 10 });
	});
});

describe("pr-land-queue", () => {
	/** A gate that stays shut until `release()` is called. */
	function gate(): { closed: Promise<void>; release: () => void } {
		let release!: () => void;
		const closed = new Promise<void>((resolve) => {
			release = resolve;
		});
		return { closed, release };
	}

	describe("runPrLandSerialized (r55 F2)", () => {
		test("landings of the same repo run one after another", async () => {
			const order: string[] = [];
			const first = gate();
			const a = runPrLandSerialized("repo-same", async () => {
				order.push("a-start");
				await first.closed;
				order.push("a-end");
			});
			const b = runPrLandSerialized("repo-same", async () => {
				order.push("b-start");
			});
			// Let the queued work settle: `a` started, `b` is still queued behind it.
			await Promise.resolve();
			await Promise.resolve();
			expect(order).toEqual(["a-start"]);
			first.release();
			await Promise.all([a, b]);
			expect(order).toEqual(["a-start", "a-end", "b-start"]);
		});

		test("landings of different repos run together", async () => {
			const order: string[] = [];
			const first = gate();
			const second = gate();
			const a = runPrLandSerialized("repo-one", async () => {
				order.push("a-start");
				await first.closed;
			});
			const b = runPrLandSerialized("repo-two", async () => {
				order.push("b-start");
				await second.closed;
			});
			await Promise.resolve();
			await Promise.resolve();
			expect(order).toEqual(["a-start", "b-start"]);
			first.release();
			second.release();
			await Promise.all([a, b]);
		});

		test("a throwing run does not poison the queue", async () => {
			const failing = runPrLandSerialized("repo-poison", async () => {
				throw new Error("boom");
			});
			await expect(failing).rejects.toThrow("boom");
			const ran: string[] = [];
			await runPrLandSerialized("repo-poison", async () => {
				ran.push("after");
			});
			expect(ran).toEqual(["after"]);
		});
	});
});

describe("pr-land-remerge", () => {
	// 설계 A: the base branch moves on while the core re-judges a local [TASK]'s merged tip. The real daemon, real git in temp
	// directories (a local bare repository as GitHub's copy, a fake `gh`); the remote moves inside the judgement.

	let w: TaskPrWorld;

	afterEach(async () => {
		await w.close();
	});

	const AHEAD = "`origin/main`가 앞서 있습니다";
	const tipOf = (row: TaskRow): string => git(w.repo, "rev-parse", row.branch);
	/** The core's `git merge --no-edit origin/main` calls in the task worktree. */
	const merges = () => w.gitCalls.filter((argv) => argv.includes("merge") && argv.includes("--no-edit"));
	const remerged = () => w.logLines.filter((line) => line.includes("task_pr_land_remerged"));

	/** The judgement passes and, the first time, someone else lands `files` on the remote base branch meanwhile. */
	function moveDuringJudge(files: string[], content?: string): { moved: () => string | undefined } {
		let moved: string | undefined;
		w.judge = async () => {
			moved ??= w.moveBaseAhead(files, content);
			return passed();
		};
		return { moved: () => moved };
	}

	/** The landing went back to the worker with the gate's own "base ahead" rework, the branch left at `tip`. */
	async function expectAheadRework(row: TaskRow, tip: string): Promise<void> {
		const outcome = await w.daemon.autoLand(row);
		expect(outcome).toMatchObject({ state: "rework", reason: expect.stringContaining(AHEAD) });
		expect(w.row(row.taskId).status).toBe("working");
		expect(w.record(row.taskId)).toMatchObject({ state: "rework" });
		expect(tipOf(row)).toBe(tip);
		expect(git(row.worktree, "status", "--porcelain")).toBe("");
		expect(w.fake.callsOf("git", "push")).toHaveLength(0);
		expect(remerged()).toHaveLength(0);
	}

	describe("재merge: 겹치지 않는 기준 이동 + 필수 검사 있음", () => {
		test("rework 없이 PR이 열리고 land_json.sha·push한 커밋이 재merge한 새 tip이다", async () => {
			w = await TaskPrWorld.start({ requiredChecks: ["ci"] });
			const { row, sha } = w.seed();
			const judge = moveDuringJudge(["b.txt"]);
			const outcome = await w.daemon.autoLand(row);
			expect(outcome).toMatchObject({ state: "pr-open" });
			const tip = tipOf(row);
			expect(tip).not.toBe(sha);
			expect(git(row.worktree, "rev-parse", "HEAD^1")).toBe(sha);
			expect(git(row.worktree, "rev-parse", "HEAD^2")).toBe(judge.moved() ?? "");
			expect(w.judgeCalls).toHaveLength(1);
			expect(merges()).toHaveLength(1);
			const record = w.record(row.taskId);
			expect(record).toMatchObject({ state: "active", sha: tip, prLand: { pushedSha: tip } });
			expect(w.row(row.taskId).status).toBe("review");
			expect(git(w.bare, "rev-parse", `refs/heads/${row.branch}`)).toBe(tip);
			expect(remerged()).toHaveLength(1);
			expect(remerged()[0]).toContain(`from=${sha}`);
			expect(remerged()[0]).toContain(`to=${tip}`);
			expect(remerged()[0]).toContain("rounds=1");
		});
	});

	describe("재merge 안 함: 지금과 같은 rework", () => {
		test("기준이 task 파일을 바꿨으면(겹침) merge 없이 rework", async () => {
			w = await TaskPrWorld.start({ requiredChecks: ["ci"] });
			const { row, sha } = w.seed();
			moveDuringJudge(["a.txt"], "base a\n");
			await expectAheadRework(row, sha);
			expect(merges()).toHaveLength(0);
		});

		test("merge 충돌이면 abort 뒤 rework, 워크트리는 merge 전 끝 그대로", async () => {
			w = await TaskPrWorld.start({ requiredChecks: ["ci"] });
			// A file/directory conflict: the names differ (`d` vs `d/f.txt`), the merge still cannot be made.
			const { row, sha } = w.seed({ commits: (wt) => w.commit(wt, ["d/f.txt"]) });
			moveDuringJudge(["d"]);
			await expectAheadRework(row, sha);
			expect(merges()).toHaveLength(1);
			expect(git(row.worktree, "rev-parse", "HEAD")).toBe(sha);
			expect(existsSync(join(git(row.worktree, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD"))).toBe(false);
		});

		test("필수 검사가 없는 저장소는 merge 없이 rework", async () => {
			w = await TaskPrWorld.start();
			const { row, sha } = w.seed();
			moveDuringJudge(["b.txt"]);
			await expectAheadRework(row, sha);
			expect(merges()).toHaveLength(0);
		});

		test("재merge 2회 뒤에도 기준이 또 앞서면 rework(전체 재판정은 다시 돌지 않는다)", async () => {
			w = await TaskPrWorld.start({ requiredChecks: ["ci"] });
			const { row } = w.seed();
			moveDuringJudge(["b0.txt"]);
			let round = 0;
			// Every core merge is followed by yet another commit on the remote base branch.
			w.beforeGit = (argv) => {
				if (argv.includes("merge") && argv.includes("--no-edit")) w.moveBaseAhead([`b${++round}.txt`]);
			};
			const outcome = await w.daemon.autoLand(row);
			expect(outcome).toMatchObject({ state: "rework", reason: expect.stringContaining(AHEAD) });
			expect(merges()).toHaveLength(2);
			expect(w.judgeCalls).toHaveLength(1);
			expect(w.fake.callsOf("git", "push")).toHaveLength(0);
			expect(w.row(row.taskId).status).toBe("working");
			expect(git(row.worktree, "status", "--porcelain")).toBe("");
		});
	});
});
