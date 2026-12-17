import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import type { Daemon } from "../src/daemon/daemon";
import { dispatchEnv } from "../src/dispatch/omp";
import { createLaneLander, type LandLane, type LandRequest } from "../src/lanes/land";
import { defaultGit } from "../src/lanes/verify";
import { createLogger } from "../src/log";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { redact } from "../src/redact";
import type { TaskJudgement } from "../src/tasks/checker";
import { acceptanceItems, docsDirOf } from "../src/tasks/docs";
import type { TaskEvaluation } from "../src/tasks/evaluate";
import { createTaskHostOps } from "../src/tasks/host";
import { clip, landTask, type TaskLandDeps, type TaskLandResult, taskLandHold } from "../src/tasks/land";
import { type RemoteLandEnv, tempRefOf } from "../src/tasks/land-remote";
import { landRemoteFfTask, landTaskFor } from "../src/tasks/land-remote-ff";
import type { TaskRow } from "../src/tasks/ledger";
import { discordBinding, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { git } from "./helpers/git-fixtures";
import { passed } from "./helpers/task-pr-harness";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("task-land", () => {
	const tempDir = useTempDirs();

	const CHANNEL = "111111111111111111";
	const THREAD = "222222222222222222";
	const GUILD = "300000000000000001";
	const clock = { now: () => Date.now() };

	const git = (dir: string, ...args: string[]): string =>
		execFileSync("git", ["-C", dir, ...args], { env: dispatchEnv(process.env), encoding: "utf8" }).trim();

	/** A clean judgement: the re-judgement lets the tip through unless a test says otherwise. */
	const passed = (over: Partial<TaskJudgement> = {}): TaskEvaluation => ({
		ok: true,
		judgement: { problems: [], integrityWarnings: [], ...over } as Partial<TaskJudgement> as TaskJudgement,
	});

	let root: string;
	let origin: string;
	let repo: string;
	let home: TestHome;
	let daemon: Daemon;
	/** The re-judgement every core landing of this test gets (the seam keeps the daemon's other deps). */
	let judge: (row: TaskRow) => Promise<TaskEvaluation>;
	let landCalls: number;

	beforeEach(async () => {
		root = tempDir("jabbu-task-land-");
		origin = join(root, "origin.git");
		repo = join(root, "repo");
		execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: dispatchEnv(process.env) });
		execFileSync("git", ["init", "-q", "-b", "main", repo], { env: dispatchEnv(process.env) });
		git(repo, "config", "user.name", "t");
		git(repo, "config", "user.email", "t@example.test");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "readme\n");
		git(repo, "add", "README.md");
		git(repo, "commit", "-q", "-m", "init");
		git(repo, "remote", "add", "origin", origin);
		git(repo, "push", "-q", "origin", "main");
		judge = async () => passed();
		landCalls = 0;
		home = makeHome("jabbu-task-land-home-");
		const sessions = new FakeSessionStore();
		// The daemon's channels, as production REST would return them: without them `ingestOwner`
		// (kind "ch") cannot tell the server channel from a DM (r42 C-F3 drops the unknown channel).
		const transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD });
		daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			log: createLogger({ sink: () => {}, clock, redact }),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
			taskLand: (row, deps) => {
				landCalls += 1;
				return landTask(row, { ...deps, judge: (task) => judge(task) });
			},
		});
		await daemon.start();
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	const commitFile = (dir: string, name: string, text: string, message: string): string => {
		writeFileSync(join(dir, name), text);
		git(dir, "add", name);
		git(dir, "commit", "-q", "-m", message);
		return git(dir, "rev-parse", "HEAD");
	};

	/** A records checkout of its own (`recordsRepo`) on `main`, one commit, under the test's scratch root. */
	function makeRecordsRepo(): string {
		const dir = join(root, "records");
		execFileSync("git", ["init", "-q", "-b", "main", dir], { env: dispatchEnv(process.env) });
		git(dir, "config", "user.name", "t");
		git(dir, "config", "user.email", "t@example.test");
		git(dir, "config", "commit.gpgsign", "false");
		commitFile(dir, "README.md", "records\n", "init");
		return dir;
	}

	/**
	 * A reached local task in review: its worktree on `task/<ID>` with one feature commit (`a.txt`) and a docs commit whose
	 * outcome.md and PROGRESS.md name the feature commit (9 and 7 hex digits) plus `extraEvidence`. `baseSha` is the
	 * worktree's HEAD right after it was created (what `startTask` stores). With `recordsRepo` (records mode) the documents
	 * sit in `<recordsRepo>/docs/tasks/<ID>` and nothing but the feature commit is on the branch.
	 */
	function seed(extraEvidence = "", recordsRepo?: string): { row: TaskRow; feat: string } {
		const tasks = daemon.store.tasks;
		const registered = tasks.register({
			title: "로그 회전",
			risk: "L2",
			originKey: `discord/ch/${CHANNEL}/t/${THREAD}`,
			threadRef: `${CHANNEL}:${THREAD}`,
			host: null,
			repo,
			acceptance: acceptanceItems(["하나"]),
			...(recordsRepo === undefined ? {} : { recordsRoot: recordsRepo }),
		});
		const { worktree, branch, taskId } = registered;
		git(repo, "worktree", "add", "-q", "-b", branch, worktree, "main");
		tasks.setBaseSha(taskId, git(worktree, "rev-parse", "HEAD"));
		const feat = commitFile(worktree, "a.txt", "task a\n", "feat: a");
		const docs = docsDirOf(registered);
		mkdirSync(docs, { recursive: true });
		writeFileSync(join(docs, "outcome.md"), `## AC-1\n- commit: ${feat.slice(0, 9)} feat: a\n${extraEvidence}`);
		writeFileSync(join(docs, "PROGRESS.md"), `- [x] S1 | 증거: commit ${feat.slice(0, 7)}\n`);
		if (recordsRepo === undefined) {
			git(worktree, "add", "docs");
			git(worktree, "commit", "-q", "-m", "docs: evidence");
		}
		tasks.transition(taskId, "review", "bot");
		return { row: tasks.require(taskId), feat };
	}

	const mergeInbounds = () => daemon.store.listInbound().filter((row) => row.textRef.trim().startsWith("머지해"));
	const tipOf = (row: TaskRow): string => git(repo, "rev-parse", row.branch);
	const moveMainAhead = (): string => commitFile(repo, "b.txt", "main b\n", "feat: b on main");

	describe("landTask through Daemon.autoLand (real git)", () => {
		test("AC-1: base not ahead: landed, main ff to the fixed sha and pushed, worktree and branch gone, done by core-land, no '머지해'", async () => {
			const { row } = seed();
			const sha = tipOf(row);
			const result = await daemon.autoLand(row);
			expect(result).toMatchObject({ state: "landed", baseBranch: "main", sha, pushed: "origin/main", notes: [] });
			expect(git(repo, "rev-parse", "main")).toBe(sha);
			expect(git(origin, "rev-parse", "main")).toBe(sha);
			expect(existsSync(row.worktree)).toBe(false);
			expect(git(repo, "branch", "--list", row.branch)).toBe("");
			expect(daemon.store.tasks.require(row.taskId).status).toBe("done");
			expect(daemon.store.tasks.history(row.taskId).at(-1)).toMatchObject({
				fromStatus: "review",
				toStatus: "done",
				actor: "core-land",
			});
			expect(landCalls).toBe(1);
			expect(mergeInbounds()).toHaveLength(0);
		});

		test("AC-2: base ahead: core rebase, a commit replacing the stale evidence hashes, landed at that sha", async () => {
			const { row, feat } = seed();
			const mainB = moveMainAhead();
			const result = await daemon.autoLand(row);
			expect(result.state).toBe("landed");
			if (result.state !== "landed") return;
			expect(result.rebase).toEqual({ oldSha: expect.any(String), newSha: result.sha });
			expect(git(repo, "rev-parse", "main")).toBe(result.sha);
			expect(git(repo, "merge-base", "--is-ancestor", mainB, result.sha)).toBe("");
			expect(git(repo, "log", "-1", "--format=%s", result.sha)).toBe(
				`docs(task): ${row.taskId} rebase 뒤 증거 해시 갱신`,
			);
			const newFeat = git(repo, "log", "-1", "--format=%H", "--grep=^feat: a$", result.sha);
			expect(newFeat).not.toBe(feat);
			const outcome = git(repo, "show", `${result.sha}:docs/tasks/${row.taskId}/outcome.md`);
			const progress = git(repo, "show", `${result.sha}:docs/tasks/${row.taskId}/PROGRESS.md`);
			expect(outcome).toContain(`- commit: ${newFeat.slice(0, 9)} feat: a`);
			expect(progress).toContain(`commit ${newFeat.slice(0, 7)}`);
			for (const text of [outcome, progress]) expect(text).not.toContain(feat.slice(0, 7));
			expect(daemon.store.tasks.require(row.taskId).status).toBe("done");
			expect(mergeInbounds()).toHaveLength(0);
		});

		test("AC-9: a lone root PROGRESS.md in a local [TASK] worktree is still refused (no archive hook)", async () => {
			const { row } = seed();
			writeFileSync(join(repo, ".git", "info", "exclude"), "/PROGRESS.md\n");
			writeFileSync(join(row.worktree, "PROGRESS.md"), "task progress\n");
			const sha = tipOf(row);
			const result = await daemon.autoLand(row);
			expect(result.state).toBe("landed");
			if (result.state !== "landed") return;
			expect(result.notes.join("\n")).toContain("git이 무시하는 파일 1건(PROGRESS.md)");
			expect(existsSync(row.worktree)).toBe(true);
			expect(git(repo, "branch", "--list", row.branch)).not.toBe("");
			expect(git(repo, "rev-parse", "main")).toBe(sha);
		});

		describe("AC-3: handoff — main does not move, exactly one '머지해'", () => {
			/** Lands, then checks: handoff naming `reason`, main at `mainBefore`, one "머지해", the task still in review. */
			async function expectHandoff(row: TaskRow, reason: string, mainBefore: string) {
				const result = await daemon.autoLand(row);
				expect(result).toMatchObject({ state: "handoff", reason: expect.stringContaining(reason) });
				expect(git(repo, "rev-parse", "main")).toBe(mainBefore);
				expect(git(origin, "rev-parse", "main")).not.toBe(tipOf(row));
				expect(mergeInbounds()).toHaveLength(1);
				expect(daemon.store.tasks.require(row.taskId).status).toBe("review");
				return result;
			}

			test("rebase conflict: worktree branch back at OLD", async () => {
				const { row } = seed();
				const old = tipOf(row);
				const main = commitFile(repo, "a.txt", "main a\n", "feat: other a on main");
				await expectHandoff(row, "rebase 실패(충돌)", main);
				expect(tipOf(row)).toBe(old);
				expect(git(row.worktree, "status", "--porcelain")).toBe("");
			});

			test("evidence hash without a pair: worktree branch back at OLD", async () => {
				git(repo, "checkout", "-q", "-b", "side");
				const side = commitFile(repo, "s.txt", "side\n", "feat: side");
				git(repo, "checkout", "-q", "main");
				const { row } = seed(`- commit: ${side.slice(0, 10)} side\n`);
				const old = tipOf(row);
				const main = moveMainAhead();
				await expectHandoff(row, `해시 짝 없음: ${side.slice(0, 10)}`, main);
				expect(tipOf(row)).toBe(old);
			});

			test("change lost in the rebase: worktree branch back at OLD", async () => {
				const { row } = seed();
				const old = tipOf(row);
				// main already has the task's a.txt change: the rebase drops the feature commit, a.txt leaves the branch diff.
				const main = commitFile(repo, "a.txt", "task a\n", "feat: same a on main");
				await expectHandoff(row, "rebase 뒤 변경 유실: a.txt", main);
				expect(tipOf(row)).toBe(old);
			});

			test("dirty worktree (an untracked file): worktree branch at OLD", async () => {
				const { row } = seed();
				const old = tipOf(row);
				writeFileSync(join(row.worktree, "scratch.txt"), "x\n");
				await expectHandoff(row, "worktree에 커밋 안 된 변경 1건: ?? scratch.txt", git(repo, "rev-parse", "main"));
				expect(tipOf(row)).toBe(old);
			});

			test("hidden change (--assume-unchanged): refused up front, the edit survives", async () => {
				const { row } = seed();
				const old = tipOf(row);
				git(row.worktree, "update-index", "--assume-unchanged", "a.txt");
				writeFileSync(join(row.worktree, "a.txt"), "hidden edit\n");
				expect(git(row.worktree, "status", "--porcelain")).toBe("");
				await expectHandoff(
					row,
					"worktree에 커밋 안 된 변경 1건: a.txt (status가 숨긴 변경)",
					git(repo, "rev-parse", "main"),
				);
				expect(tipOf(row)).toBe(old);
				expect(readFileSync(join(row.worktree, "a.txt"), "utf8")).toBe("hidden edit\n");
			});

			test("a live-checkout origin (receive.denyCurrentBranch=ignore) is refused up front: worktree branch at OLD", async () => {
				const { row } = seed();
				const old = tipOf(row);
				const live = join(root, "live-checkout");
				execFileSync("git", ["clone", "-q", origin, live], { env: dispatchEnv(process.env) });
				git(live, "config", "receive.denyCurrentBranch", "ignore");
				git(repo, "remote", "set-url", "origin", live);
				await expectHandoff(row, "비베어 원격 가능성", git(repo, "rev-parse", "main"));
				expect(tipOf(row)).toBe(old);
			});

			test("a plain local origin (a normal checkout, denyCurrentBranch at its default) lands without a handoff", async () => {
				const { row } = seed();
				const sha = tipOf(row);
				const plain = join(root, "plain-checkout");
				execFileSync("git", ["clone", "-q", origin, plain], { env: dispatchEnv(process.env) });
				git(repo, "remote", "set-url", "origin", plain);
				const result = await daemon.autoLand(row);
				// The merge happens; only the push into the default-refusing checkout is refused (merged-not-pushed).
				expect(result.state === "landed" || result.state === "merged-not-pushed").toBe(true);
				expect(git(repo, "rev-parse", "main")).toBe(sha);
			});

			test("re-judgement problem after a rebase: the branch stays rebased (OLD→NEW on the result)", async () => {
				const { row } = seed();
				const old = tipOf(row);
				const main = moveMainAhead();
				judge = async () => passed({ problems: ["check AC-1 실패: exit 1"] });
				const result = await expectHandoff(row, "재판정 문제: check AC-1 실패", main);
				expect(result).toMatchObject({ rebase: { oldSha: old, newSha: tipOf(row) } });
				expect(tipOf(row)).not.toBe(old);
				expect(git(repo, "merge-base", "--is-ancestor", main, tipOf(row))).toBe("");
			});

			test("integrity warning", async () => {
				const { row } = seed();
				judge = async () => passed({ integrityWarnings: ["무결성 guard_deletion: 검사 삭제"] });
				await expectHandoff(row, "무결성 경고: 무결성 guard_deletion", git(repo, "rev-parse", "main"));
			});

			test("judgement error (failed evaluation, and a throwing judge)", async () => {
				const { row } = seed();
				judge = async () => ({ ok: false, error: "spec.md read failed" });
				await expectHandoff(row, "판정 오류: spec.md read failed", git(repo, "rev-parse", "main"));
			});

			test("judgement that throws", async () => {
				const { row } = seed();
				judge = async () => {
					throw new Error("check runner died");
				};
				await expectHandoff(row, "판정 오류: check runner died", git(repo, "rev-parse", "main"));
			});

			test("branch moved after the re-judgement", async () => {
				const { row } = seed();
				judge = async (task) => {
					commitFile(task.worktree, "late.txt", "late\n", "feat: late");
					return passed();
				};
				await expectHandoff(row, "검증 뒤 브랜치가 움직임", git(repo, "rev-parse", "main"));
			});
		});

		test("AC-9: push refused: merged-not-pushed, done, no '머지해'", async () => {
			const hook = join(origin, "hooks", "pre-receive");
			writeFileSync(hook, "#!/bin/sh\necho refused-by-test >&2\nexit 1\n");
			chmodSync(hook, 0o755);
			const { row } = seed();
			const sha = tipOf(row);
			const result = await daemon.autoLand(row);
			expect(result).toMatchObject({ state: "merged-not-pushed", sha, reason: expect.stringContaining("rejected") });
			expect(git(repo, "rev-parse", "main")).toBe(sha);
			expect(git(origin, "rev-parse", "main")).not.toBe(sha);
			expect(daemon.store.tasks.require(row.taskId)).toMatchObject({ status: "done" });
			expect(mergeInbounds()).toHaveLength(0);
		});

		test("AC-9: a status change right before the merge (a resume): blocked, main unmoved, no '머지해'", async () => {
			const { row } = seed();
			const main = git(repo, "rev-parse", "main");
			judge = async (task) => {
				daemon.store.tasks.transition(task.taskId, "working", "bot", "resume");
				return passed();
			};
			expect(await daemon.autoLand(row)).toEqual({ state: "blocked", reason: "TASK 상태가 working로 바뀜" });
			expect(git(repo, "rev-parse", "main")).toBe(main);
			expect(daemon.store.tasks.require(row.taskId).status).toBe("working");
			expect(mergeInbounds()).toHaveLength(0);
		});
	});

	describe("landTask deps (real git)", () => {
		/** Deps over a plain lander; `holdReason` and the lander as the test needs. */
		function deps(over: Partial<TaskLandDeps> = {}): TaskLandDeps {
			return {
				land: createLaneLander({ removeWorktree: (input) => createTaskHostOps().removeWorktree(input) }),
				mode: "auto",
				judge: async () => passed(),
				holdReason: () => undefined,
				ledger: daemon.store.tasks,
				afterDone: async () => [],
				...over,
			};
		}

		test.each<[string, (row: TaskRow) => string | undefined]>([
			["frozen", (row) => taskLandHold(row, { frozen: true, paused: false, hold: undefined })],
			["paused", (row) => taskLandHold(row, { frozen: false, paused: true, hold: undefined })],
			["autoland.hold", (row) => taskLandHold(row, { frozen: false, paused: false, hold: "코드 롤백" })],
			[
				"status change",
				(row) => taskLandHold({ ...row, status: "working" }, { frozen: false, paused: false, hold: undefined }),
			],
		])("AC-9: %s right before the merge: blocked, main and the branch unmoved", async (_name, hold) => {
			const { row } = seed();
			const main = git(repo, "rev-parse", "main");
			const tip = tipOf(row);
			const result = await landTask(row, deps({ holdReason: () => hold(row) }));
			expect(result.state).toBe("blocked");
			expect(git(repo, "rev-parse", "main")).toBe(main);
			expect(tipOf(row)).toBe(tip);
			expect(daemon.store.tasks.require(row.taskId).status).toBe("review");
		});

		describe("button click vs. integrity warnings (L3 task)", () => {
			const l3 = (row: TaskRow): TaskRow => ({ ...row, risk: "L3" });

			test.each([
				"무결성 guard_deletion_without_adversarial_regression: test/x.test.ts",
				"무결성 undeclared_feature_removal: src/x.ts",
			])("button: %s still hands it back", async (warning) => {
				const { row } = seed();
				const result = await landTask(
					l3(row),
					deps({ mode: "button", judge: async () => passed({ integrityWarnings: [warning] }) }),
				);
				expect(result).toMatchObject({ state: "handoff", reason: expect.stringContaining(warning) });
			});
		});

		test("AC-10: a lane landing and a task landing on one repository share one lander: zero overlap", async () => {
			const events: string[] = [];
			const laneGate = Promise.withResolvers<void>();
			const laneInRemove = Promise.withResolvers<void>();
			const taskQueued = Promise.withResolvers<void>();
			const lander = createLaneLander({
				removeWorktree: async (input) => {
					const who = input.branch.startsWith("lane/") ? "lane" : "task";
					if (who === "lane") {
						laneInRemove.resolve();
						await laneGate.promise;
					}
					await createTaskHostOps().removeWorktree(input);
					events.push(`${who}:end`);
				},
				git: async (args) => {
					// A landing opens by looking up its claim commit: one batched `rev-parse <sha>^{commit} … --`, or (when
					// that batch cannot resolve everything) `cat-file -e <sha>` right after it.
					const batched = args[2] === "rev-parse" && args.at(-1) === "--";
					const opening = args.includes("cat-file")
						? args.at(-1)
						: batched
							? args[3]?.replace(/\^\{commit\}$/, "")
							: undefined;
					const event = opening === laneSha ? "lane:start" : "task:start";
					if (opening !== undefined && events.at(-1) !== event) events.push(event);
					return defaultGit(args);
				},
			});
			// The lane: its own worktree and branch in the same repository, one commit on main.
			const laneWorktree = join(root, "lane-wt");
			git(repo, "worktree", "add", "-q", "-b", "lane/L-20261116-01", laneWorktree, "main");
			const laneSha = commitFile(laneWorktree, "lane.txt", "lane\n", "feat: lane");
			const laneRequest: LandRequest = {
				repo,
				baseBranch: "main",
				branch: "lane/L-20261116-01",
				worktree: laneWorktree,
				sha: laneSha,
				push: true,
			};
			const { row } = seed();
			const laneLanding = lander(laneRequest);
			await laneInRemove.promise;
			const shared: LandLane = (request, hooks) => {
				taskQueued.resolve();
				return lander(request, hooks);
			};
			const taskLanding = landTask(row, deps({ land: shared }));
			await taskQueued.promise;
			laneGate.resolve();
			expect(await laneLanding).toMatchObject({ state: "landed" });
			// The task branch is no longer a fast-forward of main: the core rebases it and lands at the new tip.
			const result = await taskLanding;
			expect(result.state).toBe("landed");
			expect(events.filter((event) => event.endsWith(":start") || event.endsWith(":end"))).toEqual([
				"lane:start",
				"lane:end",
				"task:start",
				"task:end",
			]);
			expect(daemon.store.tasks.require(row.taskId).status).toBe("done");
		});

		test("r42 F1: done 전이 실패: blocked, afterDone 미호출, main·worktree 그대로", async () => {
			const { row } = seed();
			const main = git(repo, "rev-parse", "main");
			const tip = tipOf(row);
			let afterDoneCalls = 0;
			const result = await landTask(
				row,
				deps({
					land: async () => ({ state: "landed" as const, preSha: tip }),
					ledger: {
						transition: () => {
							throw new Error("review → done 전이 불가");
						},
						setBaseSha: () => {},
					},
					afterDone: async () => {
						afterDoneCalls += 1;
						return [];
					},
				}),
			);
			expect(result.state).toBe("blocked");
			if (result.state !== "blocked") return;
			expect(result.reason).toContain("원장 done 전이 실패");
			expect(afterDoneCalls).toBe(0);
			expect(git(repo, "rev-parse", "main")).toBe(main);
			expect(tipOf(row)).toBe(tip);
			expect(existsSync(row.worktree)).toBe(true);
			expect(daemon.store.tasks.require(row.taskId).status).toBe("review");
		});

		test("r57 F2: 머지 뒤 hold 발생: done 진행, hold는 notes로 남기고 afterDone 호출", async () => {
			const { row } = seed();
			const main = git(repo, "rev-parse", "main");
			const tip = tipOf(row);
			let afterDoneCalls = 0;
			let holdCalls = 0;
			const result = await landTask(
				row,
				deps({
					land: async () => ({ state: "landed" as const, preSha: tip }),
					holdReason: () => {
						holdCalls += 1;
						return holdCalls === 1 ? undefined : "TASK 상태가 working로 바뀜";
					},
					afterDone: async () => {
						afterDoneCalls += 1;
						return [];
					},
				}),
			);
			// The merge already happened (the stub lander stands in for it): a hold now is a note, not a stranding —
			// the done transition and afterDone still run. (Supersedes the r42 pin of `blocked` + no `afterDone`.)
			expect(result.state).toBe("landed");
			if (result.state !== "landed") return;
			expect(result.notes).toEqual(["머지 중 반영 보류 발생: TASK 상태가 working로 바뀜"]);
			expect(holdCalls).toBe(2);
			expect(afterDoneCalls).toBe(1);
			expect(git(repo, "rev-parse", "main")).toBe(main);
			expect(tipOf(row)).toBe(tip);
			expect(existsSync(row.worktree)).toBe(true);
			expect(daemon.store.tasks.require(row.taskId).status).toBe("done");
		});
	});

	describe("기록 모드(recordsRepo): the core landing leaves the records out of the code branch (real git)", () => {
		let recordsRepo: string;
		beforeEach(() => {
			recordsRepo = makeRecordsRepo();
			home.config.recordsRepo = recordsRepo;
		});

		test("AC-3 기록 모드: a core landing leaves no docs/tasks or doc/plans path in the main diff", async () => {
			mkdirSync(join(recordsRepo, "doc/plans"), { recursive: true });
			writeFileSync(join(recordsRepo, "doc/plans/x.md"), "# 스펙\n");
			const { row } = seed("", recordsRepo);
			const before = git(repo, "rev-parse", "main");
			const result = await daemon.autoLand(row);
			expect(result).toMatchObject({ state: "landed", baseBranch: "main" });
			if (result.state !== "landed") return;
			const names = git(repo, "diff", "--name-only", `${before}..main`).split("\n");
			expect(names).toEqual(["a.txt"]);
			expect(names.filter((name) => name.startsWith("docs/tasks") || name.startsWith("doc/plans"))).toEqual([]);
			expect(git(repo, "rev-parse", "main")).toBe(result.sha);
			// The documents stay where they were: in the records checkout, not in the worktree's history.
			expect(existsSync(join(recordsRepo, "docs/tasks", row.taskId, "outcome.md"))).toBe(true);
			expect(daemon.store.tasks.require(row.taskId).status).toBe("done");
		});

		test("AC-4 기록 모드 증거 해시: after a rebase the records checkout's outcome.md and PROGRESS.md carry the new hash, committed there only", async () => {
			const { row, feat } = seed("", recordsRepo);
			const mainB = moveMainAhead();
			const result = await daemon.autoLand(row);
			expect(result.state).toBe("landed");
			if (result.state !== "landed") return;
			// The landed tip is the rebased feature commit itself: no evidence commit rides on the code branch.
			expect(result.rebase).toEqual({ oldSha: expect.any(String), newSha: result.sha });
			expect(git(repo, "log", "-1", "--format=%s", result.sha)).toBe("feat: a");
			expect(git(repo, "log", "--format=%s", `${mainB}..${result.sha}`)).toBe("feat: a");
			expect(git(repo, "log", "--format=%s", result.sha)).not.toContain("증거 해시 갱신");
			expect(git(repo, "diff", "--name-only", `${mainB}..${result.sha}`)).toBe("a.txt");
			const newFeat = git(repo, "rev-parse", result.sha);
			expect(newFeat).not.toBe(feat);
			const dir = join(recordsRepo, "docs/tasks", row.taskId);
			const outcome = readFileSync(join(dir, "outcome.md"), "utf8");
			const progress = readFileSync(join(dir, "PROGRESS.md"), "utf8");
			expect(outcome).toContain(`- commit: ${newFeat.slice(0, 9)} feat: a`);
			expect(progress).toContain(`commit ${newFeat.slice(0, 7)}`);
			for (const text of [outcome, progress]) expect(text).not.toContain(feat.slice(0, 7));
			// The refresh is a commit of the records checkout, path-limited to this task's directory.
			expect(git(recordsRepo, "log", "-1", "--format=%s", "--", `docs/tasks/${row.taskId}`)).toBe(
				`docs(task): ${row.taskId} rebase 뒤 증거 해시 갱신`,
			);
			expect(git(recordsRepo, "status", "--porcelain", "--", `docs/tasks/${row.taskId}`)).toBe("");
			expect(daemon.store.tasks.require(row.taskId).status).toBe("done");
		});
	});

	describe("rebase 기준점: the re-judgement and the ledger take the base branch's new commit as the task's base (real git)", () => {
		test("AC-13 rebase 기준점: the judge's row.baseSha excludes another task's file; base_sha is the new base branch SHA", async () => {
			const { row } = seed();
			const oldBase = row.baseSha as string;
			expect(oldBase).toBe(git(repo, "rev-parse", "main"));
			const mainB = moveMainAhead();
			const seen: { baseSha: string | null; diff: string; stale: string }[] = [];
			judge = async (task) => {
				const ops = createTaskHostOps();
				const read = async (baseSha: string): Promise<string> => {
					const diff = await ops.branchDiff({ worktree: task.worktree, branch: task.branch, baseSha });
					return diff.ok ? diff.value : `error: ${diff.error}`;
				};
				// The same rebased branch measured from the old base would carry main's b.txt as the task's own.
				seen.push({ baseSha: task.baseSha, diff: await read(task.baseSha as string), stale: await read(oldBase) });
				return passed();
			};
			const result = await daemon.autoLand(row);
			expect(result.state).toBe("landed");
			expect(seen).toHaveLength(1);
			expect(seen[0]?.baseSha).toBe(mainB);
			expect(seen[0]?.diff).toContain("+++ b/a.txt");
			expect(seen[0]?.diff).not.toContain("b/b.txt");
			expect(daemon.store.tasks.require(row.taskId).baseSha).toBe(mainB);
			expect(seen[0]?.stale).toContain("+++ b/b.txt");
		});

		test("rebase 기준점: a rebase put back at OLD (no hash pair, lost change) keeps the old base_sha", async () => {
			git(repo, "checkout", "-q", "-b", "side");
			const side = commitFile(repo, "s.txt", "side\n", "feat: side");
			git(repo, "checkout", "-q", "main");
			const unpaired = seed(`- commit: ${side.slice(0, 10)} side\n`);
			const oldBase = unpaired.row.baseSha as string;
			moveMainAhead();
			expect(await daemon.autoLand(unpaired.row)).toMatchObject({
				state: "handoff",
				reason: expect.stringContaining("해시 짝 없음"),
			});
			expect(daemon.store.tasks.require(unpaired.row.taskId).baseSha).toBe(oldBase);
		});

		test("rebase 기준점: a change lost in the rebase keeps the old base_sha", async () => {
			const { row } = seed();
			const oldBase = row.baseSha as string;
			commitFile(repo, "a.txt", "task a\n", "feat: same a on main");
			expect(await daemon.autoLand(row)).toMatchObject({
				state: "handoff",
				reason: expect.stringContaining("rebase 뒤 변경 유실"),
			});
			expect(daemon.store.tasks.require(row.taskId).baseSha).toBe(oldBase);
		});
	});
});

