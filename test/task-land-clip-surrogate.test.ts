import { expect, test } from "bun:test";
import { clip } from "../src/tasks/land";

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test("a reason cut inside a surrogate pair drops only the high half", () => {
	const out = clip(`${"a".repeat(299)}😀 tail`);
	expect(LONE.test(out)).toBe(false);
	expect(out).toBe("a".repeat(299));
});

test("other cuts keep the raw 300-unit length, and short reasons are untouched", () => {
	expect(clip(`${"a".repeat(300)}b`)).toBe("a".repeat(300));
	expect(clip("  git  fetch\n실패 😀 ")).toBe("git fetch 실패 😀");
	const joined = `${"a".repeat(298)}\u{1F468}\u200D\u{1F469}`;
	expect(clip(joined)).toBe(joined.slice(0, 300));
});
