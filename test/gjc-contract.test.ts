import { describe, expect, test } from "bun:test";
import {
	isGjcVersionSupported,
	isRebindableCode,
	isSessionGoneCode,
	isVerifiedGjcVersion,
	parseGjcVersion,
} from "../src/omp/gjc-contract";

describe("gjc contract", () => {
	test("parseGjcVersion reads the semver out of --version output and refuses text without one", () => {
		expect(parseGjcVersion("gjc/0.17.5")).toBe("0.17.5");
		expect(parseGjcVersion("gjc v0.18.2\n")).toBe("0.18.2");
		expect(parseGjcVersion("command not found")).toBeUndefined();
	});

	test("isGjcVersionSupported compares against 0.17.5 field by field", () => {
		expect(isGjcVersionSupported("0.15.3")).toBe(false);
		expect(isGjcVersionSupported("0.17.4")).toBe(false);
		expect(isGjcVersionSupported("0.17.5")).toBe(true);
		expect(isGjcVersionSupported("0.18.0")).toBe(true);
		expect(isGjcVersionSupported("1.0.0")).toBe(true);
		expect(isGjcVersionSupported("garbage")).toBe(false);
	});

	test("isVerifiedGjcVersion accepts any patch of the verified minor and nothing newer", () => {
		expect(isVerifiedGjcVersion("0.18.9")).toBe(true);
		expect(isVerifiedGjcVersion("0.17.5")).toBe(true);
		expect(isVerifiedGjcVersion("0.19.0")).toBe(false);
		expect(isVerifiedGjcVersion("1.0.0")).toBe(false);
		expect(isVerifiedGjcVersion("garbage")).toBe(false);
	});

	test("error codes classify by code, never by message", () => {
		for (const code of ["session_unavailable", "endpoint_stale", "not_found"])
			expect(isSessionGoneCode(code)).toBe(true);
		for (const code of [
			"resource_gone",
			"spawn_failed",
			"terminal_uncertain",
			"managed_append_identity_mismatch",
			"resume_unusable",
			"idempotency_conflict",
		])
			expect(isRebindableCode(code)).toBe(true);
		expect(isRebindableCode("endpoint_stale")).toBe(false);
		expect(isSessionGoneCode("spawn_failed")).toBe(false);
		expect(isSessionGoneCode(undefined)).toBe(false);
		expect(isRebindableCode("session is gone")).toBe(false);
	});
});
