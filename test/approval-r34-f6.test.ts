// R34 F6: retry consumption must survive a restart. Before the fix `#retryClicks` was process-memory
// only, so a retry button left on a card by a failed redraw re-fired after a restart and re-asked the
// same approval. The fix records consumption durably with the store's cursor KV (`approval_retry:<id>`).
// The test fails the mirror's redraw edit, restarts the daemon, and clicks the surviving mirror button.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { JabbuConfig } from "../src/config";
import { Daemon } from "../src/daemon/daemon";
import { DiscordCallError, type DiscordInteraction, type EditMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import {
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import type { FakeDiscordCall } from "./helpers/discord-fake-transport";
import { daemonTestOptions } from "./helpers/disk";

const ESC = "300000000000000010";
const DM = OWNER_DM;
const ORIGIN = `discord/dm/${DM}`;
const ASK_THREAD = "700000000000000001";

type Update = Extract<FakeDiscordCall, { method: "editMessage" }>;

/** Custom ids of the buttons in a message's component rows (`[]` without buttons). */
function actionIds(components: readonly unknown[] | undefined): string[] {
	return (
		(components as ReadonlyArray<{ components: Array<{ custom_id: string }> }> | undefined)?.flatMap((row) =>
			row.components.map((button) => button.custom_id),
		) ?? []
	);
}

/** The grey note line (the `-# ` last line of the embed text) of a card; `""` when there is none. */
function contextText(embeds: readonly unknown[] | undefined): string {
	const description = (embeds?.[0] as { description?: string } | undefined)?.description ?? "";
	const last = description.split("\n").at(-1) ?? "";
	return last.startsWith("-# ") ? last : "";
}

/** Fails the edit of one message (the mirror), so its retry button survives the redraw. */
class MirrorEditFailTransport extends WaitingDiscordTransport {
	failMirrorTs: string | undefined;
	override async editMessage(args: EditMessageArgs): Promise<void> {
		if (args.messageId === this.failMirrorTs)
			throw new DiscordCallError("definitive", "discord_http_500:500 Internal Server Error", 500, 0);
		await super.editMessage(args);
	}
}

let home: TestHome;
let daemon: Daemon;
let transport: MirrorEditFailTransport;
let logs: string[];
let interactionSeq = 0n;
let config: JabbuConfig;

async function startDaemon(t: WaitingDiscordTransport, sink: (line: string) => void): Promise<Daemon> {
	const sessions = new FakeSessionStore();
	const d = new Daemon({
		...daemonTestOptions(),
		config,
		channels: [discordBinding(t)],
		log: createLogger({ sink, clock: { now: () => Date.now() }, redact }),
		ompVersion: "omp-test 0",
		bootId: "boot",
		driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
	});
	await d.start();
	return d;
}

beforeEach(async () => {
	home = makeHome("jabbu-approval-r34-f6-");
	logs = [];
	transport = new MirrorEditFailTransport();
	transport.setChannel({ id: ESC, type: 0, guildId: GUILD });
	transport.setChannel({ id: DM, type: 1 });
	const discord = home.config.channels.discord;
	if (discord === undefined) throw new Error("no discord config");
	config = {
		...home.config,
		channels: { ...home.config.channels, discord: { ...discord, escalationChannelId: ESC } },
	};
	daemon = await startDaemon(transport, (line) => logs.push(line));
});

afterEach(async () => {
	await daemon.stop();
	home.remove();
});

/** A settled approval row with its canonical card in the escalation channel and a mirror in the thread. */
async function seed() {
	const canonical = await transport.createMessage({
		channelId: ESC,
		content: `🔐 승인 요청 <@${OWNER}>\nforce push main`,
	});
	const approvalId = `${ESC}:${canonical.id}`;
	const now = Date.now();
	daemon.store.createApproval({
		approvalId,
		channel: ESC,
		messageTs: canonical.id,
		summary: "force push main\n자세히",
		createdAt: now,
		expiresAt: now + 60_000,
		originKey: ORIGIN,
		originThreadRef: `${DM}:${ASK_THREAD}`,
	});
	const mirrorTs = (
		await transport.createMessage({
			channelId: DM,
			messageReference: { messageId: ASK_THREAD },
			content: "🔐 승인 요청\nforce push main",
		})
	).id;
	daemon.store.setApprovalMirrorRef(approvalId, `${DM}:${mirrorTs}`);
	daemon.store.decideApproval(approvalId, "expired", now);
	return { approvalId, canonicalTs: canonical.id, mirrorTs };
}

function retry(t: WaitingDiscordTransport, canonicalTs: string, from: { channel: string; ts: string }): Promise<void> {
	interactionSeq += 1n;
	const interaction: DiscordInteraction = {
		id: String(800_000_000_000_000_000n + interactionSeq),
		application_id: "600000000000000000",
		type: 3,
		token: `token-${interactionSeq}`,
		channel_id: from.channel,
		user: { id: OWNER },
		data: { custom_id: `jabbu:approval:retry:${ESC}:${canonicalTs}`, component_type: 2 },
		message: { id: from.ts, channel_id: from.channel },
	};
	return t.emitInteraction(interaction);
}

const retryInbounds = () =>
	daemon.store.listInbound().filter((row) => row.textRef.trim().startsWith("다시 요청: force push main"));
const lastEdit = (t: WaitingDiscordTransport, channel: string, messageId: string): Update | undefined =>
	t.calls
		.filter((c): c is Update => c.method === "editMessage" && c.channelId === channel && c.messageId === messageId)
		.at(-1);

describe("r34 F6: retry consumption survives a restart", () => {
	test("a surviving mirror button re-fires once, then the restarted daemon ignores it", async () => {
		const { approvalId, canonicalTs, mirrorTs } = await seed();
		const retryId = `jabbu:approval:retry:${ESC}:${canonicalTs}`;
		transport.failMirrorTs = mirrorTs;
		await retry(transport, canonicalTs, { channel: DM, ts: mirrorTs });
		// The re-ask went in, the canonical card was redrawn, but the mirror's edit failed: its button survives.
		expect(retryInbounds()).toHaveLength(1);
		expect(logs.filter((l) => l.includes("event=approval_redraw_failed") && l.includes(`ts=${mirrorTs}`))).toHaveLength(
			1,
		);
		expect(actionIds(lastEdit(transport, ESC, canonicalTs)?.components)).toEqual([]);
		expect(contextText(lastEdit(transport, ESC, canonicalTs)?.embeds)).toMatch(/^-# ▶ 다시 요청됨 · \d\d:\d\d$/);
		expect(lastEdit(transport, DM, mirrorTs)).toBeUndefined();
		expect(daemon.store.getApproval(approvalId)?.status).toBe("expired");
		// The consumption is recorded durably, not just in the process's set.
		expect(daemon.store.getCursor(`approval_retry:${approvalId}`)).toBeDefined();

		// Restart: a fresh process with an empty in-memory set.
		await daemon.stop();
		const logs2: string[] = [];
		const transport2 = new MirrorEditFailTransport();
		transport2.setChannel({ id: ESC, type: 0, guildId: GUILD });
		transport2.setChannel({ id: DM, type: 1 });
		daemon = await startDaemon(transport2, (line) => logs2.push(line));
		expect(daemon.store.getCursor(`approval_retry:${approvalId}`)).toBeDefined();

		// The surviving mirror button is clicked again: ignored as a duplicate, nothing re-asked.
		await retry(transport2, canonicalTs, { channel: DM, ts: mirrorTs });
		expect(
			logs2.filter((l) => l.includes("event=approval_retry_ignored") && l.includes("reason=duplicate")),
		).toHaveLength(1);
		expect(retryInbounds()).toHaveLength(1);
		expect(transport2.posts((text) => text === "🔘 다시 요청 (버튼)")).toHaveLength(0);
		expect(retryId).toBeDefined();
	});
});
