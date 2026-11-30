import { describe, expect, test } from "bun:test";
import { oneLine } from "../src/wiki/notes";

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe("wiki note oneLine", () => {
	test("a cap between the halves of an emoji drops the whole emoji and keeps the ellipsis inside the cap", () => {
		expect(oneLine(`${"a".repeat(8)}😀tail`, 10)).toBe(`${"a".repeat(8)}…`);
		expect(oneLine(`${"a".repeat(7)}😀tail`, 10)).toBe(`${"a".repeat(7)}😀…`);
		expect(oneLine(`${"a".repeat(8)}😀`, 10)).toBe(`${"a".repeat(8)}😀`);
	});

	test("every cap over emoji text leaves valid UTF-16 within the cap, and other text is cut as before", () => {
		for (const text of ["😀".repeat(30), `가${"😀".repeat(30)}`, "a😀".repeat(30)]) {
			for (let max = 1; max <= 40; max++) {
				const out = oneLine(text, max);
				expect(LONE_SURROGATE.test(out)).toBe(false);
				expect(out.length).toBeLessThanOrEqual(max);
			}
		}
		for (let max = 1; max <= 12; max++) {
			const text = "가나다라마바사아자차카타".repeat(2);
			expect(oneLine(text, max)).toBe(text.length > max ? `${text.slice(0, max - 1)}…` : text);
		}
		expect(oneLine("abcdef", 0)).toBe("abcde…");
		expect(oneLine("  a \n\t b  ", 50)).toBe("a b");
	});
});
