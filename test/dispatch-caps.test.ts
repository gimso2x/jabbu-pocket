import { describe, expect, test } from "bun:test";
import { realProcessRunner, runOmpPrint } from "../src/dispatch/omp";
import type { ProcessRunner } from "../src/omp/process-runner-types";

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

	test("runOmpPrint with stdoutMode=head-tail passes head-tail to the runner and keeps trailing verdicts", async () => {
		const seenOpts: Array<{ stdoutMode?: string; stdoutCap?: number }> = [];
		const result = await runOmpPrint({
			...base,
			maxChars: 120,
			stdoutMode: "head-tail",
			run: async (_cmd, opts) => {
				seenOpts.push({ stdoutMode: opts.stdoutMode, stdoutCap: opts.stdoutCap });
				return {
					code: 0,
					stdout: `START\n${"m".repeat(500)}\n😀${"n".repeat(10)}VERDICT: CLEAR`,
					timedOut: false,
				};
			},
		});
		expect(seenOpts).toEqual([{ stdoutMode: "head-tail", stdoutCap: 64_000 }]);
		expect(result.output.length).toBeLessThanOrEqual(120);
		expect(LONE.test(result.output)).toBe(false);
		expect(result.output.startsWith("START\n")).toBe(true);
		expect(result.output.endsWith("VERDICT: CLEAR")).toBe(true);
	});
});
