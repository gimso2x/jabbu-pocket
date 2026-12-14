import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateStructuralBudget, type StructuralBudget } from "../scripts/check-structural-perf";
import { analyzeWindowSlope, evaluateSoakSamples, type SoakWindowSample } from "../scripts/soak";
import { QuotaRecoveryTracker } from "../src/ops/quota-recovery";
import { loadJsonFileState, loadJsonTextState } from "../src/ops/state-load";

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

describe("3-way conservative state loader", () => {
	test("distinguishes missing, ok, corrupt JSON, unexpected shape, and IO errors", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-state-load-"));
		try {
			const parseObj = (v: unknown) => (typeof v === "object" && v !== null && "ok" in v ? v : undefined);
			expect(loadJsonFileState(join(dir, "none.json"), parseObj)).toEqual({ kind: "missing" });

			const validPath = join(dir, "ok.json");
			writeFileSync(validPath, JSON.stringify({ ok: true }));
			expect(loadJsonFileState(validPath, parseObj)).toEqual({ kind: "ok", value: { ok: true } });

			const badJson = join(dir, "bad.json");
			writeFileSync(badJson, "{broken");
			expect(loadJsonFileState(badJson, parseObj).kind).toBe("unreadable");

			const subDir = join(dir, "dir-as-file");
			mkdirSync(subDir);
			const ioRes = loadJsonFileState(subDir, parseObj);
			expect(ioRes.kind === "unreadable" && ioRes.reason === "io").toBe(true);

			expect(loadJsonTextState(undefined, parseObj)).toEqual({ kind: "missing" });
			const shapeRes = loadJsonTextState("{}", parseObj);
			expect(shapeRes.kind === "unreadable" && shapeRes.reason === "corrupt").toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("QuotaRecoveryTracker fails closed on corrupt cursor and starts empty on missing", () => {
		const now = Date.UTC(2026, 11, 14, 0, 0, 0);
		const tracker = new QuotaRecoveryTracker();
		expect(tracker.restore(undefined, now)).toEqual({ kind: "missing" });
		expect(tracker.hasHolds).toBe(false);

		const corrupt = tracker.restore("{corrupt", now);
		expect(corrupt.kind).toBe("unreadable");
		expect(tracker.hasHolds).toBe(true);
		expect(tracker.holdForProvider("anthropic", now, undefined, "discord/dm/1")?.provider).toBe("*");
	});
});
