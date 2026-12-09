import { expect, test } from "bun:test";
import { summarizeEntry } from "../src/cli/session-lines";
import { peerThreadTitle } from "../src/discord/peer-thread";
import { critiquePrompt } from "../src/dispatch/council";
import { maskCheckErrorMessage } from "../src/monitors/monitor-text";

const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

test("a display cut that lands inside an emoji drops the whole emoji, not half of it", () => {
	expect(maskCheckErrorMessage(`${"x".repeat(119)}😀tail`)).not.toMatch(LONE);
	expect(peerThreadTitle(`${"a".repeat(99)}😀😀`)).not.toMatch(LONE);
	const line = summarizeEntry(
		{ type: "message", message: { role: "user", content: `${"x".repeat(198)}😀tail` } },
		"UTC",
	);
	expect(line.join("\n")).not.toMatch(LONE);
	expect(critiquePrompt("q", "A", [{ label: "B", text: `${"x".repeat(5_999)}😀tail` }])).not.toMatch(LONE);
});
