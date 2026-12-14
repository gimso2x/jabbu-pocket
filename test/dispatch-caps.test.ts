import { describe, expect, test } from "bun:test";
import { herdrReadAgent, realProcessRunner, runOmpPrint } from "../src/dispatch/omp";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { buildWorkerFloorsPrompt } from "../src/safety/prompt";
import type { TaskDispatchDeps } from "../src/tasks/dispatch";
import {
	herdrPromptTooLong,
	localPromptTooLong,
	MAX_LOCAL_ARG_BYTES,
	startHerdrAgent,
} from "../src/tasks/dispatch-herdr";
import type { TaskRow } from "../src/tasks/ledger";

const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const runner =
	(stdout: string, stderr: string, code: number): ProcessRunner =>
	async () => ({ stdout, stderr, code, timedOut: false });

const base = { task: "t", cwd: "/tmp", systemPromptAppendix: "", ompBin: "omp" };

// The suite runs under bun, so execPath is set; the fallback only satisfies the type.
const testExe = process.execPath ?? "bun";

describe("dispatch output caps never end on half an emoji", () => {
	test("runOmpPrint: stdout cap and the stderr line cap", async () => {
		const result = await runOmpPrint({
			...base,
			maxChars: 100,
			run: runner(`${"a".repeat(99)}😀 뒤`, `${"e".repeat(159)}😀 뒤`, 1),
		});
		expect(LONE.test(result.output)).toBe(false);
		expect(result.output).toBe("a".repeat(99));
		const failure = (result as { failure?: string }).failure ?? "";
		expect(LONE.test(failure)).toBe(false);
		expect(failure).toContain("e".repeat(159));
	});

	test("the cap is unchanged when the emoji fits", async () => {
		const result = await runOmpPrint({
			...base,
			maxChars: 100,
			run: runner(`${"a".repeat(98)}😀 뒤`, "", 0),
		});
		expect(result.output).toBe(`${"a".repeat(98)}😀`);
		const plain = await runOmpPrint({ ...base, maxChars: 100, run: runner("c".repeat(500), "", 0) });
		expect(plain.output).toBe("c".repeat(100));
	});

	test("herdr read tail drops only the leading low half of a split pair", async () => {
		const result = await herdrReadAgent("a", { run: runner(`${"y".repeat(50)}😀${"b".repeat(3999)}`, "", 0) });
		expect(result.ok).toBe(true);
		expect(LONE.test(result.output ?? "")).toBe(false);
		expect(result.output).toBe("b".repeat(3999));
	});

	test("herdr failure detail is cut at 160 without a lone surrogate", async () => {
		const result = await herdrReadAgent("a", { run: runner("", `${"e".repeat(159)}😀 뒤`, 2) });
		expect(result.ok).toBe(false);
		expect(LONE.test(result.error ?? "")).toBe(false);
		expect(result.error).toContain("e".repeat(159));
	});

	test("the process runner's stderr tail never starts on the low half of a split pair", async () => {
		const code = 'process.stderr.write("e".repeat(4000)+"\ud83d\ude00"+"x".repeat(3999)); process.exit(2)';
		const result = await realProcessRunner([testExe, "-e", code], { timeoutMs: 30_000 });
		expect(result.code).toBe(2);
		expect(LONE.test(result.stderr ?? "")).toBe(false);
		expect(result.stderr).toBe("x".repeat(3999));
	});

	test("the process runner's stdout cap never ends on the high half of a split pair", async () => {
		const code = 'process.stdout.write("y".repeat(99)+"\ud83d\ude00"+"z".repeat(50))';
		const result = await realProcessRunner([testExe, "-e", code], { timeoutMs: 30_000, stdoutCap: 100 });
		expect(result.truncated).toBe(true);
		expect(LONE.test(result.stdout)).toBe(false);
		expect(result.stdout).toBe("y".repeat(99));
	});

	// An emoji's bytes can straddle two pipe emissions; the decoder still hands the runner whole pairs.
	test("stdout below the cap keeps an emoji written across byte emissions intact", async () => {
		const code =
			'(async()=>{const w=(b)=>new Promise(r=>process.stdout.write(b,r));await w("y".repeat(99));await w(Buffer.from([0xF0,0x9F,0x98]));await new Promise(r=>setTimeout(r,80));await w(Buffer.from([0x80]));})()';
		const result = await realProcessRunner([testExe, "-e", code], { timeoutMs: 30_000, stdoutCap: 200 });
		expect(result.truncated ?? false).toBe(false);
		expect(result.stdout).toBe(`${"y".repeat(99)}😀`);
	});

	test("the stdout cap clips an emoji written across byte emissions only at the cap", async () => {
		const code =
			'(async()=>{const w=(b)=>new Promise(r=>process.stdout.write(b,r));await w("y".repeat(99));await w(Buffer.from([0xF0,0x9F,0x98]));await new Promise(r=>setTimeout(r,80));await w(Buffer.from([0x80]));await new Promise(r=>setTimeout(r,80));await w("z".repeat(50));})()';
		const result = await realProcessRunner([testExe, "-e", code], { timeoutMs: 30_000, stdoutCap: 100 });
		expect(result.truncated).toBe(true);
		expect(LONE.test(result.stdout ?? "")).toBe(false);
		expect(result.stdout).toBe("y".repeat(99));
	});

	test("a clipped pair's slot stays spent: one event or many, the capped output is identical", async () => {
		const oneEvent = 'process.stdout.write("y".repeat(99)+"\ud83d\ude00"+"z".repeat(50))';
		const manyEvents =
			'(async()=>{const w=(b)=>new Promise(r=>process.stdout.write(b,r));await w("y".repeat(99));await w("\ud83d\ude00");await new Promise(r=>setTimeout(r,80));await w("z".repeat(50));})()';
		const one = await realProcessRunner([testExe, "-e", oneEvent], { timeoutMs: 30_000, stdoutCap: 100 });
		const many = await realProcessRunner([testExe, "-e", manyEvents], { timeoutMs: 30_000, stdoutCap: 100 });
		expect(one.truncated).toBe(true);
		expect(many.truncated).toBe(true);
		expect(many.stdout).toBe(one.stdout);
		expect(many.stdout).toBe("y".repeat(99));
		expect((many.stdout ?? "").length).toBeLessThanOrEqual(100);
		expect(LONE.test(many.stdout ?? "")).toBe(false);
	});

	test("the stderr tail drops only the evicted low half of an emoji written across byte emissions", async () => {
		const code =
			'(async()=>{const w=(b)=>new Promise(r=>process.stderr.write(b,r));await w("e".repeat(4000));await w(Buffer.from([0xF0,0x9F,0x98]));await new Promise(r=>setTimeout(r,80));await w(Buffer.from([0x80]));await w("x".repeat(3999));process.exit(2);})()';
		const result = await realProcessRunner([testExe, "-e", code], { timeoutMs: 30_000 });
		expect(LONE.test(result.stderr ?? "")).toBe(false);
		expect(result.stderr).toBe("x".repeat(3999));
	});

	test("the stderr tail keeps a pair that fits whole, and later appends accumulate normally", async () => {
		const kept = await realProcessRunner(
			[testExe, "-e", 'process.stderr.write("e".repeat(3999)+"\ud83d\ude00"+"x".repeat(3998)); process.exit(2)'],
			{ timeoutMs: 30_000 },
		);
		expect(LONE.test(kept.stderr ?? "")).toBe(false);
		expect(kept.stderr).toBe(`😀${"x".repeat(3998)}`);
		const more = await realProcessRunner(
			[
				testExe,
				"-e",
				'(async()=>{const w=(b)=>new Promise(r=>process.stderr.write(b,r));await w("e".repeat(4000));await w("\ud83d\ude00");await w("x".repeat(3999));await w("x".repeat(10));process.exit(2);})()',
			],
			{ timeoutMs: 30_000 },
		);
		expect(LONE.test(more.stderr ?? "")).toBe(false);
		expect(more.stderr).toBe("x".repeat(4000));
	});
});

