import { describe, expect, test } from "bun:test";
import { evaluateStructuralBudget, type StructuralBudget } from "../scripts/check-structural-perf";
import { analyzeWindowSlope, evaluateSoakSamples, type SoakWindowSample } from "../scripts/soak";

describe("structural-perf budget evaluator", () => {
	const budget: StructuralBudget = {
		version: 1,
		notes: [],
		counters: {
			writes: { min: 1, max: 6, description: "db writes" },
			reread: { max: 0, description: "unchanged reread" },
		},
	};

	test("passes within bounds and catches max, probe-floor, and missing violations", () => {
		expect(evaluateStructuralBudget({ writes: 6, reread: 0 }, budget)).toEqual([]);
		expect(evaluateStructuralBudget({ writes: 0, reread: 10 }, budget)).toEqual([
			"writes: 0 < 탐침 하한 1 (측정이 실제로 돌지 않음)",
			"reread: 10 > 상한 0",
		]);
		expect(evaluateStructuralBudget({ writes: 3 }, budget)).toEqual(["reread: 측정값 없음"]);
	});
});

describe("soak window-slope leak evaluator", () => {
	const makeSample = (window: number, openFds: number, activeResources = 0, activeInbound = 0): SoakWindowSample => ({
		window,
		cyclesCompleted: window * 10,
		openFds,
		activeResources,
		activeInbound,
		activeDeliveries: 0,
	});

	test("ignores initial warmup jump when post-warmup windows stay flat", () => {
		const samples = [makeSample(1, 10), makeSample(2, 22), makeSample(3, 22), makeSample(4, 22), makeSample(5, 22)];
		expect(analyzeWindowSlope([10, 22, 22, 22, 22]).postWarmupDelta).toBe(0);
		expect(evaluateSoakSamples(samples)).toEqual([]);
	});

	test("fails on sustained FD growth or non-zero quiescent gauges", () => {
		const leaky = [makeSample(1, 10), makeSample(2, 12), makeSample(3, 18), makeSample(4, 24, 0, 1)];
		const failures = evaluateSoakSamples(leaky);
		expect(failures.some((line) => line.includes("미결 inbound"))).toBe(true);
		expect(failures.some((line) => line.includes("openFds 최대 구간 증가"))).toBe(true);
		expect(failures.some((line) => line.includes("openFds 워밍업 이후 순증"))).toBe(true);
	});
});
