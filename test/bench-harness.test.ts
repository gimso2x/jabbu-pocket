import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { parseProcStat } from "../scripts/bench/dashboard-idle";
import { renderReport } from "../scripts/bench/harness-report";
import { percentile } from "../scripts/bench/harness-stats";

describe("bench-harness", () => {
	const FIELDS = ["rssMb", "cpuPct", "statusP50Ms", "statusP95Ms", "dispatchP50Ms", "dispatchP95Ms"] as const;

	describe("bench harness", () => {
		test("--seconds 1 prints one JSON line whose measurements are all finite numbers", async () => {
			const proc = Bun.spawn(["bun", "run", "bench", "--", "--seconds", "1"], { stdout: "pipe", stderr: "ignore" });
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
			expect(result.seconds).toBe(1);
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
});

describe("bench-harness-report", () => {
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
});

describe("bench-dashboard-idle", () => {
	const SCRIPT = join(resolve(import.meta.dir, ".."), "scripts", "bench", "dashboard-idle.ts");

	test("AC-A1: a short run prints one JSON line whose tick fields are finite and total adds up", async () => {
		const child = Bun.spawn([process.execPath, SCRIPT, "--seconds", "1", "--warmup", "2"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		// A hung run is killed, which ends the reads below; this is a bound, not a pause.
		// sleep-ok: kill bound of a hung child, not a wait for a state
		const timer = setTimeout(() => child.kill("SIGKILL"), 14_000);
		const [out, err, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		clearTimeout(timer);
		expect(err).toBe("");
		expect(code).toBe(0);
		const lines = out.trim().split("\n");
		expect(lines).toHaveLength(1);
		const result = JSON.parse(lines[0] as string) as Record<string, number>;
		for (const field of ["selfTicks", "childTicks", "totalTicks", "rssMb"]) {
			expect(Number.isFinite(result[field])).toBe(true);
		}
		expect(result.totalTicks).toBe((result.selfTicks as number) + (result.childTicks as number));
	}, 15_000);

	test("/proc stat: own and waited-for-children ticks are read after the name field, which may hold spaces and brackets", () => {
		const stat = "42 (bun (dash) x) S 1 2 3 4 5 6 7 8 9 10 111 22 33 4 20 0 1 0 100 1 2";
		expect(parseProcStat(stat)).toEqual({ self: 133, children: 37 });
	});
});