/** A recorder for the herdr spawns `startHerdrAgent` would make; every call fails. */
function fakeRun(calls: string[][]): ProcessRunner {
	return async (cmd) => {
		calls.push(cmd);
		return { code: 1, stdout: "", stderr: "no herdr", timedOut: false };
	};
}

function fixture(run: ProcessRunner): { deps: TaskDispatchDeps; row: TaskRow } {
	const deps = {
		workspaceDir: "/tmp/jabbu-herdr-test",
		secretsDir: "/tmp/jabbu-herdr-test/secrets",
		run,
		originKey: "discord/ch/1",
	} as unknown as TaskDispatchDeps;
	const row = {
		agent: "t-20261208-01",
		worktree: "/tmp/jabbu-herdr-test/repo",
		branch: "task/T-20261208-01",
		workerModel: null,
		host: null,
	} as unknown as TaskRow;
	return { deps, row };
}

/** The floors bytes of the fixture row, so the test can land the task exactly on the cap. */
function floorsBytes(deps: TaskDispatchDeps, row: TaskRow): number {
	return Buffer.byteLength(buildWorkerFloorsPrompt(deps.secretsDir, row, deps.promptLanguage));
}

test("a local start whose task tops the single-arg cap is refused before any herdr spawn (r67 r-lists F3)", async () => {
	const calls: string[][] = [];
	const { deps, row } = fixture(fakeRun(calls));
	const over = "x".repeat(MAX_LOCAL_ARG_BYTES); // floors push the task well past the cap
	const out = await startHerdrAgent(deps, row, over, true, undefined);
	expect(out.ok).toBe(false);
	if (!out.ok)
		expect(out.error).toBe(
			`task가 너무 깁니다(지시문 ${MAX_LOCAL_ARG_BYTES}바이트 + 워커 안내 ${floorsBytes(deps, row) + 2}바이트, 로컬 한 인자 상한 ${MAX_LOCAL_ARG_BYTES}바이트). 지시문을 줄이거나 파일로 저장하고 경로를 넘기세요`,
		);
	// No spawn at all: no workspace is created, so nothing leaks.
	expect(calls).toEqual([]);
});

