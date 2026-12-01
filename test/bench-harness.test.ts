import { describe, expect, test } from "bun:test";
import { percentile } from "../scripts/bench/harness-stats";

const FIELDS = ["rssMb", "cpuPct", "statusP50Ms", "statusP95Ms", "dispatchP50Ms", "dispatchP95Ms"] as const;

describe("bench harness", () => {
	test("--seconds 3 prints one JSON line whose measurements are all finite numbers", async () => {
		const proc = Bun.spawn(["bun", "run", "bench", "--", "--seconds", "3"], { stdout: "pipe", stderr: "ignore" });
		const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		expect(code).toBe(0);
		const lines = stdout.trimEnd().split("\n");
		expect(lines).toHaveLength(1);
		const result = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
		for (const field of FIELDS) {
			expect(typeof result[field], field).toBe("number");
			expect(Number.isFinite(result[field]), field).toBe(true);
		}
		expect(result.rssMb as number).toBeGreaterThan(0);
		expect(result.seconds).toBe(3);
		expect(result.statusSamples).toBeGreaterThan(0);
		expect(result.dispatchSamples).toBe(20);
	}, 15_000);

	test("percentile picks the nearest rank of a sorted copy", () => {
		expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
		expect(percentile([5, 1, 3, 2, 4], 95)).toBe(5);
		expect(percentile([7], 95)).toBe(7);
		expect(percentile([], 50)).toBe(0);
	});
});
