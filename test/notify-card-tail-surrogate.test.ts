import { expect, test } from "bun:test";
import { buildAgentQuestionCard } from "../src/tasks/notify";

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const row = { agent: "x", taskId: "t", branch: "b", worker: "w" } as never;
/** The code-block line a card shows for a one-line answer. */
const shown = (answer: string): string => {
	const lines = buildAgentQuestionCard(row, answer, "U1").text.split("```\n");
	return (lines[1] ?? "").split("\n")[0] ?? "";
};

test("a cut inside a surrogate pair drops only the high half", () => {
	const line = shown(`${"a".repeat(199)}😀tail`);
	expect(LONE.test(line)).toBe(false);
	expect(line).toBe("a".repeat(199));
});

test("a cut between whole code points keeps the raw 200-unit length, ZWJ sequences included", () => {
	expect(shown(`${"a".repeat(200)}b`)).toBe("a".repeat(200));
	const zwj = `${"a".repeat(198)}\u{1F468}\u200D\u{1F469}`;
	expect(shown(zwj).length).toBe(200);
	expect(shown(zwj)).toBe(zwj.slice(0, 200));
});

test("a line that fits is kept whole, emoji included", () => {
	expect(shown("짧은 답 😀")).toBe("짧은 답 😀");
});
