import { describe, expect, test } from "bun:test";
import { failedCommandDetail } from "../src/tasks/signal-eval";

describe("failedCommandDetail names the failed bun tests before the summary tail", () => {
	test("without (fail) lines the verdict is the exit code and the tail", () => {
		expect(failedCommandDetail(1, "boom")).toBe("exit 1: boom");
		expect(failedCommandDetail(2, "")).toBe("exit 2: (출력 없음)");
	});

	test("(fail) names come first, their timing dropped, duplicates once", () => {
		const output = [
			"test/init.test.ts:",
			"(fail) init > a slow case [5001.23ms]",
			"(fail) lanes > pause",
			"(fail) init > a slow case [5002.00ms]",
			" 7279 pass",
			" 2 fail",
		].join("\n");
		const [names, tail] = failedCommandDetail(1, output).split(" | ");
		expect(names).toBe("exit 1: (fail) init > a slow case; (fail) lanes > pause");
		expect(tail?.endsWith("7279 pass 2 fail")).toBe(true);
	});

	test("past three names the rest is counted", () => {
		const output = ["a", "b", "c", "d", "e"].map((name) => `(fail) ${name}`).join("\n");
		expect(failedCommandDetail(1, output).split(" | ")[0]).toBe("exit 1: (fail) a; (fail) b; (fail) c; 외 2건");
	});
});
