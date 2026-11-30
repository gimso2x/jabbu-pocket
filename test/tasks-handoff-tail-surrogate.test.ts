import { describe, expect, test } from "bun:test";
import { buildHandoffBrief } from "../src/tasks/handoff";

const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const brief = (progress: string) =>
	buildHandoffBrief({ from: "a", to: "b", specPath: "/s", progress, screen: undefined });

describe("the handoff brief's PROGRESS tail never starts on half an emoji", () => {
	test("the 6000-char tail drops only the orphaned low half of a split pair", () => {
		const text = brief(`${"p".repeat(6000)}😀${"q".repeat(5999)}`);
		expect(LONE.test(text)).toBe(false);
		expect(text).toContain(`…${"q".repeat(5999)}`);
	});

	test("a pair that fits whole in the tail is kept", () => {
		const text = brief(`${"p".repeat(5999)}😀${"q".repeat(5998)}`);
		expect(LONE.test(text)).toBe(false);
		expect(text).toContain(`…😀${"q".repeat(5998)}`);
	});

	test("a short progress passes through untouched", () => {
		expect(brief("짧은 진행 😀")).toContain("짧은 진행 😀");
	});
});