test("a local start at exactly the single-arg cap proceeds to the spawn (r67 r-lists F3)", async () => {
	const calls: string[][] = [];
	const { deps, row } = fixture(fakeRun(calls));
	const atCap = "x".repeat(MAX_LOCAL_ARG_BYTES - floorsBytes(deps, row) - 2); // task is exactly the cap
	const out = await startHerdrAgent(deps, row, atCap, true, undefined);
	expect(out.ok).toBe(false);
	// The check passed: the start proceeded to its first spawn (workspace create, before any prompt).
	if (!out.ok) expect(out.error).toContain("workspace create failed");
	expect(calls[0]?.slice(0, 2)).toEqual(["herdr", "workspace"]);
	// One byte more, and the refusal fires before any spawn.
	const calls2: string[][] = [];
	const { deps: deps2, row: row2 } = fixture(fakeRun(calls2));
	const pastCap = "x".repeat(MAX_LOCAL_ARG_BYTES - floorsBytes(deps2, row2) - 2 + 1);
	expect((await startHerdrAgent(deps2, row2, pastCap, true, undefined)).ok).toBe(false);
	expect(calls2).toEqual([]);
});

test("a remote start keeps the ssh refusal, before any ssh call (r67 r-lists F3)", async () => {
	const calls: string[][] = [];
	const { deps, row } = fixture(fakeRun(calls));
	const out = await startHerdrAgent(deps, row, "x".repeat(200_000), true, { ssh: "wsl-ssh" });
	expect(out.ok).toBe(false);
	if (!out.ok) expect(out.error).toContain("ssh 상한 100000바이트");
	expect(calls).toEqual([]);
});

test("herdrPromptTooLong picks the ssh budget over ssh and the single-arg cap locally", () => {
	expect(herdrPromptTooLong("x".repeat(200_000), "wsl")).toContain("task too long for ssh");
	expect(herdrPromptTooLong("x".repeat(200_000), null)).toContain("task too long for a single argument");
	expect(herdrPromptTooLong("go", null)).toBeUndefined();
	expect(herdrPromptTooLong("go", "wsl")).toBeUndefined();
	expect(localPromptTooLong("x".repeat(MAX_LOCAL_ARG_BYTES))).toBeUndefined();
	expect(localPromptTooLong("x".repeat(MAX_LOCAL_ARG_BYTES + 1))).toContain("limit 131072");
});
