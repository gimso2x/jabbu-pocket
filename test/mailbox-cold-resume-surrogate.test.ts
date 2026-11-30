import { describe, expect, test } from "bun:test";
import { coldResumeContextBlock } from "../src/core/mailbox-cold-resume";

const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const blockOf = (question: string, answer: string): string => {
	const store = {
		listOriginExchanges: () => [{ question, answer, askedAt: 1_000, answeredAt: 2_000 }],
	};
	const block = coldResumeContextBlock(
		{ store, originKey: "discord:chan:1" } as never,
		{ id: 1 } as never,
		{ previousEpoch: 1, previousFile: undefined } as never,
	);
	if (block === null) throw new Error("expected a block");
	return block;
};

describe("cold-resume exchange preview", () => {
	test("a cut that lands inside an emoji does not leave a lone surrogate in the prompt block", () => {
		const block = blockOf(`${"a".repeat(999)}😀 뒤`, `${"b".repeat(999)}😀 뒤`);
		expect(LONE.test(block)).toBe(false);
		expect(new TextDecoder().decode(new TextEncoder().encode(block))).toBe(block);
	});

	test("the length rule is unchanged: 1000 characters kept, emoji kept whole when it fits", () => {
		const fits = blockOf(`${"a".repeat(998)}😀 뒤`, "ok");
		expect(fits).toContain(`${"a".repeat(998)}😀`);
		expect(fits).not.toContain("뒤");
		const plain = blockOf("c".repeat(1500), "ok");
		expect(plain).toContain("c".repeat(1000));
		expect(plain).not.toContain("c".repeat(1001));
	});
});
