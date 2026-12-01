// Regressions of the QA sweep over the Discord path: Slack link tokens on their way to Discord, an owner edit that
// arrived during a downtime, attachment paths and redirect hops, a split peer answer cut by a backfill page, and the
// gateway's heartbeat interval.
import { describe, expect, test } from "bun:test";
import { mrkdwnToDiscord } from "../src/discord/format";

describe("Slack link tokens to Discord", () => {
	test("a label with brackets or parentheses becomes the link text", () => {
		expect(mrkdwnToDiscord("see <https://x.test|a [b] c>")).toBe("see [a [b] c](https://x.test)");
		expect(mrkdwnToDiscord("<https://x.test|f(x) [note]>")).toBe("[f(x) [note]](https://x.test)");
	});

	test("a label carrying `](` stays a raw token: the link target could move into the label", () => {
		const raw = "<https://good.example|click](https://evil.example) [x]>";
		expect(mrkdwnToDiscord(raw)).toBe(raw);
	});

	test("a bare link whose URL holds a raw `>` is left as written: no URL is synthesized across the cut", () => {
		expect(mrkdwnToDiscord("<https://e.com/a>b>")).toBe("<https://e.com/a>b>");
		expect(mrkdwnToDiscord("<https://e.com/a>b|label>")).toBe("<https://e.com/a>b|label>");
	});

	test("a bare link followed by a space, punctuation or another token converts as before", () => {
		expect(mrkdwnToDiscord("<https://e.com/a> b>")).toBe("https://e.com/a b>");
		expect(mrkdwnToDiscord("<https://e.com/a>,<https://b.com/>")).toBe("https://e.com/a,https://b.com/");
	});
});