describe("task-land-remote-ff", () => {
	// The fast-forward landing of a [TASK] on a `dispatchHosts` host: real git in temp directories (the host's repository is a
	// second clone with the task's worktree) and an ssh that runs the remote command line in a local shell. Nothing reaches a
	// network. The local clone is the bot's own checkout of the same repository, as in the daemon.

	const tempDir = useTempDirs();
	const HOST = "h1";
	const SSH_TARGET = "fakehost";
	const BRANCH = "task/T-20261213-105";
	const TASK_ID = "T-20261213-105";

	/** The environment of every fake git: the fixture's identity, no inherited `GIT_*`. */
	const GIT_ENV = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		GIT_TERMINAL_PROMPT: "0",
		LC_ALL: "C.UTF-8",
	};

	const spawn = (argv: string[], cwd: string) => {
		const done = Bun.spawnSync(argv, { cwd, env: GIT_ENV });
		return { code: done.exitCode, stdout: done.stdout.toString(), stderr: done.stderr.toString(), timedOut: false };
	};

	interface World {
		local: string;
		bare: string;
		host: string;
		worktree: string;
		env: RemoteLandEnv;
		deps: TaskLandDeps;
		row: TaskRow;
		calls: string[];
		/** The commit the task branch ends at. */
		sha: string;
	}

	/** A local clone of a bare origin, the host's clone with the task's worktree, and the env the landing runs with. */
	function world(over: { dirty?: boolean; ahead?: boolean } = {}): World {
		const root = tempDir("jabbu-ff-land-");
		const bare = join(root, "origin.git");
		git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
		const local = join(root, "local");
		git(root, "init", "-q", "-b", "main", "local");
		writeFileSync(join(local, "README.md"), "hello\n");
		git(local, "add", "--", "README.md");
		git(local, "commit", "-q", "-m", "init");
		git(local, "remote", "add", "origin", bare);
		git(local, "push", "-q", "origin", "main");
		git(local, "fetch", "-q", "origin", "main");
		const host = join(root, "host");
		git(root, "clone", "-q", bare, "host");
		const worktree = join(root, "host-wt");
		git(host, "worktree", "add", "-q", "-b", BRANCH, worktree, "origin/main");
		writeFileSync(join(worktree, "a.txt"), "a\n");
		git(worktree, "add", "--", "a.txt");
		git(worktree, "commit", "-q", "-m", "task work");
		const sha = git(worktree, "rev-parse", "HEAD");
		// The local clone moved on after the task branched: the branch is no longer a fast-forward of its base.
		if (over.ahead === true) {
			writeFileSync(join(local, "other.txt"), "other\n");
			git(local, "add", "--", "other.txt");
			git(local, "commit", "-q", "-m", "elsewhere");
		}
		if (over.dirty === true) writeFileSync(join(worktree, "dirty.txt"), "uncommitted\n");
		const config = {
			dispatchHosts: { [HOST]: { ssh: SSH_TARGET, workDir: root } },
			recordsRepo: root,
		} as unknown as Pick<JabbuConfig, "dispatchHosts" | "recordsRepo">;
		const calls: string[] = [];
		const run: ProcessRunner = async (cmd) => {
			const line = cmd.slice(7).join(" ");
			calls.push(`ssh:${line}`);
			return spawn(["sh", "-c", line], root);
		};
		const env: RemoteLandEnv = {
			config,
			run,
			tools: {
				git: async (argv, opts) => {
					calls.push(`git:${argv.join(" ")}`);
					return spawn(["git", "-c", "protocol.file.allow=always", ...argv], opts.cwd);
				},
				gh: async () => ({ code: 1, stdout: "", stderr: "gh not used", timedOut: false }),
			},
			git: defaultGit,
			// The host's repository is a path on this machine: the fetch address is the path itself.
			address: (_ssh, repo) => repo,
		};
		return {
			local,
			bare,
			host,
			worktree,
			env,
			calls,
			sha,
			row: {
				taskId: TASK_ID,
				title: "원격 ff 반영",
				risk: "L2",
				originKey: "discord/ch/t",
				threadRef: "ch:ts",
				host: HOST,
				repo: host,
				worktree,
				branch: BRANCH,
				agent: "w1",
				status: "review",
				acceptance: [],
				createdAt: 0,
				updatedAt: 0,
				progressAt: null,
				remindedAt: null,
				notices: {},
				closedAt: null,
				workerModel: null,
				tier: null,
				tierReason: null,
				tierConfidence: null,
				gate: null,
				checks: null,
				baseSha: null,
				docsDir: join(root, "docs"),
				land: null,
				runtime: "ssh-omp",
			},
			deps: {
				mode: "auto",
				// The remote landing merges in the local clone itself: the lanes' lander must never run for it.
				land: async () => {
					throw new Error("로컬 lander가 불렸습니다");
				},
				judge: async () => passed(),
				holdReason: () => undefined,
				ledger: {
					transition: (taskId, to, actor, reason) => {
						calls.push(`done:${taskId}:${to}:${actor}:${reason ?? ""}`);
						return { taskId } as TaskRow;
					},
					setBaseSha: () => undefined,
				},
				afterDone: async () => [],
				stopChecks: async (taskId) => {
					calls.push(`stop-checks:${taskId}`);
				},
			},
		};
	}

	const modeOf = (w: World) => ({
		mode: "ff" as const,
		localRepo: w.local,
		remoteRepo: w.host,
		ssh: SSH_TARGET,
		config: { mode: "ff" as const },
	});

	/** Whether the fetched temporary ref is still in the local clone (`rev-parse` fails for a missing ref: no `git` helper here). */
	const tempRefOfWorld = (w: World): boolean =>
		spawn(["git", "-C", w.local, "rev-parse", "--verify", "-q", tempRefOf(TASK_ID)], w.local).code === 0;

	describe("landRemoteFfTask: 매핑된 원격 ff TASK의 반영(AC-2)", () => {
		test("ff 성공: 로컬 기준 브랜치가 브랜치 끝을 가리키고 push·원격 worktree 정리·원장 done 전이까지 한다", async () => {
			const w = world();
			const result = await landRemoteFfTask(w.env, w.row, modeOf(w), w.deps);
			expect(result).toMatchObject({ state: "landed", baseBranch: "main", sha: w.sha, pushed: "origin/main" });
			expect(git(w.local, "rev-parse", "main")).toBe(w.sha);
			expect(git(w.bare, "rev-parse", "main")).toBe(w.sha);
			expect(tempRefOfWorld(w)).toBe(false);
			expect(existsSync(w.worktree)).toBe(false);
			expect(git(w.host, "branch", "--list", BRANCH)).toBe("");
			expect(w.calls).toContain(`done:${TASK_ID}:done:core-land:코어 반영 main ${w.sha.slice(0, 12)}`);
		});

		test("ff 불가: 기준 브랜치가 앞서 있으면 baseBranch를 바꾸지 않고 handoff하며, 임시 ref만 지우고 원격 worktree는 남긴다", async () => {
			const w = world({ ahead: true });
			const before = git(w.local, "rev-parse", "main");
			const result = await landRemoteFfTask(w.env, w.row, modeOf(w), w.deps);
			expect(result).toMatchObject({ state: "handoff" });
			expect(result.state === "handoff" ? result.reason : "").toContain("ff 불가");
			expect(git(w.local, "rev-parse", "main")).toBe(before);
			expect(tempRefOfWorld(w)).toBe(false);
			expect(existsSync(w.worktree)).toBe(true);
			expect(git(w.host, "branch", "--list", BRANCH)).toContain(BRANCH);
		});

		test("dirty 원격 worktree: 커밋 안 된 변경이 있으면 아무것도 머지·삭제하지 않고 handoff한다", async () => {
			const w = world({ dirty: true });
			const before = git(w.local, "rev-parse", "main");
			const result = await landRemoteFfTask(w.env, w.row, modeOf(w), w.deps);
			expect(result.state === "handoff" ? result.reason : "").toContain("커밋 안 된 변경");
			expect(git(w.local, "rev-parse", "main")).toBe(before);
			expect(tempRefOfWorld(w)).toBe(false);
			expect(existsSync(w.worktree)).toBe(true);
			expect(existsSync(join(w.worktree, "dirty.txt"))).toBe(true);
		});
	});

	describe("landTask pause (AC-5 a)", () => {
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

	describe("landTaskFor: 원격 ff만 새 경로로 보내고 나머지는 코어 반영 그대로다", () => {
		test("pr 모드·모드 없음은 taskLand(seam)로, 원격 ff 모드는 원격 ff 반영으로 간다", async () => {
			const w = world();
			const seamCalls: string[] = [];
			const options = {
				taskLand: async (row: TaskRow): Promise<TaskLandResult> => {
					seamCalls.push(row.taskId);
					return { state: "handoff", reason: "seam" };
				},
				config: w.env.config,
				hostRun: w.env.run,
				prLand: { tools: w.env.tools, seams: { address: w.env.address } },
			};
			const local = await landTaskFor(w.row, undefined, options, w.deps);
			const pr = await landTaskFor(w.row, { mode: "pr", config: { mode: "pr" } }, options, w.deps);
			expect([local.state, pr.state]).toEqual(["handoff", "handoff"]);
			expect(seamCalls).toEqual([TASK_ID, TASK_ID]);
			const ff = await landTaskFor(w.row, modeOf(w), options, w.deps);
			expect(ff).toMatchObject({ state: "landed", sha: w.sha });
			expect(seamCalls).toEqual([TASK_ID, TASK_ID]);
		});
	});
});

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test("a reason cut inside a surrogate pair drops only the high half", () => {
	const out = clip(`${"a".repeat(299)}😀 tail`);
	expect(LONE.test(out)).toBe(false);
	expect(out).toBe("a".repeat(299));
});

test("other cuts keep the raw 300-unit length, and short reasons are untouched", () => {
	expect(clip(`${"a".repeat(300)}b`)).toBe("a".repeat(300));
	expect(clip("  git  fetch\n실패 😀 ")).toBe("git fetch 실패 😀");
	const joined = `${"a".repeat(298)}\u{1F468}\u200D\u{1F469}`;
	expect(clip(joined)).toBe(joined.slice(0, 300));
});
