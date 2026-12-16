import { describe, expect, test } from "bun:test";
import { fenceCloses, fenceOpen } from "../src/channel/fence";
import { splitRowCells } from "../src/channel/text-row";

describe("CRLF code fences", () => {
	const lines = "```js\r\nconst x = 1;\r\n```\r\n".split("\n");

	test("opener with a trailing CR opens and the closer closes", () => {
		const open = fenceOpen(lines[0] as string);
		expect(open).toEqual({ char: "`", len: 3 });
		expect(fenceCloses(lines[1] as string, open as { char: "`"; len: number })).toBe(false);
		expect(fenceCloses(lines[2] as string, open as { char: "`"; len: number })).toBe(true);
	});

	test("a backtick in the info string still refuses an opener", () => {
		expect(fenceOpen("```a`b\r")).toBeUndefined();
	});
});

describe("Slack link labels with spaces in table rows", () => {
	test("the pipe inside the label does not split the cell", () => {
		expect(splitRowCells("| a | <https://example.com|문서 보기> | b |")).toEqual([
			"a",
			"<https://example.com|문서 보기>",
			"b",
		]);
	});

	test("user and channel tokens with spaced labels stay whole", () => {
		expect(splitRowCells("| <@U1|Jane Doe> | <#C1|dev team> |")).toEqual(["<@U1|Jane Doe>", "<#C1|dev team>"]);
	});
});
