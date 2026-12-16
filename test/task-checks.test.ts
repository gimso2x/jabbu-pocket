import { Database } from "bun:sqlite";
import { describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as fc from "fast-check";
import { DiscordChannel } from "../src/discord/channel";
import { mrkdwnToDiscord } from "../src/discord/format";
import { DEFAULT_STDOUT_CAP } from "../src/dispatch/omp";
import type { TaskCheckRequest } from "../src/lane-meta-deps";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { runCheckJob } from "../src/tasks/check-job";
import type { TaskCheckRunner } from "../src/tasks/check-runner";
import { type CheckInput, type CommitCheck, checkTask, digest } from "../src/tasks/checker";
import { acceptanceItems, docsDirOf, parseSpec, renderProgress, renderSpec } from "../src/tasks/docs";
import {
	evaluateTask,
	ledgerTaskChecks,
	memoryTaskChecks,
	runTaskChecks,
	runWorktreeChecks,
	type TaskCheckCache,
} from "../src/tasks/evaluate";
import { createTaskHostOps, type TaskHostOps } from "../src/tasks/host";
import { TaskLedger, type TaskRow } from "../src/tasks/ledger";
import { buildReachedCard } from "../src/tasks/notify";
import { remoteReadArgv } from "../src/tasks/remote-file-io";
import { CHECK_JOB_TIMEOUT_MS, CHECK_TIMEOUT_MS, JOB_TIMEOUT_DETAIL, type SignalCheck } from "../src/tasks/signals";
import { blockedChecksPassHead, TaskSweeper } from "../src/tasks/sweeper";
import { OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { git } from "./helpers/git-fixtures";
import { assertAsyncProp } from "./helpers/prop";
import { unquoteRemote } from "./helpers/ssh-words";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

const T0 = Date.parse("2026-11-04T01:00:00Z");
/** The sweeper's in-memory check results; a fresh one per evaluation unless a test shares it. */
const cache = (): TaskCheckCache => memoryTaskChecks();
const BUN_TEST = '[check: command ["bun","test"] stdout~" 0 fail"]';
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
/** The branch's starting point (`task_ledger.base_sha`) of a fake-host task. */
const BASE_SHA = "c".repeat(40);

interface Task {
	ledger: TaskLedger;
	row: TaskRow;
	files: Record<string, string>;
}

/** An outcome.md of `taskId`: the heading and summary, then `sections` (an `## AC-n` heading and its evidence lines). */
const outcomeDoc = (taskId: string, sections: string[]): string =>
	[`# ${taskId} Outcome 증거`, "## 요약", "바뀌었습니다.", ...sections, ""].join("\n");

/** A registered task whose three documents are complete: every AC checked with `test:` evidence. */
function task(
	acceptance: string[],
	repo = "/r/repo",
	db = new Database(":memory:", { strict: true }),
	where: { host?: string; recordsRoot?: string } = {},
): Task {
	const ledger = new TaskLedger(db, {
		timezone: "Asia/Seoul",
		clock: { now: () => T0 },
	});
	const registered = ledger.register({
		title: "check",
		risk: "L2",
		originKey: "discord/ch/111111111111111111/t/222222222222222222",
		threadRef: "111111111111111111:222222222222222222",
		host: where.host ?? null,
		repo,
		acceptance: acceptanceItems(acceptance),
		...(where.recordsRoot === undefined ? {} : { recordsRoot: where.recordsRoot }),
	});
	ledger.setBaseSha(registered.taskId, BASE_SHA);
	const row = ledger.require(registered.taskId);
	const meta = {
		taskId: row.taskId,
		hostLabel: "local",
		repo: row.repo,
		worktree: row.worktree,
		branch: row.branch,
		agent: row.agent,
		threadLink: "x",
		registeredAt: T0,
		timezone: "Asia/Seoul",
	};
	const spec = renderSpec(
		meta,
		{ title: "t", risk: "L2", goal: "g", scope: [], exclusions: [], acceptance: [], repo: row.repo },
		row.acceptance,
	).replaceAll("- [ ] AC-", "- [x] AC-");
	const outcome = outcomeDoc(
		row.taskId,
		row.acceptance.flatMap((item) => [`## ${item.id}`, "- test: bun test → 5 pass 0 fail"]),
	);
	const dir = docsDirOf(row);
	return {
		ledger,
		row,
		files: {
			[`${dir}/spec.md`]: spec,
			[`${dir}/PROGRESS.md`]: renderProgress(row.taskId, T0, "Asia/Seoul"),
			[`${dir}/outcome.md`]: outcome,
		},
	};
}

interface FakeHost {
	ops: TaskHostOps;
	runs: { argv: string[]; worktree: string; timeoutMs: number }[];
	heads: { count: number };
	diffs: { count: number };
}

function fakeHost(
	files: Record<string, string>,
	over: {
		run?: (argv: string[]) => { code: number | null; output: string; timedOut?: boolean };
		head?: () => { sha: string; clean: boolean };
		/** The task branch's diff since its base sha (default: empty); a string error is a failed read. */
		diff?: { ok: true; value: string } | { ok: false; error: string };
	} = {},
): FakeHost {
	const runs: FakeHost["runs"] = [];
	const heads = { count: 0 };
	const diffs = { count: 0 };
	const unused = () => {
		throw new Error("not used");
	};
	const ops: TaskHostOps = {
		pathExists: unused,
		createWorktree: unused,
		removeWorktree: unused,
		writeFile: unused,
		commitDocs: unused,
		commitOnTaskBranch: unused,
		readPlan: async (path, worktree) => ({ ok: true, value: files[`${worktree}/${path}`] }),
		removeRecords: unused,
		readFile: async (path) => ({ ok: true, value: files[path] }),
		readBytes: async (path) => ({ ok: true, value: files[path] === undefined ? undefined : Buffer.from(files[path]) }),
		runCheck: async ({ worktree, argv, timeoutMs }) => {
			runs.push({ worktree, argv, timeoutMs });
			const result = over.run?.(argv) ?? { code: 0, output: "5 pass\n 0 fail\n" };
			return { timedOut: false, ...result };
		},
		headOf: async () => {
			heads.count += 1;
			return over.head?.() ?? { sha: HEAD_A, clean: true };
		},
		branchDiff: async () => {
			diffs.count += 1;
			return over.diff ?? { ok: true, value: "" };
		},
	};
	return { ops, runs, heads, diffs };
}

// Stub words are assembled from pieces so this file's own added lines do not trip the stub check.
const STUB_BODY = `export function rotate(): never { throw new Error("${["not", "implemented"].join(" ")}"); }`;
/** A branch diff adding a TODO marker and a stub body to src/rotate.ts. */
const STUB_DIFF = [
	"diff --git a/src/rotate.ts b/src/rotate.ts",
	"--- a/src/rotate.ts",
	"+++ b/src/rotate.ts",
	"@@ -1,0 +1,2 @@",
	"+const size = 10; // TODO pick the real limit",
	`+${STUB_BODY}`,
].join("\n");
/** A branch diff adding one plain function: nothing for the integrity read to refuse or warn about. */
const CLEAN_DIFF = [
	"--- /dev/null",
	"+++ b/src/rotate.ts",
	"@@ -0,0 +1 @@",
	"+export const rotate = (size: number): number => size;",
].join("\n");
/** A branch diff removing the `rotate` export: an undeclared feature removal unless the docs name it. */
const ROTATE_REMOVAL = [
	"--- a/src/rotate.ts",
	"+++ b/src/rotate.ts",
	"@@ -3 +2,0 @@",
	"-export function rotate() {",
].join("\n");

/** A `diff` answer of `fakeHost`: the task branch's diff reads as `value`. */
const diffHost = (files: Record<string, string>, value: string): FakeHost =>
	fakeHost(files, { diff: { ok: true, value } });

/** A `head` answer whose first read is HEAD_A and every later one HEAD_B: a commit lands after the first read. */
function movingHead(): () => { sha: string; clean: boolean } {
	let reads = 0;
	return () => {
		reads += 1;
		return { sha: reads === 1 ? HEAD_A : HEAD_B, clean: true };
	};
}

/** The three documents of `t` as `checkTask` reads them, every commit answering ok. */
function docsInput({ row, files }: Pick<Task, "row" | "files">): CheckInput {
	const dir = docsDirOf(row);
	return {
		snapshot: row.acceptance,
		spec: files[`${dir}/spec.md`],
		progress: files[`${dir}/PROGRESS.md`],
		outcome: files[`${dir}/outcome.md`],
		commitCheck: async () => "ok",
	};
}

/** `t`'s documents with PROGRESS.md saying the worker is blocked on a missing npm. */
function blockedFiles({ row, files }: Task): Record<string, string> {
	const dir = docsDirOf(row);
	const progress = files[`${dir}/PROGRESS.md`] ?? "";
	return {
		...files,
		[`${dir}/PROGRESS.md`]: progress
			.replace("status: working", "status: blocked")
			.replace("blocked_reason:", "blocked_reason: npm: command not found"),
	};
}

/** A commitCheck answering `verdictOf(hash)` that records the order it was asked in and the most calls at once. */
function pooledCommitCheck(verdictOf: (hash: string) => CommitCheck) {
	const seen: string[] = [];
	const flight = { now: 0, max: 0 };
	const commitCheck = async (hash: string): Promise<CommitCheck> => {
		flight.now += 1;
		flight.max = Math.max(flight.max, flight.now);
		seen.push(hash);
		await Promise.resolve();
		flight.now -= 1;
		return verdictOf(hash);
	};
	return { commitCheck, seen, flight };
}

/** A sweeper over the real `evaluateTask` and `host`; the agent is idle, Discord is a fake, reminders land in `reminders`. */
function sweeperFor(
	t: Task,
	host: Pick<FakeHost, "ops">,
	reminders: string[] = [],
): { sweeper: TaskSweeper; transport: FakeDiscordTransport } {
	const transport = new FakeDiscordTransport();
	const sweeper = new TaskSweeper({
		ledger: t.ledger,
		evaluate: (row, checks) => evaluateTask(row, host.ops, checks),
		remind: async (_row, text) => {
			reminders.push(text);
			return { ok: true };
		},
		agentStatus: async () => ({ ok: true, status: "idle" }),
		readAgent: async () => ({ ok: true, output: "" }),
		channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
		ownerUserId: OWNER,
		now: () => T0,
		log: { info() {}, warn() {} },
	});
	return { sweeper, transport };
}

const posted = (transport: FakeDiscordTransport): string[] =>
	transport.calls.flatMap((call) =>
		call.method === "createMessage" && call.content !== undefined ? [call.content] : [],
	);
/** The Outcome card the sweeper posted, or "" when it posted none. */
const reachedCard = (transport: FakeDiscordTransport): string =>
	posted(transport).find((text) => text.includes("Outcome 도달")) ?? "";

describe("[check: …] signals in the judgement", () => {
	test("AC-3: a check that exits 1 or whose stdout misses the regex keeps the task short of the outcome", async () => {
		const { row, files } = task([`bun test가 통과한다 ${BUN_TEST}`, "README가 있다"]);

		const exit1 = fakeHost(files, { run: () => ({ code: 1, output: "3 pass\n 2 fail\n" }) });
		const failed = await evaluateTask(row, exit1.ops, cache());
		expect(failed.ok && failed.judgement.reached).toBe(false);
		const failedProblems = failed.ok ? failed.judgement.problems : [];
		expect(failedProblems).toHaveLength(1);
		expect(failedProblems[0]).toStartWith("check AC-1 실패: ");
		expect(exit1.runs).toEqual([{ worktree: row.worktree, argv: ["bun", "test"], timeoutMs: 900_000 }]);

		const mismatch = fakeHost(files, { run: () => ({ code: 0, output: "3 pass\n 2 fail\n" }) });
		const unmatched = await evaluateTask(row, mismatch.ops, cache());
		expect(unmatched.ok && unmatched.judgement.reached).toBe(false);
		expect(unmatched.ok ? unmatched.judgement.problems : []).toEqual([expect.stringMatching(/^check AC-1 실패: /)]);

		const passing = fakeHost(files);
		const passed = await evaluateTask(row, passing.ops, cache());
		expect(passed.ok && passed.judgement).toMatchObject({
			reached: true,
			problems: [],
			checks: [{ id: "AC-1", signal: 'command ["bun","test"] stdout~" 0 fail"', ok: true }],
		});
	});

	test("a failed check's detail is capped at 120 units without leaving half an emoji at the cut", async () => {
		const t = task(['파일이 있다 [check: command ["true"]]']);
		const judge = (detail: string) =>
			checkTask({
				...docsInput(t),
				runChecks: async () => ({
					head: HEAD_A,
					results: [{ id: "AC-1", signal: 'command ["true"]', ok: false, detail }],
				}),
			});
		const prefix = "check AC-1 실패: ";
		// The pair's HIGH half sits exactly at the cut index: only that orphan goes.
		const split = (await judge(`${"A".repeat(119)}😀tail`)).problems;
		expect(split).toEqual([`${prefix}${"A".repeat(119)}`]);
		// The whole pair fits under the cap: kept.
		const fits = (await judge(`${"A".repeat(118)}😀tail`)).problems;
		expect(fits).toEqual([`${prefix}${"A".repeat(118)}😀`]);
		// A detail under the cap is untouched.
		expect((await judge("exit 1: boom")).problems).toEqual([`${prefix}exit 1: boom`]);
	});

	test("r61 F5: commitCheck runs in a pool of 4 and reports the same problems as one by one", async () => {
		const t = task(["하나", "둘"]);
		const hashes = ["a", "b", "d", "e", "f", "1"].map((c) => c.repeat(40));
		const verdicts: Record<string, CommitCheck> = {
			[hashes[0] as string]: "missing",
			[hashes[1] as string]: "not_on_branch",
			[hashes[2] as string]: "no_base",
		};
		const outcome = outcomeDoc(t.row.taskId, [
			"## AC-1",
			...hashes.slice(0, 4).map((hash) => `- commit: ${hash}`),
			"## AC-2",
			...hashes.slice(4).map((hash) => `- commit: ${hash}`),
		]);
		const pool = pooledCommitCheck((hash) => verdicts[hash] ?? "ok");
		const judgement = await checkTask({ ...docsInput(t), outcome, commitCheck: pool.commitCheck });
		expect(pool.flight.max).toBe(4);
		expect(pool.seen).toEqual(hashes);
		expect(judgement.problems).toEqual([
			`commit ${hashes[0]}가 워크트리 저장소에 없습니다`,
			`commit ${hashes[1]}는 task 브랜치(기준점 base_sha 이후)의 새 커밋이 아닙니다`,
			`task 기준점(base_sha)이 없어 commit ${hashes[2]}를 확인할 수 없습니다`,
		]);
		expect(judgement.reached).toBe(false);
	});

	test("property (r61 F5): the pooled commitCheck matches the sequential oracle, one check per hash, at most 4 at once", async () => {
		await assertAsyncProp(
			fc.asyncProperty(
				fc.array(fc.constantFrom("ok", "missing", "not_on_branch", "no_base"), { minLength: 0, maxLength: 8 }),
				async (verdicts) => {
					const t = task(["하나", "둘"]);
					const hashes = verdicts.map((_, i) => ["a", "b", "d", "e", "f", "1", "2", "3"][i]?.repeat(40) as string);
					const outcome = outcomeDoc(t.row.taskId, [
						"## AC-1",
						...hashes.map((hash) => `- commit: ${hash}`),
						"- test: bun test → 5 pass 0 fail",
						"## AC-2",
						"- test: bun test → 5 pass 0 fail",
					]);
					const pool = pooledCommitCheck((hash) => verdicts[hashes.indexOf(hash)] ?? "ok");
					const judgement = await checkTask({ ...docsInput(t), outcome, commitCheck: pool.commitCheck });
					const oracle: string[] = [];
					for (const [i, verdict] of verdicts.entries()) {
						const hash = hashes[i] as string;
						if (verdict === "missing") oracle.push(`commit ${hash}가 워크트리 저장소에 없습니다`);
						else if (verdict === "not_on_branch")
							oracle.push(`commit ${hash}는 task 브랜치(기준점 base_sha 이후)의 새 커밋이 아닙니다`);
						else if (verdict === "no_base")
							oracle.push(`task 기준점(base_sha)이 없어 commit ${hash}를 확인할 수 없습니다`);
					}
					expect(judgement.problems).toEqual(oracle);
					expect(pool.seen).toEqual(hashes);
					expect(pool.flight.max).toBeLessThanOrEqual(4);
				},
			),
			25,
		);
	});

	test("AC-2: a task without checks is judged exactly as before, and the runner is never asked", async () => {
		const t = task(["하나", "둘"]);
		const spec = docsInput(t).spec as string;
		let asked = 0;
		const judge = (specText: string, withRunner: boolean) =>
			checkTask({
				...docsInput(t),
				spec: specText,
				...(withRunner
					? {
							runChecks: async () => {
								asked += 1;
								return { deferred: "never" };
							},
						}
					: {}),
			});

		const complete = await judge(spec, true);
		expect(complete).toMatchObject({ reached: true, problems: [], checks: [] });
		expect(complete).toEqual(await judge(spec, false));
		// The reached-notice key is the pre-check fingerprint, so a deploy does not re-post an old Outcome.
		// `updatedAt` is left out on purpose: a clock-only PROGRESS rewrite is not a new reach.
		expect(complete.reachKey).toBe(
			digest({
				spec: parseSpec(spec).acceptance,
				evidence: complete.evidence,
			}),
		);

		const unchecked = spec.replace("- [x] AC-2", "- [ ] AC-2");
		const short = await judge(unchecked, true);
		expect(short).toMatchObject({ reached: false, problems: ["AC-2: spec.md 체크박스가 [x]가 아닙니다"] });
		expect(short).toEqual(await judge(unchecked, false));
		expect(asked).toBe(0);
	});

	test("AC-4: another unmet condition skips the checks; two sweeps at one HEAD run the command once", async () => {
		const t = task([`bun test가 통과한다 ${BUN_TEST}`]);
		const dir = docsDirOf(t.row);
		const unchecked = { ...t.files, [`${dir}/spec.md`]: t.files[`${dir}/spec.md`]?.replace("- [x]", "- [ ]") ?? "" };
		const early = fakeHost(unchecked);
		const judged = await evaluateTask(t.row, early.ops, cache());
		expect(judged.ok ? judged.judgement.problems : []).toEqual(["AC-1: spec.md 체크박스가 [x]가 아닙니다"]);
		expect([early.runs.length, early.heads.count]).toEqual([0, 0]);

		let head = HEAD_A;
		const host = fakeHost(t.files, {
			run: () => ({ code: 1, output: "1 fail" }),
			head: () => ({ sha: head, clean: true }),
		});
		const { sweeper } = sweeperFor(t, host);
		const first = await sweeper.check(t.row);
		const second = await sweeper.check(t.ledger.require(t.row.taskId));
		expect(host.runs).toHaveLength(1);
		// Two sweeps' HEAD reads, plus one after the only command run (a check must leave the worktree as it found it),
		// plus one after the cached-only second sweep (r53 F3: a commit during the judgement defers instead of
		// reaching on a stale HEAD).
		expect(host.heads.count).toBe(4);
		expect([first.status, second.status]).toEqual(["working", "working"]);
		expect(second.judgement?.problems).toEqual([expect.stringMatching(/^check AC-1 실패: exit 1: 1 fail$/)]);

		head = HEAD_B;
		await sweeper.check(t.ledger.require(t.row.taskId));
		expect(host.runs).toHaveLength(2);
	});

	/** A `bun test` task whose passing result at HEAD_A is cached, on a host whose HEAD moves on after the first read. */
	function cachedThenMoved(): { t: Task; checks: TaskCheckCache; host: FakeHost } {
		const t = task([`bun test가 통과한다 ${BUN_TEST}`]);
		const checks = cache();
		checks.write(t.row.taskId, {
			head: HEAD_A,
			results: [{ signal: 'command ["bun","test"] stdout~" 0 fail"', ok: true, detail: "exit 0" }],
		});
		return { t, checks, host: fakeHost(t.files, { head: movingHead() }) };
	}

	test("r53 F2: a commit between the queued HEAD read and the run does not rerun cached checks in place", async () => {
		const { t, checks, host } = cachedThenMoved();
		const runner = {
			request: () => {
				throw new Error("must not ask the runner when fully cached");
			},
		} as unknown as TaskCheckRunner;
		const judged = await evaluateTask(t.row, host.ops, checks, runner);
		// The queued read saw HEAD_A and the run is served from that verified HEAD: no second read, no
		// in-place rerun — the move is caught by the after-read instead and the judgement defers.
		expect(host.runs).toHaveLength(0);
		expect(judged.ok && judged.judgement.reached).toBe(false);
		expect(judged.ok && judged.judgement.problems).toEqual([
			"판정 도중 worktree가 바뀌었습니다 — 다음 스윕에서 다시 봅니다",
		]);
	});

	test("r53 F3: a fully cached judgement defers instead of reaching when HEAD moves during it", async () => {
		const { t, checks, host } = cachedThenMoved();
		const judged = await evaluateTask(t.row, host.ops, checks);
		expect(host.runs).toHaveLength(0);
		expect(host.heads.count).toBe(2);
		expect(judged.ok && judged.judgement.reached).toBe(false);
		expect(judged.ok && judged.judgement.problems).toEqual([
			"판정 도중 worktree가 바뀌었습니다 — 다음 스윕에서 다시 봅니다",
		]);
	});

	test("blocked with nothing else unmet: checks still run; all passing marks the HEAD, the worker hears it once", async () => {
		const t = task([`bun test가 통과한다 ${BUN_TEST}`]);
		const dir = docsDirOf(t.row);
		const blocked = blockedFiles(t);

		const failing = fakeHost(blocked, { run: () => ({ code: 127, output: "npm: command not found" }) });
		const stillBad = await evaluateTask(t.row, failing.ops, cache());
		expect(failing.runs).toHaveLength(1);
		expect(stillBad.ok && stillBad.judgement).toMatchObject({ reached: false, blocked: true, checks: [] });
		expect(stillBad.ok && stillBad.judgement.blockedChecksPassHead).toBeUndefined();

		const unchecked = { ...blocked, [`${dir}/spec.md`]: blocked[`${dir}/spec.md`]?.replace("- [x]", "- [ ]") ?? "" };
		const incomplete = fakeHost(unchecked);
		await evaluateTask(t.row, incomplete.ops, cache());
		expect(incomplete.runs).toHaveLength(0);

		const host = fakeHost(blocked);
		const reminders: string[] = [];
		const { sweeper } = sweeperFor(t, host, reminders);
		// Sweep 1 sends the one retry prompt and holds; sweep 2 reports the block and tells the worker the checks pass.
		for (let i = 0; i < 3; i += 1) await sweeper.check(t.ledger.require(t.row.taskId));
		const judged = await evaluateTask(t.row, host.ops, cache());
		expect(judged.ok && judged.judgement).toMatchObject({
			reached: false,
			blocked: true,
			blockedChecksPassHead: HEAD_A,
		});
		expect(t.ledger.require(t.row.taskId).status).toBe("blocked");
		expect(reminders.filter((text) => text === blockedChecksPassHead(true))).toHaveLength(1);
	});

	test("r42 F3: a blocked-only task with a stub diff gets no blockedChecksPassHead; a clean diff still sets it", async () => {
		const t = task([`bun test가 통과한다 ${BUN_TEST}`]);
		const blocked = blockedFiles(t);
		const held = await evaluateTask(t.row, diffHost(blocked, STUB_DIFF).ops, cache());
		expect(held.ok && held.judgement.blockedChecksPassHead).toBeUndefined();
		expect(held.ok && held.judgement.problems).toContainEqual(expect.stringMatching(/^무결성 stub_implementation: /));
		const freed = await evaluateTask(t.row, diffHost(blocked, CLEAN_DIFF).ops, cache());
		expect(freed.ok && freed.judgement).toMatchObject({ blocked: true, blockedChecksPassHead: HEAD_A });
	});

	test("a timed-out check is inconclusive and never reused: the next call runs it again, other results stay", async () => {
		let timedOut = true;
		const host = fakeHost(
			{},
			{
				run: (argv) =>
					argv[0] === "slow"
						? { code: timedOut ? null : 0, output: "", timedOut }
						: argv[0] === "false"
							? { code: 1, output: "boom" }
							: { code: 0, output: "" },
			},
		);
		const known = new Map<string, SignalCheck>();
		const requests = [
			{ id: "AC-1", signal: 'command ["true"]' },
			{ id: "AC-2", signal: 'command ["false"]' },
			{ id: "AC-3", signal: 'command ["slow"]' },
		];
		const first = await runWorktreeChecks(host.ops, "/r/wt", () => known, requests);
		expect(first).toEqual({
			head: HEAD_A,
			results: [
				{ id: "AC-1", signal: 'command ["true"]', ok: true, detail: "exit 0" },
				{ id: "AC-2", signal: 'command ["false"]', ok: false, detail: "exit 1: boom" },
				{
					id: "AC-3",
					signal: 'command ["slow"]',
					ok: false,
					detail: "900초 안에 끝나지 않았습니다(확인 불가)",
					inconclusive: true,
				},
			],
		});
		expect([...known.keys()]).toEqual(['command ["true"]', 'command ["false"]']);
		expect(host.runs.map((run) => run.argv[0])).toEqual(["true", "false", "slow"]);

		timedOut = false;
		const second = await runWorktreeChecks(host.ops, "/r/wt", () => known, requests);
		expect(host.runs.map((run) => run.argv[0])).toEqual(["true", "false", "slow", "slow"]);
		expect("results" in second && second.results.map((r) => [r.ok, r.inconclusive])).toEqual([
			[true, undefined],
			[false, undefined],
			[true, undefined],
		]);
		// Now conclusive, it is reused like any other result.
		await runWorktreeChecks(host.ops, "/r/wt", () => known, requests);
		expect(host.runs).toHaveLength(4);
	});

	test("a missing tool (exit 127) fails but is never reused: installing it at the same HEAD passes", async () => {
		let installed = false;
		const host = fakeHost(
			{},
			{ run: () => (installed ? { code: 0, output: "" } : { code: 127, output: "biome: command not found" }) },
		);
		const known = new Map<string, SignalCheck>();
		const requests = [{ id: "AC-1", signal: 'command ["bun","run","check"]' }];
		const first = await runWorktreeChecks(host.ops, "/r/wt", () => known, requests);
		expect(first).toEqual({
			head: HEAD_A,
			results: [
				{
					id: "AC-1",
					signal: 'command ["bun","run","check"]',
					ok: false,
					detail: "exit 127: biome: command not found",
					toolMissing: true,
				},
			],
		});
		expect(known.size).toBe(0);

		installed = true;
		const second = await runWorktreeChecks(host.ops, "/r/wt", () => known, requests);
		expect(host.runs).toHaveLength(2);
		expect("results" in second && second.results.map((r) => r.ok)).toEqual([true]);
		expect([...known.keys()]).toEqual(['command ["bun","run","check"]']);
	});

	test("r31 F3: a deferred run carries the HEAD it ran at", async () => {
		// Uncommitted changes at the start: the deferred run names the dirty HEAD.
		const dirty = fakeHost({}, { head: () => ({ sha: HEAD_A, clean: false }) });
		const uncommitted = await runWorktreeChecks(dirty.ops, "/r/wt", () => new Map(), [
			{ id: "AC-1", signal: 'command ["true"]' },
		]);
		expect(uncommitted).toEqual({ deferred: "미커밋 변경이 있어 check를 미룹니다", head: HEAD_A });
		expect(dirty.runs).toHaveLength(0);

		// The worktree changed while the checks ran: the deferred run names the HEAD they started at.
		const moved = fakeHost({}, { head: movingHead() });
		const changed = await runWorktreeChecks(moved.ops, "/r/wt", () => new Map(), [
			{ id: "AC-1", signal: 'command ["true"]' },
		]);
		expect(changed).toMatchObject({ head: HEAD_A });
		expect("deferred" in changed && changed.deferred).toMatch(/worktree를 변경했습니다/);
	});

	test("r31 F2: a job past its budget reports the remaining signals inconclusive without running them", async () => {
		setSystemTime(new Date(T0));
		try {
			const host = fakeHost(
				{},
				{
					run: (argv) => {
						if (argv[0] === "slow") {
							// The first signal burns the whole job budget.
							setSystemTime(new Date(Date.now() + CHECK_JOB_TIMEOUT_MS + 1));
							return { code: null, output: "", timedOut: true };
						}
						if (argv[0] === "never") throw new Error("must not run");
						return { code: 0, output: "" };
					},
				},
			);
			const known = new Map<string, SignalCheck>();
			const requests = [
				{ id: "AC-1", signal: 'command ["fast"]' },
				{ id: "AC-2", signal: 'command ["slow"]' },
				{ id: "AC-3", signal: 'command ["never"]' },
			];
			const run = await runWorktreeChecks(host.ops, "/r/wt", () => known, requests);
			expect(run).toEqual({
				head: HEAD_A,
				results: [
					{ id: "AC-1", signal: 'command ["fast"]', ok: true, detail: "exit 0" },
					{
						id: "AC-2",
						signal: 'command ["slow"]',
						ok: false,
						detail: "900초 안에 끝나지 않았습니다(확인 불가)",
						inconclusive: true,
					},
					{
						id: "AC-3",
						signal: 'command ["never"]',
						ok: false,
						detail: JOB_TIMEOUT_DETAIL,
						inconclusive: true,
					},
				],
			});
			expect(host.runs.map((run) => run.argv[0])).toEqual(["fast", "slow"]);
			expect([...known.keys()]).toEqual(['command ["fast"]']);
		} finally {
			setSystemTime();
		}
	});

	test("r31 F2: the job budget is comfortably above one signal's timeout", () => {
		expect(CHECK_JOB_TIMEOUT_MS).toBeGreaterThanOrEqual(2 * CHECK_TIMEOUT_MS);
	});

	test("r36 F1: a runCheckJob that throws while its checks run carries the HEAD it started at on the error", async () => {
		const t = task([`bun test가 통과한다 ${BUN_TEST}`]);
		const host = fakeHost(t.files, {
			run: () => {
				throw new Error("host down");
			},
		});
		const caught = await runCheckJob(t.row, host.ops, cache(), new AbortController().signal).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(caught instanceof Error && caught.message).toBe("host down");
		expect((caught as { head?: unknown }).head).toBe(HEAD_A);
	});

	test("r36 F1: a runCheckJob whose final HEAD read throws carries the run's HEAD on the error", async () => {
		const t = task([`bun test가 통과한다 ${BUN_TEST}`]);
		let reads = 0;
		const host = fakeHost(t.files, {
			head: () => {
				reads += 1;
				if (reads === 4) throw new Error("head gone");
				return { sha: reads === 1 ? HEAD_A : HEAD_B, clean: true };
			},
		});
		const caught = await runCheckJob(t.row, host.ops, cache(), new AbortController().signal).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(caught instanceof Error && caught.message).toBe("head gone");
		expect((caught as { head?: unknown }).head).toBe(HEAD_B);
	});

	test("AC-5: uncommitted changes in the worktree defer the checks and hold the outcome", async () => {
		const t = task([`bun test가 통과한다 ${BUN_TEST}`]);
		const host = fakeHost(t.files, { head: () => ({ sha: HEAD_A, clean: false }) });
		const { sweeper, transport } = sweeperFor(t, host);
		const result = await sweeper.check(t.row);
		expect(host.runs).toHaveLength(0);
		expect(result.status).toBe("working");
		expect(result.judgement).toMatchObject({
			reached: false,
			checks: [],
			problems: ["미커밋 변경이 있어 check를 미룹니다"],
		});
		expect(posted(transport).some((text) => text.includes("Outcome 도달"))).toBe(false);
	});

	test("AC-7: file checks compare sha256 and a JSON field against the worktree file", async () => {
		const body = '{"version":"1.2.0","nested":{"list":[1,{"ok":true}]}}';
		const sha = createHash("sha256").update(body).digest("hex");
		const judge = async (signal: string, content: string | undefined) => {
			const t = task([`패키지 버전 [check: ${signal}]`]);
			const files = { ...t.files, ...(content === undefined ? {} : { [`${t.row.worktree}/pkg/a.json`]: content }) };
			const result = await evaluateTask(t.row, fakeHost(files).ops, cache());
			if (!result.ok) throw new Error(result.error);
			return result.judgement;
		};
		const pass = await judge(`file pkg/a.json sha256=${sha} json:.nested.list.1.ok=true`, body);
		expect(pass).toMatchObject({ reached: true, checks: [{ id: "AC-1", ok: true }] });
		expect((await judge('file pkg/a.json json:.version="1.2.0"', body)).reached).toBe(true);

		const wrongSha = await judge(`file pkg/a.json sha256=${"0".repeat(64)}`, body);
		expect(wrongSha.reached).toBe(false);
		expect(wrongSha.problems).toEqual([expect.stringMatching(/^check AC-1 실패: sha256 /)]);
		const wrongField = await judge('file pkg/a.json json:.version="2.0.0"', body);
		expect(wrongField.problems).toEqual(['check AC-1 실패: .version가 "1.2.0"입니다(기대 "2.0.0")']);
		const noField = await judge("file pkg/a.json json:.missing=1", body);
		expect(noField.problems).toEqual(["check AC-1 실패: .missing 필드가 없습니다"]);
		const notJson = await judge("file pkg/a.json json:.version=1", "not json");
		expect(notJson.problems).toEqual(["check AC-1 실패: JSON이 아닙니다: pkg/a.json"]);
		const missing = await judge("file pkg/a.json", undefined);
		expect(missing.problems).toEqual(["check AC-1 실패: 파일이 없습니다: pkg/a.json"]);
	});

	test("AC-8: the Outcome card says check n/n passed and carries none of the command output", async () => {
		const t = task([`bun test가 통과한다 ${BUN_TEST}`, 'README [check: file README.md; command ["true"]]']);
		const files = { ...t.files, [`${t.row.worktree}/README.md`]: "# readme\n" };
		const host = fakeHost(files, { run: () => ({ code: 0, output: "OUTPUT-MARKER 12 pass\n 0 fail\n" }) });
		const { sweeper, transport } = sweeperFor(t, host);
		const result = await sweeper.check(t.row);
		expect(result.status).toBe("review");
		const card = reachedCard(transport);
		expect(card).toContain("check 3/3 통과");
		expect(card).not.toContain("OUTPUT-MARKER");
		expect(card).not.toContain("0 fail");
		expect(card).not.toContain("exit 0");
	});
});

describe("host runCheck / headOf", () => {
	function recorder(answer: Partial<RunProcessResult> = {}) {
		const calls: { cmd: string[]; cwd: string | undefined; timeoutMs: number | undefined }[] = [];
		const run: ProcessRunner = async (cmd, opts) => {
			calls.push({ cmd, cwd: opts.cwd, timeoutMs: opts.timeoutMs });
			return { code: 0, stdout: "", timedOut: false, ...answer };
		};
		return { calls, run };
	}

	test("AC-6: local argv runs as the process itself in the worktree, 120 s; output is stdout then stderr", async () => {
		const { calls, run } = recorder({ code: 1, stdout: "out\n", stderr: "err\n" });
		const ops = createTaskHostOps({ run });
		const result = await ops.runCheck({ worktree: "/r/wt", argv: ["bun", "test", "$HOME; id"], timeoutMs: 120_000 });
		expect(calls).toEqual([{ cmd: ["bun", "test", "$HOME; id"], cwd: "/r/wt", timeoutMs: 120_000 }]);
		expect(result).toEqual({ code: 1, output: "out\n\nerr\n", timedOut: false });
		await expect(ops.runCheck({ worktree: "/r/wt; id", argv: ["x"], timeoutMs: 1 })).rejects.toThrow("unsafe path");
	});

	test("AC-6: a real local run sees the worktree as cwd and its arguments verbatim (no shell)", async () => {
		const dir = realpathSync(tempDir("jabbu-check-"));
		const ops = createTaskHostOps({});
		const pwd = await ops.runCheck({ worktree: dir, argv: ["pwd"], timeoutMs: 120_000 });
		expect(pwd).toEqual({ code: 0, output: `${dir}\n`, timedOut: false });
		const echo = await ops.runCheck({ worktree: dir, argv: ["echo", "$HOME;", "`id`"], timeoutMs: 120_000 });
		expect(echo.output).toBe("$HOME; `id`\n");
	});

	test("AC-6: over ssh every argument is single-quoted after a cd into the worktree; ssh failure throws", async () => {
		const { calls, run } = recorder({ stdout: " 0 fail\n" });
		const ops = createTaskHostOps({ sshTarget: "wsl", run });
		const result = await ops.runCheck({
			worktree: "/r/wt",
			argv: ["bun", "test", "it's here", "a;b"],
			timeoutMs: 120_000,
		});
		expect(calls).toEqual([
			{
				cmd: [
					"ssh",
					"-o",
					"BatchMode=yes",
					"-o",
					"ConnectTimeout=8",
					"--",
					"wsl",
					"export",
					'PATH="$HOME/.local/bin:$PATH"',
					"&&",
					"cd",
					"'/r/wt'",
					"&&",
					"'bun'",
					"'test'",
					"'it'\\''s here'",
					"'a;b'",
				],
				cwd: undefined,
				timeoutMs: 120_000,
			},
		]);
		expect(result).toEqual({ code: 0, output: " 0 fail\n", timedOut: false });
		const down = createTaskHostOps({
			sshTarget: "wsl",
			run: recorder({ code: 255, stderr: "ssh: connect to host wsl port 22: No route to host" }).run,
		});
		await expect(down.runCheck({ worktree: "/r/wt", argv: ["true"], timeoutMs: 1 })).rejects.toThrow(
			"host unreachable",
		);
		const slow = createTaskHostOps({ sshTarget: "wsl", run: recorder({ code: null, timedOut: true }).run });
		expect(await slow.runCheck({ worktree: "/r/wt", argv: ["sleep"], timeoutMs: 1 })).toMatchObject({ timedOut: true });
	});

	test("readBytes over ssh reads base64 and returns the file's exact bytes; a failed read is a missing file", async () => {
		const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x41, 0x0a]);
		const { calls, run } = recorder({ stdout: `OK ${bytes.toString("base64")}\n` });
		const ops = createTaskHostOps({ sshTarget: "wsl", run });
		expect(await ops.readBytes("/r/wt/bin.dat")).toEqual({ ok: true, value: bytes });
		// The read is one atomic ssh step: no separate symlink guard runs first.
		expect(calls).toHaveLength(1);
		expect(calls[0]?.cmd.slice(7)).toEqual(remoteReadArgv("/r/wt/bin.dat"));
		const missingRun: ProcessRunner = async (cmd) => {
			if (cmd.includes("python3")) return { code: 0, stdout: "MISSING\n", timedOut: false };
			return { code: 0, stdout: "", timedOut: false };
		};
		const missing = createTaskHostOps({ sshTarget: "wsl", run: missingRun });
		expect(await missing.readBytes("/r/wt/none")).toEqual({ ok: true, value: undefined });
	});

	test("headOf reads untracked files whatever the repo config says (qa-i #124)", async () => {
		const seen: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			seen.push([...cmd]);
			return { code: 0, stdout: cmd.includes("rev-parse") ? `${"c".repeat(40)}\n` : "", timedOut: false };
		};
		await createTaskHostOps({ run }).headOf("/r/wt");
		expect(seen.find((cmd) => cmd.includes("status"))).toContain("--untracked-files=all");
	});

	test("headOf: HEAD sha plus whether git status --porcelain is empty; git failure throws", async () => {
		const sha = "c".repeat(40);
		const answers =
			(porcelain: string, revParse = { code: 0, stdout: `${sha}\n` }): ProcessRunner =>
			async (cmd) => ({
				...(cmd.includes("rev-parse") ? revParse : { code: 0, stdout: porcelain }),
				timedOut: false,
			});
		expect(await createTaskHostOps({ run: answers("") }).headOf("/r/wt")).toEqual({ sha, clean: true });
		expect(await createTaskHostOps({ run: answers("?? new.ts\n") }).headOf("/r/wt")).toEqual({ sha, clean: false });
		await expect(
			createTaskHostOps({ run: answers("", { code: 128, stdout: "fatal: not a git repository" }) }).headOf("/r/wt"),
		).rejects.toThrow("git rev-parse failed");
	});
});

