import { describe, expect, test } from "bun:test";
import { recallTokens } from "../src/core/recall-rank";
import { appendTurnChunk, type NoticeScanState } from "../src/omp/agy-notice";
import { normalizeIncidentError } from "../src/store/incidents";

const fresh = (): NoticeScanState => ({ text: "", lastNewline: -1, quotaScanFrom: 0, quotaLineDead: false });

const timed = (fn: () => void): number => {
	const start = performance.now();
	fn();
	return performance.now() - start;
};

describe("AC-2 linear-time scans", () => {
	test("normalizeIncidentError stays linear on long digit runs and keeps its output", () => {
		expect(normalizeIncidentError("timeout after 603s")).toBe("timeout after N");
		expect(normalizeIncidentError("timeout after 611s")).toBe("timeout after N");
		expect(normalizeIncidentError("code 42")).toBe("code 42");
		normalizeIncidentError("1".repeat(4000));
		const small = timed(() => normalizeIncidentError("1".repeat(4000)));
		const big = timed(() => normalizeIncidentError("1".repeat(64000)));
		expect(big).toBeLessThan(500);
		expect(big / Math.max(small, 0.25)).toBeLessThanOrEqual(20);
	});

	test("recallTokens stays linear on long repeated Hangul tokens", () => {
		const build = (count: number) => `${"가".repeat(1200)} `.repeat(count);
		recallTokens(build(5));
		let tokens: string[] = [];
		const big = timed(() => {
			tokens = recallTokens(build(100));
		});
		expect(big).toBeLessThan(500);
		expect(tokens).toHaveLength(1);
		const distinct = Array.from({ length: 100 }, (_, i) => `${"가".repeat(1200)}${i}`).join(" ");
		expect(recallTokens(distinct)).toHaveLength(100);
		const particle = Array.from({ length: 100 }, (_, i) => `${"나".repeat(1200)}${i}에서`).join(" ");
		expect(timed(() => recallTokens(particle))).toBeLessThan(500);
	});

	test("appendTurnChunk does not rescan an endless numeric retry line", () => {
		const state = fresh();
		appendTurnChunk(state, "API error (attempt ");
		let quota: string | undefined;
		const elapsed = timed(() => {
			for (let i = 0; i < 10000; i += 1) {
				quota ??= appendTurnChunk(state, String(i % 10)).quota;
			}
		});
		expect(quota).toBeUndefined();
		expect(elapsed).toBeLessThan(500);
		expect(state.quotaLineDead).toBe(true);
	});

	test("split notices still detect; an over-long retry detail marks the tail dead", () => {
		const state = fresh();
		expect(appendTurnChunk(state, "Working\n⚠ RESOURCE_EXHA").quota).toBeUndefined();
		expect(appendTurnChunk(state, "USTED (code 429): ").quota).toBeUndefined();
		expect(appendTurnChunk(state, "Resource has been exhausted").quota).toBe(
			"RESOURCE_EXHAUSTED (code 429): Resource has been exhausted",
		);

		const long = fresh();
		appendTurnChunk(long, "API error (attempt ");
		expect(long.quotaLineDead).toBe(false);
		const result = appendTurnChunk(long, "1".repeat(200));
		expect(result.quota).toBeUndefined();
		expect(long.quotaLineDead).toBe(true);
		expect(result.shown).toBe(long.text);
	});
});
