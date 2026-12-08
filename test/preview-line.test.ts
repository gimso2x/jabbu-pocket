import { describe, expect, test } from "bun:test";
import { PREVIEW_CHARS, previewLine, previewMemo } from "../src/core/preview-line";

describe("previewLine: the cap counts code points", () => {
	test.each([
		["ascii", "a"],
		["hangul", "가"],
		["an astral emoji (two UTF-16 units)", "😀"],
	])("%s: a line at the cap stays whole, one past it keeps cap - 1 and an ellipsis", (_label, unit) => {
		expect(previewLine(unit.repeat(PREVIEW_CHARS))).toBe(unit.repeat(PREVIEW_CHARS));
		expect(previewLine(unit.repeat(PREVIEW_CHARS + 1))).toBe(`${unit.repeat(PREVIEW_CHARS - 1)}…`);
		expect(previewLine(unit.repeat(5_000))).toBe(`${unit.repeat(PREVIEW_CHARS - 1)}…`);
		expect(previewLine(unit.repeat(3), undefined, 2)).toBe(`${unit}…`);
	});

	test("previewMemo gives previewLine's line, also for a text asked twice", () => {
		const memo = previewMemo();
		for (const text of ["짧은 요청", `**굵게** ${"긴 요청 ".repeat(200)}`, "짧은 요청"])
			expect(memo(text)).toBe(previewLine(text));
	});
});