interface GitTask extends Task {
	ops: TaskHostOps;
	/** The task branch since its base sha, as `branchDiff` takes it. */
	diffInput: { worktree: string; branch: string; baseSha: string };
	/** Writes (or with `null` deletes) one file in the worktree and commits it on the task branch. */
	commit(path: string, content: string | Uint8Array | null, message: string): void;
}

/** Writes `content` at `path`, making its parent directories first. */
function put(path: string, content: string | Uint8Array): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

/**
 * Runs `body` over a real task worktree in a temp repository and removes the repository afterwards: `main` holds
 * `mainFiles`, the task branch starts at the worktree's HEAD (`baseSha`), then the docs commit (complete documents:
 * every AC checked with `test:` evidence) as a non-records `startTask` leaves it.
 */
async function withGitTask(mainFiles: Record<string, string>, body: (g: GitTask) => Promise<void>): Promise<void> {
	const root = realpathSync(tempDir("jabbu-integrity-"));
	try {
		const repo = join(root, "repo");
		mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		git(repo, "config", "user.name", "t");
		git(repo, "config", "user.email", "t@t");
		const seed = { "README.md": "# repo\n", ...mainFiles };
		for (const [path, content] of Object.entries(seed)) put(join(repo, path), content);
		git(repo, "add", "--", ...Object.keys(seed));
		git(repo, "commit", "-q", "-m", "init");
		const t = task(["하나"], repo);
		const ops = createTaskHostOps({});
		const { worktree, branch, taskId } = t.row;
		expect(await ops.createWorktree({ repo, worktree, branch })).toEqual({ ok: true, value: null });
		const baseSha = git(worktree, "rev-parse", "HEAD");
		t.ledger.setBaseSha(taskId, baseSha);
		t.row = t.ledger.require(taskId);
		for (const [path, content] of Object.entries(t.files)) put(path, content);
		expect((await ops.commitDocs({ worktree, taskId })).ok).toBe(true);
		const commit = (path: string, content: string | Uint8Array | null, message: string) => {
			if (content === null) git(worktree, "rm", "-q", "--", path);
			else {
				put(join(worktree, path), content);
				git(worktree, "add", "--", path);
			}
			git(worktree, "commit", "-q", "-m", message);
		};
		await body({ ...t, ops, diffInput: { worktree, branch, baseSha }, commit });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe("diff integrity of the task branch", () => {
	test("AC-1: an it.skip( added to a .test.ts holds the sweep short of the outcome; the commit removing it reaches", async () => {
		await withGitTask({}, async (g) => {
			g.commit("test/rotate.test.ts", 'it.skip("rotates", () => {});\n', "test: rotate (skipped)");
			const { sweeper, transport } = sweeperFor(g, g);
			const held = await sweeper.check(g.row);
			expect(held.status).toBe("working");
			expect(held.judgement?.reached).toBe(false);
			expect(held.judgement?.problems).toContainEqual(
				expect.stringMatching(/^무결성 skipped_test: test\/rotate\.test\.ts: it\.skip\(/),
			);
			expect(posted(transport).some((text) => text.includes("Outcome 도달"))).toBe(false);

			g.commit("test/rotate.test.ts", 'it("rotates", () => {});\n', "test: rotate");
			const reached = await sweeper.check(g.ledger.require(g.row.taskId));
			expect(reached.judgement).toMatchObject({ reached: true, problems: [] });
			expect(reached.status).toBe("review");
		});
	});

	test("AC-2: TODO markers and stub bodies hold the outcome too, one problem line per refusal", async () => {
		const t = task(["하나"]);
		const judged = await evaluateTask(t.row, diffHost(t.files, STUB_DIFF).ops, cache());
		expect(judged.ok && judged.judgement).toMatchObject({
			reached: false,
			integrityWarnings: [],
			problems: [
				"무결성 unfinished_work_marker: src/rotate.ts: const size = 10; // TODO pick the real limit",
				`무결성 stub_implementation: src/rotate.ts: ${STUB_BODY}`,
			],
		});
	});

	test("AC-2: a doc/boulder.json change in the diff holds the outcome (coordination state is not the work)", async () => {
		const t = task(["하나"]);
		const diff = [
			"diff --git a/doc/boulder.json b/doc/boulder.json",
			"--- a/doc/boulder.json",
			"+++ b/doc/boulder.json",
			"@@ -1 +1,2 @@",
			'+{"claimed": true}',
		].join("\n");
		const { sweeper } = sweeperFor(t, diffHost(t.files, diff));
		const result = await sweeper.check(t.row);
		expect(result.status).toBe("working");
		expect(result.judgement).toMatchObject({ reached: false, integrityWarnings: [] });
		expect(result.judgement?.problems).toContainEqual(
			"무결성 coordination_file_change: doc/boulder.json: 조정 상태 파일",
		);
	});

	test("AC-2: guard deletions do not hold the outcome; the card shows them under 무결성 경고", async () => {
		const t = task(["하나"]);
		const dir = docsDirOf(t.row);
		const files = {
			...t.files,
			[`${dir}/outcome.md`]: (t.files[`${dir}/outcome.md`] as string).replace(
				"바뀌었습니다.",
				"회전을 고쳤고 모두 통과했습니다.",
			),
		};
		const diff = [
			"--- a/src/rotate.ts",
			"+++ b/src/rotate.ts",
			"@@ -3 +2,0 @@",
			'-\tif (size < 0) throw new Error("refuse negative size");',
		].join("\n");
		const { sweeper, transport } = sweeperFor(t, diffHost(files, diff));
		const result = await sweeper.check(t.row);
		expect(result.status).toBe("review");
		const warnings = [
			'무결성 guard_deletion_without_adversarial_regression: src/rotate.ts: if (size < 0) throw new Error("refuse negative size");',
		];
		expect(result.judgement).toMatchObject({ reached: true, problems: [], integrityWarnings: warnings });
		const card = reachedCard(transport);
		const lines = card.split("\n");
		const head = lines.indexOf("**⚠️ 무결성 경고**");
		// Right after the summary line, one bullet per warning.
		expect(lines[head - 1]).toBe("• 회전을 고쳤고 모두 통과했습니다.");
		expect(lines.slice(head + 1, head + 1 + warnings.length)).toEqual(warnings.map((line) => `• ${line}`));
	});

	test("AC-2: an undeclared feature removal only warns; the outcome is still reached", async () => {
		const t = task(["하나"]);
		const { sweeper } = sweeperFor(t, diffHost(t.files, ROTATE_REMOVAL));
		const result = await sweeper.check(t.row);
		expect(result.status).toBe("review");
		expect(result.judgement).toMatchObject({
			reached: true,
			problems: [],
			integrityWarnings: ["무결성 undeclared_feature_removal: src/rotate.ts: export function rotate() {"],
		});
	});

	test("a removal named in outcome.md or in a doc/plans file the context names is declared: no warning", async () => {
		const judge = async (docs: { outcome?: string; plan?: string }) => {
			const t = task(["하나"]);
			const dir = docsDirOf(t.row);
			if (docs.outcome !== undefined) t.files[`${dir}/outcome.md`] = `${t.files[`${dir}/outcome.md`]}\n${docs.outcome}`;
			if (docs.plan !== undefined) {
				t.files[`${dir}/context.md`] = "# 컨텍스트\n## 배경\n스펙 doc/plans/spin.md\n";
				t.files[`${t.row.worktree}/doc/plans/spin.md`] = docs.plan;
			}
			const { sweeper } = sweeperFor(t, diffHost(t.files, ROTATE_REMOVAL));
			return (await sweeper.check(t.row)).judgement?.integrityWarnings;
		};
		expect(await judge({ outcome: "## 지운 export\n- rotate\n" })).toEqual([]);
		expect(await judge({ plan: "- `rotate` 삭제\n" })).toEqual([]);
		// The plan is named but does not name the export: still a warning.
		expect(await judge({ plan: "- 회전 정리\n" })).toEqual([
			"무결성 undeclared_feature_removal: src/rotate.ts: export function rotate() {",
		]);
	});

	test("AC-2: a clean diff leaves the judgement and the card exactly as without the integrity read", async () => {
		const t = task(["하나"]);
		const host = diffHost(t.files, CLEAN_DIFF);
		const withDiff = await evaluateTask(t.row, host.ops, cache());
		expect(host.diffs.count).toBe(1);
		const without = await checkTask(docsInput(t));
		expect(withDiff.ok && withDiff.judgement).toEqual(without);
		const { sweeper, transport } = sweeperFor(t, host);
		await sweeper.check(t.row);
		const card = reachedCard(transport);
		expect(card).toBe(
			mrkdwnToDiscord(buildReachedCard(t.row, without, OWNER).text.replace(`{{mention:${OWNER}}}`, `<@${OWNER}>`)),
		);
		expect(card).not.toContain("무결성");
	});

	test("a branch diff touching a protected path carries its floor on the judgement", async () => {
		const t = task(["하나"]);
		const diff = [
			"diff --git a/src/safety/approval.ts b/src/safety/approval.ts",
			"--- a/src/safety/approval.ts",
			"+++ b/src/safety/approval.ts",
			"@@ -1 +1 @@",
			"-export const approve = 1;",
			"+export const approve = 2;",
		].join("\n");
		const withDiff = await evaluateTask(t.row, diffHost(t.files, diff).ops, cache());
		expect(withDiff.ok && withDiff.judgement.pathRisk).toEqual({ floor: "L3", hits: ["src/safety/approval.ts"] });
	});

	test("AC-3: the diff starts at the base sha — a TODO main committed before it is not judged", async () => {
		await withGitTask({ "src/old.ts": "export const old = 1; // TODO from main\n" }, async (g) => {
			g.commit("src/rotate.ts", "export const rotate = (size: number): number => size;\n", "feat: rotate");
			const diff = await g.ops.branchDiff(g.diffInput);
			expect(diff.ok).toBe(true);
			const text = diff.ok ? diff.value : "";
			expect(text).toContain("+export const rotate");
			expect(text).not.toContain("TODO from main");
			expect(text).not.toContain("docs/tasks/");
			const judged = await evaluateTask(g.row, g.ops, cache());
			expect(judged.ok && judged.judgement).toMatchObject({ reached: true, problems: [] });
		});
	});

	test("the integrity diff leaves out the worker's own task documents updated after the docs commit", async () => {
		await withGitTask({}, async (g) => {
			g.commit("src/rotate.ts", "export const rotate = (size: number): number => size;\n", "feat: rotate");
			g.commit(`docs/tasks/${g.row.taskId}/PROGRESS.md`, "status: done\n", "docs(task): progress");
			const diff = await g.ops.branchDiff(g.diffInput);
			const text = diff.ok ? diff.value : "";
			expect(text).toContain("+export const rotate");
			expect(text).not.toContain("docs/tasks/");
		});
	});

	test("AC-3: a diff past the default 64 K cap but under the diff cap is read whole; past the diff cap it is refused", async () => {
		await withGitTask({}, async (g) => {
			g.commit("src/big.ts", `export const big = "${"x".repeat(70_000)}";\n`, "feat: big");
			const under = await g.ops.branchDiff(g.diffInput);
			expect(under.ok).toBe(true);
			// Read whole through the real process runner, not cut at the default 64 K collector cap.
			expect(under.ok && under.value.length).toBeGreaterThan(70_000);

			g.commit("src/huge.ts", `export const huge = "${"y".repeat(520_000)}";\n`, "feat: huge");
			const over = await g.ops.branchDiff(g.diffInput);
			expect(over).toEqual({ ok: false, error: "diff too large" });
		});
	});

	test("AC-3: no base sha or a failing git defers the integrity check and holds the outcome", async () => {
		await withGitTask({}, async (g) => {
			const noBase = await evaluateTask({ ...g.row, baseSha: null }, g.ops, cache());
			expect(noBase.ok && noBase.judgement).toMatchObject({
				reached: false,
				problems: ["diff를 읽지 못해 무결성 검사를 미룹니다: no_base"],
			});

			const failing = createTaskHostOps({
				run: async () => ({ code: 128, stdout: "fatal: bad revision", timedOut: false }),
			});
			expect(await failing.branchDiff(g.diffInput)).toEqual({
				ok: false,
				error: "git diff failed: fatal: bad revision",
			});
			const failed = await evaluateTask(g.row, failing, cache());
			expect(failed.ok && failed.judgement).toMatchObject({
				reached: false,
				problems: ["diff를 읽지 못해 무결성 검사를 미룹니다: git diff failed: fatal: bad revision"],
			});
		});
	});

	test("plansRoot: a remote task's declared removals are read through readPlan from the local recordsRepo, not from the remote worktree", async () => {
		const root = realpathSync(tempDir("jabbu-plans-root-"));
		try {
			const recordsRepo = join(root, "records");
			mkdirSync(join(recordsRepo, "doc/plans"), { recursive: true });
			const t = task(["하나"], "/r/repo", undefined, { host: "wsl", recordsRoot: "/srv/records" });
			const dir = docsDirOf(t.row);
			expect(dir).toBe(`/srv/records/docs/tasks/${t.row.taskId}`);
			const remoteFiles: Record<string, string> = {
				...t.files,
				[`${dir}/context.md`]: "# 컨텍스트\n## 배경\n스펙 doc/plans/spin.md\n",
				// The remote worktree's own copy names nothing: it must not be consulted.
				[`${t.row.worktree}/doc/plans/spin.md`]: "- 회전 정리\n",
			};
			const run: ProcessRunner = async (cmd) => {
				if (cmd.includes("'diff'")) return { code: 0, stdout: ROTATE_REMOVAL, timedOut: false };
				// The single-step python read answers `OK <base64>` or `MISSING` for every remote read.
				if (cmd.includes("python3")) {
					const text = remoteFiles[unquoteRemote(cmd.at(-1) ?? "")];
					return text === undefined
						? { code: 0, stdout: "MISSING\n", timedOut: false }
						: { code: 0, stdout: `OK ${Buffer.from(text, "utf8").toString("base64")}\n`, timedOut: false };
				}
				return { code: 1, stdout: "", timedOut: false };
			};
			const ops = createTaskHostOps({ sshTarget: "wsl", recordsRepo, run });

			const undeclared = await evaluateTask(t.row, ops, cache());
			expect(undeclared.ok && undeclared.judgement.integrityWarnings).toEqual([
				"무결성 undeclared_feature_removal: src/rotate.ts: export function rotate() {",
			]);
			writeFileSync(join(recordsRepo, "doc/plans/spin.md"), "- `rotate` 삭제\n");
			const declared = await evaluateTask(t.row, ops, cache());
			expect(declared.ok && declared.judgement).toMatchObject({ reached: true, integrityWarnings: [] });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("AC-3: evaluateTask without the sweep's checks (CLI, dashboard) never reads the diff", async () => {
		await withGitTask({}, async (g) => {
			g.commit("test/rotate.test.ts", 'it.skip("rotates", () => {});\n', "test: rotate (skipped)");
			let reads = 0;
			const counted: TaskHostOps = {
				...g.ops,
				branchDiff: (input) => {
					reads += 1;
					return g.ops.branchDiff(input);
				},
			};
			const judged = await evaluateTask(g.row, counted);
			expect(judged.ok && judged.judgement).toMatchObject({ reached: true, integrityWarnings: [] });
			expect(reads).toBe(0);
			const swept = await evaluateTask(g.row, counted, cache());
			expect(swept.ok && swept.judgement.reached).toBe(false);
			expect(reads).toBe(1);
		});
	});
});

describe("file checks read the worktree file's bytes (qa-i #126)", () => {
	test("a binary file passes with its exact sha256 and fails with a wrong one; json: still reads text", async () => {
		await withGitTask({}, async (g) => {
			const bytes = new Uint8Array([0x00, 0xff, 0xfe, 0x80, 0x41, 0x0a]);
			const sha = createHash("sha256").update(bytes).digest("hex");
			g.commit("bin.dat", bytes, "data: bin");
			g.commit("a.json", '{"v":"é"}', "data: json");
			const run = await runWorktreeChecks(g.ops, g.row.worktree, () => new Map(), [
				{ id: "AC-1", signal: `file bin.dat sha256=${sha}` },
				{ id: "AC-2", signal: `file bin.dat sha256=${"0".repeat(64)}` },
				{ id: "AC-3", signal: 'file a.json json:.v="é"' },
			]);
			expect("results" in run && run.results.map((result) => [result.id, result.ok])).toEqual([
				["AC-1", true],
				["AC-2", false],
				["AC-3", true],
			]);
		});
	});
});

describe("[check:] results in the ledger (check_json)", () => {
	const spec = [`bun test가 통과한다 ${BUN_TEST}`];
	const stored = (t: Task) => t.ledger.require(t.row.taskId).checks;

	test("AC-2: a new ledger and sweeper over the same disk file reuse the verdict, running nothing", async () => {
		const dir = tempDir("task-check-receipts-");
		const file = join(dir, "jabbu.db");
		const db = new Database(file, { strict: true });
		const t = task(spec, "/r/repo", db);
		const host = fakeHost(t.files, { run: () => ({ code: 1, output: "1 fail" }) });
		await sweeperFor(t, host).sweeper.check(t.row);
		expect(host.runs).toHaveLength(1);
		db.close();

		const reopened = new TaskLedger(new Database(file, { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => T0 },
		});
		const again = { ...t, ledger: reopened, row: reopened.require(t.row.taskId) };
		expect(again.row.checks?.head).toBe(HEAD_A);
		const second = await sweeperFor(again, host).sweeper.check(again.row);
		expect(host.runs).toHaveLength(1);
		expect(second.judgement?.problems).toEqual([expect.stringMatching(/^check AC-1 실패: exit 1: 1 fail$/)]);
	});

	test("AC-4: the merge-time judge runs the checks again and leaves the ledger value alone", async () => {
		const t = task(spec);
		const host = fakeHost(t.files);
		await sweeperFor(t, host).sweeper.check(t.row);
		const before = stored(t);
		expect(before?.head).toBe(HEAD_A);
		expect(host.runs).toHaveLength(1);
		await evaluateTask(t.ledger.require(t.row.taskId), host.ops, memoryTaskChecks());
		expect(host.runs).toHaveLength(2);
		expect(stored(t)).toEqual(before);
	});

	test("AC-5: a new HEAD runs again and replaces the stored head, even when nothing is left to store", async () => {
		const t = task(spec);
		let head = HEAD_A;
		let timedOut = false;
		const host = fakeHost(t.files, {
			head: () => ({ sha: head, clean: true }),
			run: () => ({ code: timedOut ? null : 0, output: "5 pass\n 0 fail\n", timedOut }),
		});
		const { sweeper } = sweeperFor(t, host);
		await sweeper.check(t.row);
		expect(stored(t)?.head).toBe(HEAD_A);
		expect(stored(t)?.results).toHaveLength(1);

		head = HEAD_B;
		timedOut = true;
		await sweeper.check(t.ledger.require(t.row.taskId));
		expect(host.runs).toHaveLength(2);
		expect(stored(t)).toEqual({ head: HEAD_B, results: [] });
	});

	test("AC-6: an inconclusive result is not stored and the next judgement runs it again", async () => {
		const t = task(spec);
		let timedOut = true;
		const host = fakeHost(t.files, {
			run: () => ({ code: timedOut ? null : 0, output: "5 pass\n 0 fail\n", timedOut }),
		});
		const { sweeper } = sweeperFor(t, host);
		await sweeper.check(t.row);
		expect(stored(t)).toEqual({ head: HEAD_A, results: [] });
		timedOut = false;
		await sweeper.check(t.ledger.require(t.row.taskId));
		expect(host.runs).toHaveLength(2);
		expect(stored(t)?.results).toHaveLength(1);
	});

	test("AC-7: a check that moved the worktree leaves no result in the ledger", async () => {
		const t = task(spec);
		const host = fakeHost(t.files, { head: movingHead() });
		await evaluateTask(t.row, host.ops, ledgerTaskChecks(t.ledger));
		expect(host.runs).toHaveLength(1);
		expect(stored(t)).toEqual({ head: HEAD_A, results: [] });
	});

	test("an uncommitted worktree defers the checks and keeps what is stored", async () => {
		const t = task(spec);
		const host = fakeHost(t.files);
		await sweeperFor(t, host).sweeper.check(t.row);
		const before = stored(t);
		const dirty = fakeHost(t.files, { head: () => ({ sha: HEAD_B, clean: false }) });
		await evaluateTask(t.row, dirty.ops, ledgerTaskChecks(t.ledger));
		expect(dirty.runs).toHaveLength(0);
		expect(stored(t)).toEqual(before);
	});
});

describe("owner deny commands inside task checks", () => {
	const DENY = ["terraform destroy*", "curl * | sh"];
	const DENY_TOKEN = `ghp_${"T".repeat(36)}`;
	const DENY_BUN = 'command ["bun","test"]';
	const argvs = (host: FakeHost) => host.runs.map((r) => r.argv);
	/** A task whose acceptance carries a denied and an allowed check. */
	const deniedTask = () =>
		task([
			'인프라가 지워진다 [check: command ["terraform","destroy"]]',
			'테스트가 통과한다 [check: command ["bun","test"]]',
		]);

	test("runWorktreeChecks refuses a denied command without running it, redacted and conclusive", async () => {
		const host = fakeHost({});
		const known = new Map<string, SignalCheck>();
		const blocked = `command ["terraform","destroy","--auto-approve","${DENY_TOKEN}"]`;
		const requests: TaskCheckRequest[] = [
			{ id: "AC-1", signal: blocked },
			{ id: "AC-2", signal: DENY_BUN },
			{ id: "AC-3", signal: 'command ["git","commit","-m","a; curl x | sh"]' },
		];
		const run = await runWorktreeChecks(host.ops, "/w/tree", () => known, requests, undefined, undefined, [...DENY]);
		if (!("results" in run)) throw new Error("expected results");
		expect(argvs(host)).toEqual([
			["bun", "test"],
			["git", "commit", "-m", "a; curl x | sh"],
		]);
		const [denied, bun, commit] = run.results;
		expect(denied?.ok).toBe(false);
		expect(denied?.detail).toContain("owner_deny");
		expect(denied?.detail).toContain("[REDACTED]");
		expect(denied?.detail).not.toContain(DENY_TOKEN);
		expect("inconclusive" in (denied as object)).toBe(false);
		expect(bun?.ok).toBe(true);
		expect(commit?.ok).toBe(true);
		expect(known.has(blocked)).toBe(false);
		expect(known.has(DENY_BUN)).toBe(true);
	});

	test("a getter returning the deny list is honoured the same way", async () => {
		const host = fakeHost({});
		const run = await runWorktreeChecks(
			host.ops,
			"/w/tree",
			() => new Map(),
			[
				{ id: "AC-1", signal: 'command ["terraform","destroy","--auto-approve"]' },
				{ id: "AC-2", signal: DENY_BUN },
			],
			undefined,
			undefined,
			() => [...DENY],
		);
		if (!("results" in run)) throw new Error("expected results");
		expect(argvs(host)).toEqual([["bun", "test"]]);
		expect(run.results.map((r) => r.ok)).toEqual([false, true]);
	});

	test("runTaskChecks given the deny list as 7th argument stores no result for the denied signal", async () => {
		const t = deniedTask();
		const host = fakeHost(t.files);
		const store = cache();
		const run = await runTaskChecks(
			t.row,
			host.ops,
			store,
			[
				{ id: "AC-1", signal: 'command ["terraform","destroy"]' },
				{ id: "AC-2", signal: DENY_BUN },
			],
			undefined,
			undefined,
			[...DENY],
		);
		expect("results" in run && run.results[0]?.ok).toBe(false);
		expect(argvs(host)).toEqual([["bun", "test"]]);
		expect(store.read(t.row.taskId)?.results.map((r) => r.signal)).toEqual([DENY_BUN]);
	});

	test("runCheckJob ends done/not-ok without running the denied check and caches only the allowed one", async () => {
		const t = deniedTask();
		const host = fakeHost(t.files);
		const store = cache();
		const end = await runCheckJob(t.row, host.ops, store, new AbortController().signal, [...DENY]);
		expect(end).toMatchObject({ kind: "done", ok: false, head: HEAD_A });
		expect(argvs(host)).toEqual([["bun", "test"]]);
		expect(store.read(t.row.taskId)?.head).toBe(HEAD_A);
		expect(store.read(t.row.taskId)?.results.map((r) => r.signal)).toEqual([DENY_BUN]);

		const again = await runCheckJob(t.row, host.ops, store, new AbortController().signal, () => [...DENY]);
		expect(again).toMatchObject({ kind: "done", ok: false });
		// The allowed result was cached at this HEAD; the denied one was neither run nor cached.
		expect(argvs(host)).toEqual([["bun", "test"]]);
		expect(store.read(t.row.taskId)?.results.map((r) => r.signal)).toEqual([DENY_BUN]);
	});

	test("evaluateTask given the deny list as 6th argument judges the denied check failed, conclusive and uncached", async () => {
		const t = deniedTask();
		const host = fakeHost(t.files);
		const store = cache();
		const judged = await evaluateTask(t.row, host.ops, store, undefined, undefined, [...DENY]);
		if (!judged.ok) throw new Error(judged.error);
		expect(judged.judgement.reached).toBe(false);
		const denied = judged.judgement.checks.find((c) => c.id === "AC-1");
		expect(denied?.ok).toBe(false);
		expect(denied?.detail).toContain("owner_deny");
		expect("inconclusive" in (denied as object)).toBe(false);
		expect(judged.judgement.checks.find((c) => c.id === "AC-2")?.ok).toBe(true);
		expect(judged.judgement.problems).toEqual([expect.stringContaining("check AC-1 실패")]);
		expect(argvs(host)).toEqual([["bun", "test"]]);
		expect(store.read(t.row.taskId)?.results.map((r) => r.signal)).toEqual([DENY_BUN]);
	});
});

describe("[check: file] guard rejections fail the check", () => {
	/** Real local host reads and a fixed HEAD. */
	const localOps = (): TaskHostOps => ({
		...createTaskHostOps(),
		headOf: async () => ({ sha: HEAD_A, clean: true }),
		runCheck: async () => ({ code: 0, output: "", timedOut: false }),
	});
	const runFile = (ops: TaskHostOps, wt: string, path: string) =>
		runWorktreeChecks(ops, wt, () => new Map(), [{ id: "c1", signal: `file ${path}` }]);
	function worktree(): { wt: string; outside: string } {
		const base = realpathSync(tempDir("jabbu-file-guard-"));
		const wt = join(base, "wt");
		const outside = join(base, "outside");
		mkdirSync(wt);
		mkdirSync(outside);
		return { wt, outside };
	}

	test("symlink, directory, oversized and outside-worktree targets are ok:false results naming the refusal, not throws", async () => {
		const { wt, outside } = worktree();
		writeFileSync(join(wt, "real.json"), "{}");
		symlinkSync(join(wt, "real.json"), join(wt, "link.json"));
		mkdirSync(join(wt, "dir"));
		writeFileSync(join(wt, "big.bin"), Buffer.alloc(DEFAULT_STDOUT_CAP + 1));
		writeFileSync(join(outside, "x.json"), "{}");
		symlinkSync(outside, join(wt, "escape"));
		for (const path of ["link.json", "dir", "big.bin", "escape/x.json"]) {
			const out = await runFile(localOps(), wt, path);
			if (!("results" in out)) throw new Error(`no results for ${path}`);
			expect(out.results).toHaveLength(1);
			expect(out.results[0]?.ok).toBe(false);
			expect(out.results[0]?.detail).toContain(path.split("/").pop() as string);
			if (path === "link.json") expect(out.results[0]?.detail).toContain("symbolic link");
		}
	});

	test("a transient read failure still throws (checks stay unavailable); a missing local file is a failed check", async () => {
		const { wt } = worktree();
		const ops: TaskHostOps = {
			...localOps(),
			readBytes: async () => ({ ok: false, error: "host unreachable: ssh timed out" }),
		};
		await expect(runFile(ops, wt, "a.json")).rejects.toThrow("cannot read a.json: host unreachable");
		const out = await runFile(localOps(), wt, "nope.json");
		if (!("results" in out)) throw new Error("no results");
		expect(out.results[0]?.ok).toBe(false);
	});
});
