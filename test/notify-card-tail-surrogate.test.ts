import { expect, test } from "bun:test";
import { buildAgentQuestionCard } from "../src/tasks/notify";

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const row = { agent: "x", taskId: "t", branch: "b", worker: "w" } as never;

test("a card's code-block line cut at 200 never leaves half an emoji", () => {
	const card = buildAgentQuestionCard(row, `${"a".repeat(199)}😀tail`, "U1");
	expect(LONE.test(card.text)).toBe(false);
	expect(card.text).toContain("a".repeat(199));
});

test("a line that fits is kept whole, emoji included", () => {
	const card = buildAgentQuestionCard(row, "짧은 답 😀", "U1");
	expect(card.text).toContain("짧은 답 😀");
});
