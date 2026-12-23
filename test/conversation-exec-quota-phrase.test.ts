import { describe, expect, test } from "bun:test";
import { DEFAULT_QUOTA_BLOCK_MS, parseResetDurationMs, QUOTA_RESET_BUFFER_MS } from "../src/omp/agy-quota";
import { cpuNow } from "./helpers/cpu-time";

describe("quota reset phrase parsing", () => {
	test("a long digit run without a unit is scanned in linear time", () => {
		const digits = "1".repeat(32_000);
		for (const detail of [`Resets in ${digits}${digits}`, `Resets in ${digits}${" ".repeat(32_000)}x`]) {
			const started = cpuNow();
			const ms = parseResetDurationMs(detail);
			expect(cpuNow() - started).toBeLessThan(500);
			expect(ms).toBe(DEFAULT_QUOTA_BLOCK_MS + QUOTA_RESET_BUFFER_MS);
		}
	});

	test("ordinary phrases keep their value, also late in a long text", () => {
		expect(parseResetDurationMs("Resets in 2h30m")).toBe(9_000_000 + QUOTA_RESET_BUFFER_MS);
		expect(parseResetDurationMs("Resets in 1.5h")).toBe(5_400_000 + QUOTA_RESET_BUFFER_MS);
		expect(parseResetDurationMs("Resets in 45m 10s")).toBe(2_710_000 + QUOTA_RESET_BUFFER_MS);
		expect(parseResetDurationMs("Resets in 1 2 h")).toBe(7_200_000 + QUOTA_RESET_BUFFER_MS);
		expect(parseResetDurationMs(`${"quota ".repeat(20_000)}Resets in 30s`)).toBe(30_000 + QUOTA_RESET_BUFFER_MS);
	});
});
