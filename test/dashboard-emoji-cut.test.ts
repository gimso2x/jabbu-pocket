import { describe, expect, test } from "bun:test";
import { message } from "../src/dashboard/section";
import { cleanError } from "../src/dashboard/section-cache";
import { oneLineText } from "../src/dashboard/trace-transcript";

describe("dashboard-emoji-cut", () => {
	const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

	describe("dashboard one-line cut", () => {
		test("a cut that lands inside an emoji does not leave a lone surrogate", () => {
			const out = oneLineText(`${"a".repeat(98)}😀 tail`, 100) ?? "";
			expect(LONE.test(out)).toBe(false);
			expect(out.endsWith("…")).toBe(true);
		});
		test("plain long text keeps the length rule", () => {
			expect(oneLineText("b".repeat(150), 100)).toBe(`${"b".repeat(99)}…`);
		});
	});
});

describe("dashboard-error-cut", () => {
	const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

	test("a card error cut that lands inside an emoji drops the whole emoji, not half of it", () => {
		expect(cleanError(`${"x".repeat(199)}😀tail`)).not.toMatch(LONE);
	});
});

describe("dashboard-error-cut2", () => {
	const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

	test("a section error cut that lands inside an emoji drops the whole emoji, not half of it", () => {
		expect(message(new Error(`${"x".repeat(199)}😀tail`))).not.toMatch(LONE);
	});
});
