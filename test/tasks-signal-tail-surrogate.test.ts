import { describe, expect, test } from "bun:test";
import { signalTail } from "../src/tasks/signal-eval";

const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe("signalTail (the tail shown in Korean check verdicts) never starts on half an emoji", () => {
	test("the last-80 cut drops only the orphaned low half of a split pair", () => {
		const cut = signalTail(`${"a".repeat(80)}😀${"b".repeat(79)}`);
		expect(LONE.test(cut)).toBe(false);
		expect(cut).toBe(`…${"b".repeat(79)}`);
	});

	test("a pair that fits whole in the tail is kept", () => {
		const kept = signalTail(`${"a".repeat(81)}😀${"b".repeat(78)}`);
		expect(LONE.test(kept)).toBe(false);
		expect(kept).toBe(`…😀${"b".repeat(78)}`);
	});

	test("short text passes through untouched", () => {
		expect(signalTail("짧은 출력 😀")).toBe("짧은 출력 😀");
	});
});
