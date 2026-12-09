import { expect, test } from "bun:test";
import { continuePrompt } from "../src/ops/recovery-restart-cut";

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const quoted = (approval: string): string =>
	/직전 승인 카드\((.*)\)는 취소됐습니다/.exec(continuePrompt(approval, []))?.[1] ?? "";

test("the cancelled approval card is cut at 120 units without leaving half an emoji", () => {
	const out = quoted(`${"가".repeat(119)}😀 끝`);
	expect(LONE.test(out)).toBe(false);
	expect(out).toBe("가".repeat(119));
});

test("a pair that fits whole, and a card under the cap, are kept", () => {
	expect(quoted(`${"가".repeat(118)}😀 끝`)).toBe(`${"가".repeat(118)}😀`);
	expect(quoted("  짧은\n카드 😀 ")).toBe("짧은 카드 😀");
});
