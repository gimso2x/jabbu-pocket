import { describe, expect, test } from "bun:test";
import { classifyFailure } from "../src/core/failure-kind";
import {
	AGY_PROMPT_REJECTED_HEAD,
	CLOAK_RULES,
	cloakAgyText,
	formatPromptRejectedError,
	hasAgyFingerprint,
	isExplicitQuotaDetail,
	isPromptFingerprintRejection,
} from "../src/omp/agy-cloak";
import { appendTurnChunk, quotaRetryNotice, resetTurnText } from "../src/omp/agy-notice";
import { createPendingTurn } from "../src/omp/agy-switch";

describe("agy-cloak & notice detection", () => {
	test("rewrites all 15 known fingerprint phrases so none remain afterward", () => {
		expect(CLOAK_RULES).toHaveLength(15);
		for (const rule of CLOAK_RULES) {
			expect(hasAgyFingerprint(rule.phrase)).toBe(true);
			const once = cloakAgyText(rule.phrase);
			expect(once.matched).toContain(rule.id);
			expect(once.text).not.toBe(rule.phrase);
			expect(hasAgyFingerprint(once.text)).toBe(false);
			// Idempotence: a second pass leaves the cloaked text untouched.
			expect(cloakAgyText(once.text)).toEqual({ text: once.text, matched: [] });
		}
	});

	test("folds invisible characters, casing, and whitespace while keeping surrounding text byte-identical", () => {
		const prefix = "머리말 한글 원문 🚀\n";
		const suffix = "\n꼬리말 `code()` 그대로 유지";
		const triggered = "For FULL  docs\u200b +\nJSON\ufeff schema\u00ad before\u200f FIRST   use";
		const result = cloakAgyText(`${prefix}${triggered}${suffix}`);
		expect(result.matched).toEqual(["omp-tool-docs"]);
		expect(result.text.startsWith(prefix)).toBe(true);
		expect(result.text.endsWith(suffix)).toBe(true);
		expect(result.text).toContain("For FULL  docs and JSON schemas before FIRST   use");
		expect(hasAgyFingerprint(result.text)).toBe(false);
	});

	test("leaves clean text byte-identical with no matched rule ids", () => {
		const clean = "에이전트 작업 규칙: 워크트리에서 작업하고 검증을 실행합니다.";
		expect(hasAgyFingerprint(clean)).toBe(false);
		expect(cloakAgyText(clean)).toEqual({ text: clean, matched: [] });
	});

	test("separates bare fingerprint 429 from explicit quota exhaustion", () => {
		expect(isExplicitQuotaDetail("RESOURCE_EXHAUSTED (code 429): Resource has been exhausted")).toBe(false);
		expect(isExplicitQuotaDetail("Individual quota reached. Resets in 2h30m.")).toBe(true);
		expect(isExplicitQuotaDetail("Antigravity quota exceeded. Resets at 2026-12-02T15:00:00Z")).toBe(true);

		expect(isPromptFingerprintRejection("RESOURCE_EXHAUSTED (code 429): Resource has been exhausted", true)).toBe(true);
		expect(isPromptFingerprintRejection("RESOURCE_EXHAUSTED (code 429): Resource has been exhausted", false)).toBe(
			false,
		);
		expect(isPromptFingerprintRejection("Individual quota reached. Resets in 2h30m.", true)).toBe(false);
		expect(isPromptFingerprintRejection("quota exceeded", true)).toBe(false);
	});

	test("classifyFailure keeps fingerprint rejection out of provider_limit", () => {
		const err = formatPromptRejectedError("RESOURCE_EXHAUSTED (code 429): Resource has been exhausted");
		expect(err.startsWith(AGY_PROMPT_REJECTED_HEAD)).toBe(true);
		expect(classifyFailure(err)).toEqual({ kind: "unknown" });
		expect(
			classifyFailure("agy rate limited (429): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted").kind,
		).toBe("provider_limit");
	});

	test("detects split ⚠ RESOURCE_EXHAUSTED (code 429) banners while ignoring prose, fences, and indented lines", () => {
		expect(quotaRetryNotice("RESOURCE_EXHAUSTED (code 429): plain line without warning")).toBeUndefined();
		expect(quotaRetryNotice("```\n⚠ RESOURCE_EXHAUSTED (code 429): fenced\n```")).toBeUndefined();
		expect(quotaRetryNotice("    ⚠ RESOURCE_EXHAUSTED (code 429): indented")).toBeUndefined();
		expect(quotaRetryNotice("⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted")).toBe(
			"RESOURCE_EXHAUSTED (code 429): Resource has been exhausted",
		);

		const state = createPendingTurn("op-1", "hi");
		resetTurnText(state);
		expect(appendTurnChunk(state, "Working\n⚠ RESOURCE_EXHA")).toEqual({ shown: "Working\n" });
		expect(appendTurnChunk(state, "USTED (code 429): ")).toEqual({ shown: "Working\n" });
		expect(appendTurnChunk(state, "Resource has been exhausted")).toEqual({
			quota: "RESOURCE_EXHAUSTED (code 429): Resource has been exhausted",
			shown: "Working\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted",
		});

		const plain = createPendingTurn("op-2", "hi");
		resetTurnText(plain);
		expect(appendTurnChunk(plain, "RESOURCE_EXHA")).toEqual({ shown: "RESOURCE_EXHA" });
	});
});
