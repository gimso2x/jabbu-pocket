import { describe, expect, test } from "bun:test";
import { renderReport } from "../scripts/bench/harness-report";

const base = { rssMb: 100, cpuPct: 2, statusP50Ms: 5, statusP95Ms: 8, dispatchP50Ms: 0, dispatchP95Ms: 4 };

describe("bench report", () => {
	test("one table row per metric with the relative change, n/a when main is 0", () => {
		const table = renderReport({ ...base, rssMb: 110, dispatchP50Ms: 3 }, base)
			.trimEnd()
			.split("\n");
		expect(table).toHaveLength(10);
		expect(table[2]).toBe("| idle RSS (MB) | 100 | 110 | 10% |");
		expect(table[3]).toBe("| idle CPU (%) | 2 | 2 | 0% |");
		expect(table[6]).toBe("| inbound→prompt p50 (ms) | 0 | 3 | n/a |");
		expect(table[9]).toBe("verdict: within budget (idle 1.5x, latency 2x of main)");
	});

	test("the verdict names each metric over its budget multiple, and a metric main measured as 0 is never over", () => {
		const report = renderReport({ ...base, rssMb: 151, statusP95Ms: 16, dispatchP50Ms: 9, dispatchP95Ms: 9 }, base);
		expect(report.trimEnd().split("\n").at(-1)).toBe(
			"verdict: over budget: idle RSS (MB) 1.51x (budget 1.5x), inbound→prompt p95 (ms) 2.25x (budget 2x)",
		);
	});

	test("without a main result the table lists the PR values only", () => {
		const table = renderReport(base).trimEnd().split("\n");
		expect(table[0]).toBe("| metric | PR |");
		expect(table[2]).toBe("| idle RSS (MB) | 100 |");
		expect(table).toHaveLength(9);
	});
});
