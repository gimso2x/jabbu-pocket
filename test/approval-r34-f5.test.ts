// R34 F5: a failed re-ask must not consume the only retry. Before the fix `handleApprovalRetry` marked
// the retry consumed and stripped the button before ingesting, so a failed ingest left a card with the
// failure note and no way to retry except typing the request by hand. The test fails the first re-ask
// (marker post refused), then retries the same card: the second click must go through.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Daemon } from "../src/daemon/daemon";
import { DiscordCallError, type DiscordInteraction } from "../src/discord/transport";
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

let home: TestHome;
let daemon: Daemon;
let transport: WaitingDiscordTransport;
let logs: string[];
let interactionSeq = 0n;

beforeEach(async () => {
	home = makeHome("jabbu-approval-r34-f5-");
	logs = [];
	transport = new WaitingDiscordTransport();
	transport.setChannel({ id: ESC, type: 0, guildId: GUILD });
	transport.setChannel({ id: DM, type: 1 });
	const sessions = new FakeSessionStore();
	const discord = home.config.channels.discord;
	if (discord === undefined) throw new Error("no discord config");
	daemon = new Daemon({
		...daemonTestOptions(),
		config: {
			...home.config,
			channels: { ...home.config.channels, discord: { ...discord, escalationChannelId: ESC } },
		},
		channels: [discordBinding(transport)],
		log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => Date.now() }, redact }),
		ompVersion: "omp-test 0",
		bootId: "boot",
		driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
	});
	await daemon.start();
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
	return { canonicalTs: canonical.id, mirrorTs };
}

function retry(canonicalTs: string, from: { channel: string; ts: string }): Promise<void> {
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
	return transport.emitInteraction(interaction);
}

const markers = () => transport.posts((text) => text === "🔘 다시 요청 (버튼)");
const retryInbounds = () =>
	daemon.store.listInbound().filter((row) => row.textRef.trim().startsWith("다시 요청: force push main"));
const lastEdit = (channel: string, messageId: string): Update | undefined =>
	transport.calls
		.filter((c): c is Update => c.method === "editMessage" && c.channelId === channel && c.messageId === messageId)
		.at(-1);

describe("r34 F5: a failed re-ask keeps the retry", () => {
	test("marker post fails, then the same card retries fine: one marker, one inbound, no duplicate", async () => {
		const { canonicalTs, mirrorTs } = await seed();
		const retryId = `jabbu:approval:retry:${ESC}:${canonicalTs}`;
		transport.failNext.createMessage = [
			new DiscordCallError("definitive", "discord_http_403:50001 Missing Access", 403, 50001),
		];
		await retry(canonicalTs, { channel: DM, ts: mirrorTs });
		expect(retryInbounds()).toHaveLength(0);
		expect(logs.filter((l) => l.includes("event=approval_retry_inject_rejected"))).toHaveLength(1);
		// The failure note is shown, but the retry button stays on both cards.
		for (const [channel, ts] of [
			[ESC, canonicalTs],
			[DM, mirrorTs],
		] as const) {
			const edit = lastEdit(channel, ts);
			expect(actionIds(edit?.components)).toEqual([retryId]);
			expect(contextText(edit?.embeds)).toContain("⚠️ 다시 요청을 넣지 못함");
		}

		// The same card retries: the failed attempt did not consume the retry. (The failed marker post is
		// still recorded in `calls`, so the inbound — not the marker count — is the success signal.)
		await retry(canonicalTs, { channel: DM, ts: mirrorTs });
		const inbound = retryInbounds();
		expect(inbound).toHaveLength(1);
		expect(inbound[0]?.threadRef).toBe(`${DM}:${markers().at(-1)?.id}`);
		expect(logs.filter((l) => l.includes("event=approval_retry_ignored"))).toHaveLength(0);
		for (const [channel, ts] of [
			[ESC, canonicalTs],
			[DM, mirrorTs],
		] as const) {
			const edit = lastEdit(channel, ts);
			expect(actionIds(edit?.components)).toEqual([]);
			expect(contextText(edit?.embeds)).toMatch(/^-# ▶ 다시 요청됨 · \d\d:\d\d$/);
		}
	});
});
