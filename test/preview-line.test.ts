import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { PREVIEW_CHARS, previewLine, previewMemo } from "../src/core/preview-line";
import * as redactModule from "../src/redact";
import { clearSecretIndex, indexSecretValue, REDACTED } from "../src/redact";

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

describe("previewMemo across builds", () => {
	const SECRET = "TEST-secret-value-0123456789"; // 28 chars, no token shape: only the secret index can mask it
	const ask = `다음 값을 쓰세요 ${SECRET} 끝`;
	afterEach(() => clearSecretIndex());

	test("a text asked in a later build is made once while the secret index is the same", () => {
		const spy = spyOn(redactModule, "redact");
		try {
			const first = previewMemo()("빌드를 넘겨 다시 나오는 요청");
			const second = previewMemo()("빌드를 넘겨 다시 나오는 요청");
			expect(second).toBe(first);
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			spy.mockRestore();
		}
	});

	test("a secret indexed after a line was memoized masks that line the next time it is asked", () => {
		expect(previewMemo()(ask)).toContain(SECRET);
		expect(indexSecretValue(SECRET)).toBe(true);
		const masked = previewMemo()(ask);
		expect(masked).not.toContain(SECRET);
		expect(masked).toContain(REDACTED);
		expect(masked).toBe(previewLine(ask));
	});

	test("clearing the index shows the line unmasked again, never the old masked one", () => {
		indexSecretValue(SECRET);
		expect(previewMemo()(ask)).toContain(REDACTED);
		clearSecretIndex();
		expect(previewMemo()(ask)).toBe(previewLine(ask));
		expect(previewMemo()(ask)).toContain(SECRET);
	});

	test("more texts than the memo keeps still come back as previewLine's lines", () => {
		const memo = previewMemo();
		const texts = Array.from({ length: 1_500 }, (_, n) => `요청 ${n}`);
		for (const text of [...texts, ...texts.slice(0, 50)]) expect(memo(text)).toBe(previewLine(text));
	});
});
