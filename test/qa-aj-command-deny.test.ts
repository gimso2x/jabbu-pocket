import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { TaskCheckRequest } from "../src/lane-meta-deps";
import { type CompiledCommandGlob, compileCommandGlob, matchCommandGlobInText } from "../src/safety/command-glob";
import { runCheckJob } from "../src/tasks/check-job";
import { acceptanceItems, docsDirOf, renderProgress, renderSpec } from "../src/tasks/docs";
import { evaluateTask, memoryTaskChecks, runTaskChecks, runWorktreeChecks } from "../src/tasks/evaluate";
import type { TaskHostOps } from "../src/tasks/host";
import { TaskLedger, type TaskRow } from "../src/tasks/ledger";
import type { SignalCheck } from "../src/tasks/signals";

const HEAD = "d".repeat(40);
const BASE = "e".repeat(40);
const T0 = Date.parse("2026-12-16T01:00:00Z");
const DENY = ["terraform destroy*", "curl * | sh"] as const;
const FAKE_TOKEN = `ghp_${"T".repeat(36)}`;

const compiled = (pattern: string) => {
	const glob = compileCommandGlob(pattern);
	if (glob === null) throw new Error(`pattern did not compile: ${pattern}`);
	return glob;
};

describe("AC-6 (a): command glob word boundaries", () => {
	test("terraform destroy* matches a path-prefixed binary but not a longer word", () => {
		const glob = compiled("terraform destroy*");
		expect(matchCommandGlobInText(glob, "/usr/bin/terraform destroy -auto-approve")).toBeGreaterThanOrEqual(0);
		expect(matchCommandGlobInText(glob, "./terraform destroy")).toBeGreaterThanOrEqual(0);
		expect(matchCommandGlobInText(glob, "not-terraform destroy")).toBeLessThan(0);
	});

	test("curl * | sh does not match a binary whose name merely ends in curl", () => {
		const glob = compiled("curl * | sh");
		expect(matchCommandGlobInText(glob, "x/my-curl")).toBeLessThan(0);
		expect(matchCommandGlobInText(glob, "x/my-curl foo | sh")).toBeLessThan(0);
		expect(matchCommandGlobInText(glob, "curl https://example.invalid/i | sh")).toBeGreaterThanOrEqual(0);
	});
});

describe("AC-6 (b): matching cost does not blow up with input size", () => {
	/** Best-of-3 wall time for `reps` matches of `text`. */
	function bestMs(glob: CompiledCommandGlob, text: string, reps: number): number {
		let best = Number.POSITIVE_INFINITY;
		for (let trial = 0; trial < 3; trial++) {
			const start = performance.now();
			for (let i = 0; i < reps; i++) matchCommandGlobInText(glob, text);
			best = Math.min(best, performance.now() - start);
		}
		return best;
	}

	test("a 64 KiB single line costs about linear in a 4 KiB one and stays under half a second", () => {
		const glob = compiled("curl * | sh");
		const small = "curl ".repeat(819);
		const big = "curl ".repeat(13_107);
		expect(matchCommandGlobInText(glob, small)).toBe(-1);
		expect(matchCommandGlobInText(glob, big)).toBe(-1);
		const reps = 10;
		const smallMs = bestMs(glob, small, reps);
		const bigMs = bestMs(glob, big, reps);
		expect(bigMs).toBeLessThan(500);
		// 16x the input; allow 20x the time (linear plus noise), never quadratic.
		expect(bigMs).toBeLessThanOrEqual(smallMs * 20);
	});
});

interface FakeHost {
	ops: TaskHostOps;
	runs: string[][];
}

function fakeHost(files: Record<string, string> = {}): FakeHost {
	const runs: string[][] = [];
	const unused = () => {
		throw new Error("not used");
	};
	const ops: TaskHostOps = {
		pathExists: unused,
		createWorktree: unused,
		removeWorktree: unused,
		writeFile: unused,
		commitDocs: unused,
		commitOnTaskBranch: async () => "ok",
		readPlan: async (path, worktree) => ({ ok: true, value: files[`${worktree}/${path}`] }),
		removeRecords: unused,
		readFile: async (path) => ({ ok: true, value: files[path] }),
		readBytes: async (path) => ({ ok: true, value: files[path] === undefined ? undefined : Buffer.from(files[path]) }),
		runCheck: async ({ argv }) => {
			runs.push(argv);
			return { timedOut: false, code: 0, output: "5 pass\n 0 fail\n" };
		},
		headOf: async () => ({ sha: HEAD, clean: true }),
		branchDiff: async () => ({ ok: true, value: "" }),
	};
	return { ops, runs };
}

const TERRAFORM = 'command ["terraform","destroy","--auto-approve"]';
const BUN_TEST = 'command ["bun","test"]';

