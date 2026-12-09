// R34 F5: a failed re-ask must not consume the only retry. Before the fix `handleApprovalRetry` marked
// the retry consumed and stripped the button before ingesting, so a failed ingest left a card with the
// failure note and no way to retry except typing the request by hand. The test fails the first re-ask
// (marker post refused), then retries the same card: the second click must go through.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DiscordCallError } from "../src/channel/discord-errors";
import { ApprovalRetryHarness, actionIds, contextText, ESC } from "./helpers/approval-retry";
import { OWNER_DM } from "./helpers/bot-home";

const DM = OWNER_DM;
let h: ApprovalRetryHarness;

beforeEach(async () => {
	h = await ApprovalRetryHarness.start({ prefix: "jabbu-approval-r34-f5-" });
});

afterEach(() => h.stop());

describe("r34 F5: a failed re-ask keeps the retry", () => {
	test("marker post fails, then the same card retries fine: one marker, one inbound, no duplicate", async () => {
		const { canonicalTs, mirrorTs } = await h.seed();
		const retryId = `jabbu:approval:retry:${ESC}:${canonicalTs}`;
		h.transport.failNext.createMessage = [
			new DiscordCallError("definitive", "discord_http_403:50001 Missing Access", 403, 50001),
		];
		await h.retry(canonicalTs, { channel: DM, ts: mirrorTs });
		expect(h.retryInbounds()).toHaveLength(0);
		expect(h.logs.filter((l) => l.includes("event=approval_retry_inject_rejected"))).toHaveLength(1);
		// The failure note is shown, but the retry button stays on both cards.
		for (const [channel, ts] of [
			[ESC, canonicalTs],
			[DM, mirrorTs],
		] as const) {
			const edit = h.lastEdit(channel, ts);
			expect(actionIds(edit?.components)).toEqual([retryId]);
			expect(contextText(edit?.embeds)).toContain("⚠️ 다시 요청을 넣지 못함");
		}

		// The same card retries: the failed attempt did not consume the retry. (The failed marker post is
		// still recorded in `calls`, so the inbound — not the marker count — is the success signal.)
		await h.retry(canonicalTs, { channel: DM, ts: mirrorTs });
		const inbound = h.retryInbounds();
		expect(inbound).toHaveLength(1);
		expect(inbound[0]?.threadRef).toBe(`${DM}:${h.markers().at(-1)?.id}`);
		expect(h.logs.filter((l) => l.includes("event=approval_retry_ignored"))).toHaveLength(0);
		for (const [channel, ts] of [
			[ESC, canonicalTs],
			[DM, mirrorTs],
		] as const) {
			const edit = h.lastEdit(channel, ts);
			expect(actionIds(edit?.components)).toEqual([]);
			expect(contextText(edit?.embeds)).toMatch(/^-# ▶ 다시 요청됨 · \d\d:\d\d$/);
		}
	});
});
