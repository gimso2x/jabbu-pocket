import { describe, expect, test } from "bun:test";
import { FunctionalReadiness, READINESS_FAILURE_THRESHOLD, READINESS_WINDOW_MS } from "../src/ops/functional-readiness";

const T0 = 1_000_000;

describe("FunctionalReadiness", () => {
	test("stays healthy below the threshold and degrades on the third failure in the window", () => {
		const readiness = new FunctionalReadiness();
		readiness.recordFailure("delivery_sweep", "database is locked", T0);
		readiness.recordFailure("delivery_sweep", "database is locked", T0 + 60_000);
		expect(readiness.report(T0 + 120_000)).toBeUndefined();
		readiness.recordFailure("delivery_sweep", "disk I/O error", T0 + 120_000);
		const report = readiness.report(T0 + 120_001);
		expect(report?.windowMs).toBe(READINESS_WINDOW_MS);
		expect(report?.features).toHaveLength(1);
		expect(report?.features[0]).toEqual({
			feature: "delivery_sweep",
			failures: READINESS_FAILURE_THRESHOLD,
			firstAt: T0,
			lastAt: T0 + 120_000,
			lastCause: "disk I/O error",
		});
	});

	test("heals on its own once the window drains past the boundary", () => {
		const readiness = new FunctionalReadiness();
		for (let i = 0; i < READINESS_FAILURE_THRESHOLD; i++) readiness.recordFailure("pending_sweep", "locked", T0 + i);
		expect(readiness.degraded("pending_sweep", T0 + READINESS_WINDOW_MS - 1)).toBe(true);
		expect(readiness.degraded("pending_sweep", T0 + READINESS_WINDOW_MS)).toBe(false);
		expect(readiness.report(T0 + READINESS_WINDOW_MS)).toBeUndefined();
	});

	test("a failure that left the window stops counting toward the verdict", () => {
		const readiness = new FunctionalReadiness();
		readiness.recordFailure("sweep_stalls", "old", T0);
		readiness.recordFailure("sweep_stalls", "old", T0 + READINESS_WINDOW_MS + 1);
		readiness.recordFailure("sweep_stalls", "old", T0 + READINESS_WINDOW_MS + 2);
		expect(readiness.degraded("sweep_stalls", T0 + READINESS_WINDOW_MS + 2)).toBe(false);
		readiness.recordFailure("sweep_stalls", "new", T0 + READINESS_WINDOW_MS + 3);
		expect(readiness.report(T0 + READINESS_WINDOW_MS + 3)?.features[0]?.failures).toBe(3);
		expect(readiness.report(T0 + READINESS_WINDOW_MS + 3)?.features[0]?.lastCause).toBe("new");
	});

	test("features are judged independently and reported sorted", () => {
		const readiness = new FunctionalReadiness();
		for (let i = 0; i < 3; i++) readiness.recordFailure("quota_poll", "429", T0 + i);
		readiness.recordFailure("pump", "no adapter", T0);
		expect(readiness.report(T0 + 1)?.features.map((feature) => feature.feature)).toEqual(["quota_poll"]);
		readiness.recordFailure("quota_poll", "429", T0 + 1);
		readiness.recordFailure("quota_poll", "429", T0 + 1);
		expect(readiness.report(T0 + 1)?.features.find((feature) => feature.feature === "quota_poll")?.failures).toBe(5);
	});
});