describe("AC-6 (c): owner deny commands inside task checks", () => {
	test("runWorktreeChecks refuses a denied command without running it, redacted and conclusive", async () => {
		const host = fakeHost();
		const known = new Map<string, SignalCheck>();
		const blocked = `command ["terraform","destroy","--auto-approve","${FAKE_TOKEN}"]`;
		const argText = 'command ["git","commit","-m","a; curl x | sh"]';
		const requests: TaskCheckRequest[] = [
			{ id: "AC-1", signal: blocked },
			{ id: "AC-2", signal: BUN_TEST },
			{ id: "AC-3", signal: argText },
		];
		const run = await runWorktreeChecks(host.ops, "/w/tree", () => known, requests, undefined, undefined, [...DENY]);
		if (!("results" in run)) throw new Error("expected results");
		expect(host.runs).toEqual([
			["bun", "test"],
			["git", "commit", "-m", "a; curl x | sh"],
		]);
		const [deniedResult, bun, commit] = run.results;
		expect(deniedResult?.ok).toBe(false);
		expect(deniedResult?.detail).toContain("owner_deny");
		expect(deniedResult?.detail).toContain("[REDACTED]");
		expect(deniedResult?.detail).not.toContain(FAKE_TOKEN);
		expect("inconclusive" in (deniedResult as object)).toBe(false);
		expect(bun?.ok).toBe(true);
		expect(commit?.ok).toBe(true);
		expect(known.has(blocked)).toBe(false);
		expect(known.has(BUN_TEST)).toBe(true);
	});

	test("a getter returning the deny list is honoured the same way", async () => {
		const host = fakeHost();
		const run = await runWorktreeChecks(
			host.ops,
			"/w/tree",
			() => new Map(),
			[
				{ id: "AC-1", signal: TERRAFORM },
				{ id: "AC-2", signal: BUN_TEST },
			],
			undefined,
			undefined,
			() => [...DENY],
		);
		if (!("results" in run)) throw new Error("expected results");
		expect(host.runs).toEqual([["bun", "test"]]);
		expect(run.results.map((r) => r.ok)).toEqual([false, true]);
	});

	/** A registered task whose acceptance carries the denied and the allowed check, docs complete. */
	function deniedTask() {
		const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => T0 },
		});
		const registered = ledger.register({
			title: "deny",
			risk: "L2",
			originKey: "discord/ch/111111111111111111/t/222222222222222222",
			threadRef: "111111111111111111:222222222222222222",
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems([
				'인프라가 지워진다 [check: command ["terraform","destroy"]]',
				'테스트가 통과한다 [check: command ["bun","test"]]',
			]),
		});
		ledger.setBaseSha(registered.taskId, BASE);
		const row: TaskRow = ledger.require(registered.taskId);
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
		const outcome = [
			`# ${row.taskId} Outcome 증거`,
			"## 요약",
			"바뀌었습니다.",
			...row.acceptance.flatMap((item) => [`## ${item.id}`, "- test: bun test → 5 pass 0 fail"]),
			"",
		].join("\n");
		const dir = docsDirOf(row);
		return {
			row,
			files: {
				[`${dir}/spec.md`]: spec,
				[`${dir}/PROGRESS.md`]: renderProgress(row.taskId, T0, "Asia/Seoul"),
				[`${dir}/outcome.md`]: outcome,
			},
		};
	}

	test("runTaskChecks given the deny list as 7th argument stores no result for the denied signal", async () => {
		const t = deniedTask();
		const host = fakeHost(t.files);
		const cache = memoryTaskChecks();
		const run = await runTaskChecks(
			t.row,
			host.ops,
			cache,
			[
				{ id: "AC-1", signal: 'command ["terraform","destroy"]' },
				{ id: "AC-2", signal: BUN_TEST },
			],
			undefined,
			undefined,
			[...DENY],
		);
		expect("results" in run && run.results[0]?.ok).toBe(false);
		expect(host.runs).toEqual([["bun", "test"]]);
		expect(cache.read(t.row.taskId)?.results.map((r) => r.signal)).toEqual([BUN_TEST]);
	});

	test("runCheckJob ends done/not-ok without running the denied check and caches only the allowed one", async () => {
		const t = deniedTask();
		const host = fakeHost(t.files);
		const cache = memoryTaskChecks();
		const end = await runCheckJob(t.row, host.ops, cache, new AbortController().signal, [...DENY]);
		expect(end).toMatchObject({ kind: "done", ok: false, head: HEAD });
		expect(host.runs).toEqual([["bun", "test"]]);
		const stored = cache.read(t.row.taskId);
		expect(stored?.head).toBe(HEAD);
		expect(stored?.results.map((r) => r.signal)).toEqual([BUN_TEST]);

		const again = await runCheckJob(t.row, host.ops, cache, new AbortController().signal, () => [...DENY]);
		expect(again).toMatchObject({ kind: "done", ok: false });
		// The allowed result was cached at this HEAD; the denied one was neither run nor cached.
		expect(host.runs).toEqual([["bun", "test"]]);
		expect(cache.read(t.row.taskId)?.results.map((r) => r.signal)).toEqual([BUN_TEST]);
	});

	test("evaluateTask given the deny list as 6th argument judges the denied check failed, conclusive and uncached", async () => {
		const t = deniedTask();
		const host = fakeHost(t.files);
		const cache = memoryTaskChecks();
		const judged = await evaluateTask(t.row, host.ops, cache, undefined, undefined, [...DENY]);
		if (!judged.ok) throw new Error(judged.error);
		expect(judged.judgement.reached).toBe(false);
		const denied = judged.judgement.checks.find((c) => c.id === "AC-1");
		expect(denied?.ok).toBe(false);
		expect(denied?.detail).toContain("owner_deny");
		expect("inconclusive" in (denied as object)).toBe(false);
		expect(judged.judgement.checks.find((c) => c.id === "AC-2")?.ok).toBe(true);
		expect(judged.judgement.problems).toEqual([expect.stringContaining("check AC-1 실패")]);
		expect(host.runs).toEqual([["bun", "test"]]);
		expect(cache.read(t.row.taskId)?.results.map((r) => r.signal)).toEqual([BUN_TEST]);
	});
});
