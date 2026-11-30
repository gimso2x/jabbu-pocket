import { describe, expect, test } from "bun:test";
import { herdrReadAgent, type ProcessRunner, runOmpPrint } from "../src/dispatch/omp";

const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const runner =
	(stdout: string, stderr: string, code: number): ProcessRunner =>
	async () => ({ stdout, stderr, code, timedOut: false });

const base = { task: "t", cwd: "/tmp", systemPromptAppendix: "", ompBin: "omp" };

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

	test("herdr failure detail is cut at 160 without a lone surrogate", async () => {
		const result = await herdrReadAgent("a", { run: runner("", `${"e".repeat(159)}😀 뒤`, 2) });
		expect(result.ok).toBe(false);
		expect(LONE.test(result.error ?? "")).toBe(false);
		expect(result.error).toContain("e".repeat(159));
	});
});
