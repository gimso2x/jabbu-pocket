// R34 F6: retry consumption must survive a restart. Before the fix `#retryClicks` was process-memory
// only, so a retry button left on a card by a failed redraw re-fired after a restart and re-asked the
// same approval. The fix records consumption durably with the store's cursor KV (`approval_retry:<id>`).
// The test fails the mirror's redraw edit, restarts the daemon, and clicks the surviving mirror button.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DiscordCallError } from "../src/channel/discord-errors";
import type { EditMessageArgs } from "../src/discord/transport";
import { ApprovalRetryHarness, actionIds, contextText, ESC } from "./helpers/approval-retry";
import { OWNER_DM, WaitingDiscordTransport } from "./helpers/bot-home";

const DM = OWNER_DM;

/** Fails the edit of one message (the mirror), so its retry button survives the redraw. */
class MirrorEditFailTransport extends WaitingDiscordTransport {
	failMirrorTs: string | undefined;
	override async editMessage(args: EditMessageArgs): Promise<void> {
		if (args.messageId === this.failMirrorTs)
			throw new DiscordCallError("definitive", "discord_http_500:500 Internal Server Error", 500, 0);
		await super.editMessage(args);
	}
}

let h: ApprovalRetryHarness<MirrorEditFailTransport>;

beforeEach(async () => {
	h = await ApprovalRetryHarness.start({
		prefix: "jabbu-approval-r34-f6-",
		transport: new MirrorEditFailTransport(),
	});
});

afterEach(() => h.stop());

describe("r34 F6: retry consumption survives a restart", () => {
	test("a surviving mirror button re-fires once, then the restarted daemon ignores it", async () => {
		const { approvalId, canonicalTs, mirrorTs } = await h.seed();
		const retryId = `jabbu:approval:retry:${ESC}:${canonicalTs}`;
		h.transport.failMirrorTs = mirrorTs;
		await h.retry(canonicalTs, { channel: DM, ts: mirrorTs });
		// The re-ask went in, the canonical card was redrawn, but the mirror's edit failed: its button survives.
		expect(h.retryInbounds()).toHaveLength(1);
		expect(
			h.logs.filter((l) => l.includes("event=approval_redraw_failed") && l.includes(`ts=${mirrorTs}`)),
		).toHaveLength(1);
		expect(actionIds(h.lastEdit(ESC, canonicalTs)?.components)).toEqual([]);
		expect(contextText(h.lastEdit(ESC, canonicalTs)?.embeds)).toMatch(/^-# ▶ 다시 요청됨 · \d\d:\d\d$/);
		expect(h.lastEdit(DM, mirrorTs)).toBeUndefined();
		expect(h.daemon.store.getApproval(approvalId)?.status).toBe("expired");
		// The consumption is recorded durably, not just in the process's set.
		expect(h.daemon.store.getCursor(`approval_retry:${approvalId}`)).toBeDefined();

		// Restart: a fresh process with an empty in-memory set.
		const transport2 = new MirrorEditFailTransport();
		const { logs: logs2 } = await h.restart(transport2);
		expect(h.daemon.store.getCursor(`approval_retry:${approvalId}`)).toBeDefined();

		// The surviving mirror button is clicked again: ignored as a duplicate, nothing re-asked.
		await h.retry(canonicalTs, { channel: DM, ts: mirrorTs }, { transport: transport2 });
		expect(
			logs2.filter((l) => l.includes("event=approval_retry_ignored") && l.includes("reason=duplicate")),
		).toHaveLength(1);
		expect(h.retryInbounds()).toHaveLength(1);
		expect(h.markers(transport2)).toHaveLength(0);
		expect(retryId).toBeDefined();
	});
});
