import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { LaneLandRepoConfig } from "../src/config-validate";
import type { LanePrLand, PrLandOutcome } from "../src/lane-meta-deps";
import { type PrLandCtx, PrLandHost } from "../src/lanes/manager-pr-land";
import { openPrLanding, pollPrLanding } from "../src/lanes/pr-land";
import { runPrLandSerialized } from "../src/lanes/pr-land-queue";
import { allowMergeOf, isFrozen, type PrLandDeps, type PrLandInput, prOpenedText } from "../src/lanes/pr-land-steps";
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

describe("autoMerge 게이트 (AC-2·AC-3, stubbed deps)", () => {
	// The landing pieces are scripted at the `PrLandDeps` boundary: no git, no gh, no worktree — only the calls made and
	// the state saved are observed. The clock is injected, so the CI grace holds are waited out without sleeping.

	const SLUG = "acme/widgets";
	const URL = `https://github.com/${SLUG}/pull/7`;
	const GITHUB_URL = `https://github.com/${SLUG}.git`;
	const SHA = "a".repeat(40);
	const MERGED_SHA = "c".repeat(40);

	interface Landing {
		config: LaneLandRepoConfig;
		deps: PrLandDeps;
		/** Every state the landing saved. */
		saves: LanePrLand[];
		/** `gh` argv of every call. */
		gh: string[][];
		/** `git` argv of every call (both the local reads and the network tools). */
		git: string[][];
		/** Every leak check run. */
		leaks: Parameters<PrLandDeps["checkLeaks"]>[0][];
		/** `gh pr merge` argv of every call. */
		merges: string[][];
		/** `gh api` (check-run / workflow-run) reads. */
		api: number;
		/** What `gh pr view` answers: the merge call moves it to MERGED, like GitHub. */
		state: "OPEN" | "MERGED" | "CLOSED";
		now: number;
	}

	/** A landing over a scripted `gh`: a PR 7 on `lane/x`, no check runs, a clean leak check. */
	function landing(opts: { config?: Partial<LaneLandRepoConfig>; head?: string } = {}): Landing {
		const world = {
			config: { mode: "pr", ...opts.config } as LaneLandRepoConfig,
			deps: undefined as unknown as PrLandDeps,
			saves: [] as LanePrLand[],
			gh: [] as string[][],
			git: [] as string[][],
			leaks: [] as Parameters<PrLandDeps["checkLeaks"]>[0][],
			merges: [] as string[][],
			api: 0,
			state: "OPEN" as Landing["state"],
			now: 1_000_000,
		};
		const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
		world.deps = {
			git: async (argv) => {
				world.git.push(argv);
				return argv.includes("--get") ? ok(`${GITHUB_URL}\n`) : ok();
			},
			tools: {
				git: async (argv) => {
					world.git.push(argv);
					return ok();
				},
				gh: async (argv) => {
					world.gh.push(argv);
					const [group, verb] = argv;
					if (group === "api") {
						world.api += 1;
						// No check run at all: `none`, unless the landing never reads the CI.
						return ok('{"total_count":0,"check_runs":[]}');
					}
					if (group !== "pr") return { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` };
					if (verb === "list") return ok("[]");
					if (verb === "create") return ok(`${URL}\n`);
					if (verb === "merge") {
						world.merges.push(argv);
						world.state = "MERGED";
						return ok();
					}
					if (verb === "view")
						return ok(
							JSON.stringify({
								state: world.state,
								headRefOid: opts.head ?? SHA,
								mergeCommit: world.state === "MERGED" ? { oid: MERGED_SHA } : null,
								title: "t",
								body: "b",
							}),
						);
					return { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` };
				},
			},
			signal: new AbortController().signal,
			checkLeaks: async (input) => {
				world.leaks.push(input);
				return { ok: true };
			},
			gitleaks: undefined,
			worktree: { drift: async () => undefined, cleanUp: async () => undefined },
			removeWorktree: async () => {},
			now: () => world.now,
			save: (saved) => {
				world.saves.push(saved);
			},
		};
		return world;
	}

	function inputOf(world: Landing, over: Partial<PrLandInput> = {}): PrLandInput {
		return {
			repo: "/repo",
			worktree: "/repo/none",
			branch: "lane/x",
			baseBranch: "main",
			sha: SHA,
			checksHead: SHA,
			title: "t",
			summary: "s",
			config: world.config,
			denylistFile: "/denylist.txt",
			frozen: false,
			...over,
		};
	}

	/** An opened PR of this landing, as `pollPrLanding` finds it. */
	const opened = (over: Partial<LanePrLand> = {}): LanePrLand => ({
		branch: "lane/x",
		number: 7,
		url: URL,
		slug: SLUG,
		pushedSha: SHA,
		pushedAt: 0,
		step: "pr-created",
		...over,
	});

	const reasonOf = (outcome: PrLandOutcome): string => ("reason" in outcome ? outcome.reason : "");

	test("AC-2 autoMerge:false — 누출 검사·push·PR 생성은 그대로 하고 ci-green에서 머지 없이 held", async () => {
		const world = landing({ config: { autoMerge: false, requiredChecks: [] } });
		const outcome = await openPrLanding(inputOf(world), world.deps);
		expect(outcome).toMatchObject({ kind: "pr-open", autoMerge: false });
		expect(world.leaks).toHaveLength(1);
		expect(world.git.some((argv) => argv.includes("push"))).toBe(true);
		expect(world.gh.some((argv) => argv[0] === "pr" && argv[1] === "create")).toBe(true);
		const saved = world.saves.at(-1);
		expect(saved).toMatchObject({ number: 7, url: URL, slug: SLUG, pushedSha: SHA, step: "pr-created" });

		const polled = await pollPrLanding({ ...inputOf(world), prLand: saved }, world.deps);
		expect(polled).toMatchObject({ kind: "held" });
		expect(reasonOf(polled)).toContain("PR 생성 완료 — 자동 머지 꺼짐");
		expect(reasonOf(polled)).toContain(URL);
		expect(world.gh.filter((argv) => argv[1] === "view")).toHaveLength(1);
		expect(world.api).toBe(0);
		expect(world.merges).toHaveLength(0);
	});

	test("AC-2 step merging 재개는 차단되지 않는다: 누출 재검사 뒤 gh pr merge 1회로 병합·sync·landed", async () => {
		const world = landing({ config: { autoMerge: false, requiredChecks: [] } });
		const outcome = await pollPrLanding({ ...inputOf(world), prLand: opened({ step: "merging" }) }, world.deps);
		expect(outcome).toMatchObject({ kind: "landed", mergedSha: MERGED_SHA, pushed: "origin/main" });
		expect(world.leaks).toHaveLength(1);
		expect(world.merges).toHaveLength(1);
		expect(world.merges[0]).toEqual(expect.arrayContaining(["--squash", "--match-head-commit", SHA]));
		expect(world.saves.some((saved) => saved.step === "merged")).toBe(true);
		expect(world.saves.at(-1)).toMatchObject({ step: "synced", mergedSha: MERGED_SHA });
	});

	test("AC-2 GitHub에서 이미 MERGED된 PR은 머지 0회로 merged→synced→landed로 정리한다", async () => {
		const world = landing({ config: { autoMerge: false, requiredChecks: [] } });
		world.state = "MERGED";
		const outcome = await pollPrLanding({ ...inputOf(world), prLand: opened() }, world.deps);
		expect(outcome).toMatchObject({ kind: "landed", mergedSha: MERGED_SHA });
		expect(world.merges).toHaveLength(0);
		// The judged commit is the merged head: no cherry/merge-base probe of the base branch.
		expect(world.git.some((argv) => argv.includes("cherry"))).toBe(false);
		expect(world.saves.some((saved) => saved.step === "merged")).toBe(true);
		expect(world.saves.at(-1)).toMatchObject({ step: "synced", mergedSha: MERGED_SHA });
	});

	test("AC-3 requiredChecks: [] + allowMerge false — viewPr 뒤 CI를 읽지 않고(gh api 0) 바로 held", async () => {
		const world = landing({ config: { requiredChecks: [] } });
		const outcome = await pollPrLanding({ ...inputOf(world), prLand: opened(), allowMerge: false }, world.deps);
		expect(outcome).toMatchObject({ kind: "held" });
		expect(reasonOf(outcome)).toContain("PR 생성 완료 — 자동 머지 꺼짐");
		expect(reasonOf(outcome)).toContain(URL);
		expect(world.gh.filter((argv) => argv[1] === "view")).toHaveLength(1);
		expect(world.api).toBe(0);
		expect(world.merges).toHaveLength(0);
	});

	test("AC-3 requiredChecks: [] + allowMerge owner — ci-green을 거쳐 누출 재검사·--match-head-commit로 머지한다", async () => {
		const world = landing({ config: { requiredChecks: [] } });
		const outcome = await pollPrLanding({ ...inputOf(world), prLand: opened(), allowMerge: "owner" }, world.deps);
		expect(outcome).toMatchObject({ kind: "landed", mergedSha: MERGED_SHA });
		expect(world.api).toBe(0);
		// The pre-merge leak check on the PR's own title/body, once.
		expect(world.leaks).toHaveLength(1);
		expect(world.merges).toHaveLength(1);
		expect(world.merges[0]).toEqual(expect.arrayContaining(["--squash", "--match-head-commit", SHA]));
		expect(world.saves.some((saved) => saved.step === "ci-green")).toBe(true);
	});

	test("AC-3 requiredChecks: [] + allowMerge auto — CI 없음은 ciGraceMs까지 기다리고 그 뒤 held", async () => {
		const world = landing({ config: { requiredChecks: [], ciGraceMs: 10 * 60_000 } });
		const first = await pollPrLanding(
			{ ...inputOf(world), prLand: opened({ pushedAt: world.now }), allowMerge: "auto" },
			world.deps,
		);
		expect(first).toMatchObject({ kind: "waiting" });
		// The auto path still reads the CI (the shortcut is only for the two owner paths).
		expect(world.api).toBeGreaterThan(0);
		const kept = world.saves.at(-1);
		expect(kept).toMatchObject({ ci: { verdict: "none", sha: SHA } });
		world.now += 10 * 60_000;
		const second = await pollPrLanding({ ...inputOf(world), prLand: kept, allowMerge: "auto" }, world.deps);
		expect(second).toMatchObject({ kind: "held" });
		expect(reasonOf(second)).toContain("CI가 돌지 않음");
		expect(world.merges).toHaveLength(0);
	});

	test("AC-5 b 머지 직전 검사(checkBeforeMerge) 중에 동결되면 ci-green에 머물고 merging·gh pr merge 없이 waiting", async () => {
		const world = landing({ config: { requiredChecks: [] } });
		const frozen = { value: false };
		world.deps.checkLeaks = async () => {
			// The freeze comes while the pre-merge checks run.
			frozen.value = true;
			return { ok: true };
		};
		const input = { ...inputOf(world, { frozen: () => frozen.value }), prLand: opened(), allowMerge: "owner" as const };
		expect(await pollPrLanding(input, world.deps)).toEqual({ kind: "waiting" });
		expect(world.merges).toHaveLength(0);
		expect(world.saves.map((saved) => saved.step)).not.toContain("merging");
		expect(world.saves.at(-1)?.step).toBe("ci-green");
	});

	test("AC-5 b control: 동결 없이 같은 반영은 merging을 거쳐 gh pr merge를 한 번 한다", async () => {
		const world = landing({ config: { requiredChecks: [] } });
		await pollPrLanding({ ...inputOf(world), prLand: opened(), allowMerge: "owner" }, world.deps);
		expect(world.saves.map((saved) => saved.step)).toContain("merging");
		expect(world.merges).toHaveLength(1);
	});

	describe("해석 규칙", () => {
		test("isFrozen reads a getter each time and a boolean as it is", () => {
			let on = false;
			const getter = { frozen: () => on };
			expect(isFrozen(getter)).toBe(false);
			on = true;
			expect(isFrozen(getter)).toBe(true);
			expect(isFrozen({ frozen: true })).toBe(true);
			expect(isFrozen({ frozen: false })).toBe(false);
		});

		test("allowMergeOf: 입력 > mergeApproved > config.autoMerge", () => {
			expect(allowMergeOf({ config: { mode: "pr" } })).toBe("auto");
			expect(allowMergeOf({ config: { mode: "pr", autoMerge: false } })).toBe(false);
			expect(
				allowMergeOf({ config: { mode: "pr", autoMerge: false }, prLand: { branch: "b", mergeApproved: true } }),
			).toBe("owner");
			// An explicit input wins over both: a `merging` re-entry keeps going, a fresh open with autoMerge off does not.
			expect(
				allowMergeOf({
					config: { mode: "pr", autoMerge: false },
					prLand: { branch: "b", mergeApproved: true },
					allowMerge: false,
				}),
			).toBe(false);
			expect(allowMergeOf({ config: { mode: "pr" }, allowMerge: "owner" })).toBe("owner");
		});

		test("prOpenedText: autoMerge false는 오너 확인 문구, 그 밖에는 코어 머지 문구", () => {
			expect(prOpenedText(URL, false)).toBe(`🔄 PR을 열었습니다 — 자동 머지 꺼짐(확인 후 머지 대기): ${URL}`);
			expect(prOpenedText(URL, true)).toBe(`🔄 PR을 열었습니다 — CI가 초록이면 코어가 squash 머지합니다: ${URL}`);
			expect(prOpenedText(undefined, false)).toContain("자동 머지 꺼짐");
			expect(prOpenedText(undefined, true)).toContain("squash 머지합니다");
		});
	});
});
