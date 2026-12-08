import { describe, expect, test } from "bun:test";
import { oneLineText } from "../src/dashboard/trace-transcript";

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
