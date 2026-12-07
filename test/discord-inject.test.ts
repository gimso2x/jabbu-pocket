// `jabbu-pocket inject` into a Discord conversation: the marker goes up on the
// Discord port and the owner message is taken through the Discord adapter's own message path.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { AUTO_FOLLOWUP_MAX_CHARS } from "../src/core/mailbox-types";
import { Daemon } from "../src/daemon/daemon";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import type { ApplyReceipt } from "../src/ops/apply";
import { sendApplyReport } from "../src/ops/apply-report";
import { redact } from "../src/redact";
import { makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { daemonTestOptions } from "./helpers/disk";
import { echoes } from "./helpers/turn-prompt";

const DISCORD_DM = "123456789012345678"; // gitleaks:allow (fake snowflake)
const DISCORD_CH = "111111111111111111"; // gitleaks:allow (fake snowflake)
const GUILD = "900000000000000000"; // gitleaks:allow (fake snowflake)
const DM_ORIGIN = `discord/dm/${DISCORD_DM}`;

let home: TestHome;
let daemon: Daemon;
let discord: WaitingDiscordTransport;

beforeEach(async () => {
	home = makeHome("jabbu-discord-inject-");
	discord = new WaitingDiscordTransport();
	discord.setChannel({ id: DISCORD_CH, type: 0, guildId: GUILD });
	const sessions = new FakeSessionStore();
	daemon = new Daemon({
		...daemonTestOptions(),
		config: home.config,
		channels: [new DiscordBinding(new DiscordChannel(discord, { ownerUserId: OWNER }))],
		log: createLogger({ sink: () => undefined, clock: { now: () => Date.now() }, redact }),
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

describe("inject into Discord", () => {
	test("--origin discord/dm/<id> posts the marker on Discord and records the message on the DM origin", async () => {
		const { nonce, threadRef } = await daemon.inject({ origin: DM_ORIGIN, asOwner: true, text: "*굵게* 이어서 해줘" });
		const marker = discord.posts((text) => text.startsWith(`🧪 inject ${nonce}`))[0];
		expect(marker?.channelId).toBe(DISCORD_DM);
		expect(marker?.messageReference).toBeUndefined();
		// The preview is escaped for Discord markdown: the owner's asterisks stay literal.
		expect(marker?.content).toBe(`🧪 inject ${nonce}\n> \\*굵게\\* 이어서 해줘`);
		expect(threadRef).toBe(`${DISCORD_DM}:${marker?.id}`);
		const row = daemon.store.getInbound(`${DISCORD_DM}:${marker?.id}`);
		expect(row?.originKey).toBe(DM_ORIGIN);
		expect(row?.textRef).toBe("*굵게* 이어서 해줘");
		await discord.waitForPosts((text) => echoes("*굵게* 이어서 해줘")(text));
	});

	test("--thread <message id> in a DM makes the marker a reply to it; the message stays on the DM origin", async () => {
		const earlier = "700000000000000001"; // gitleaks:allow (fake snowflake)
		const { nonce, threadRef } = await daemon.inject({
			origin: DM_ORIGIN,
			asOwner: true,
			text: "후속",
			thread: earlier,
		});
		const marker = discord.posts((text) => text.startsWith(`🧪 inject ${nonce}`))[0];
		expect(marker?.channelId).toBe(DISCORD_DM);
		expect(marker?.messageReference).toEqual({ messageId: earlier });
		expect(threadRef).toBe(`${DISCORD_DM}:${earlier}`);
		const rows = daemon.store.listInbound().filter((row) => row.textRef === "후속");
		expect(rows.map((row) => row.originKey)).toEqual([DM_ORIGIN]);
		await discord.waitForPosts((text) => echoes("후속")(text));
	});

	test("--origin discord/ch/<id> posts the marker in the channel and takes the message there", async () => {
		const { nonce } = await daemon.inject({ origin: `discord/ch/${DISCORD_CH}`, asOwner: true, text: "채널 후속" });
		const marker = discord.posts((text) => text.startsWith(`🧪 inject ${nonce}`))[0];
		expect(marker?.channelId).toBe(DISCORD_CH);
		const rows = daemon.store.listInbound().filter((row) => row.textRef === "채널 후속");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.originKey.startsWith(`discord/ch/${DISCORD_CH}`)).toBe(true);
	});

	test("thread origins and platforms other than Discord (the removed slack/ included) are refused before anything is posted", async () => {
		for (const origin of [
			`discord/ch/${DISCORD_CH}/t/222222222222222222`,
			"slack/ch/C1/t/100.1",
			"slack/dm/D1",
			"telegram/dm/1",
			"jabbu/work/a",
		]) {
			await expect(daemon.inject({ origin, asOwner: true, text: "x" })).rejects.toThrow(
				"inject origin must be discord/dm/<id> or discord/ch/<id>",
			);
		}
		expect(discord.posts()).toHaveLength(0);
	});

	// AC-2 of T-20261111-03: an inject replying to a pending approval card is refused; the owner's own
	// Discord reply still settles the card.
	test("an inject replying to a pending approval card is refused; the card stays pending until the owner replies", async () => {
		const tool = daemon.hostToolsFor(DM_ORIGIN).find((candidate) => candidate.name === "jabbu_request_approval");
		if (tool === undefined) throw new Error("jabbu_request_approval missing");
		let finished = false;
		const result = tool
			.execute({ summary: "force push main" }, { signal: new AbortController().signal })
			.finally(() => {
				finished = true;
			});
		// The buttons go up after the ledger row and the waiting request exist.
		const shown = await discord.waitForCall(
			(call) => call.method === "editMessage" && Array.isArray(call.components) && call.components.length > 0,
		);
		const card = shown.method === "editMessage" ? shown.messageId : "";

		await expect(daemon.inject({ origin: DM_ORIGIN, asOwner: true, thread: card, text: "진행" })).rejects.toThrow(
			"approval/choice card",
		);
		expect(daemon.store.getApproval(`${DISCORD_DM}:${card}`)?.status).toBe("pending");
		expect(finished).toBe(false);

		await discord.emitMessage({
			id: "700000000000000009", // gitleaks:allow (fake snowflake)
			channel_id: DISCORD_DM,
			author: { id: OWNER },
			content: "진행",
			type: 19,
			message_reference: { message_id: card, channel_id: DISCORD_DM },
		});
		expect(await result).toBe("replied: 진행");
	});
});

describe("the [자동 후속] length cap", () => {
	const prefix = "[자동 후속] ";
	const withLength = (lead: string, length: number): string => `${lead}${prefix}${"가".repeat(length - prefix.length)}`;

	test("an over-long [자동 후속] text is refused: no marker, no inbound row, one warning line from code", async () => {
		const text = withLength("", AUTO_FOLLOWUP_MAX_CHARS + 1);
		expect(text.length).toBe(AUTO_FOLLOWUP_MAX_CHARS + 1);
		await expect(daemon.inject({ origin: DM_ORIGIN, asOwner: true, text })).rejects.toThrow(
			`[자동 후속] 글은 ${AUTO_FOLLOWUP_MAX_CHARS}자까지입니다(받은 글 ${text.length}자)`,
		);
		await discord.waitForPosts((post) => post.includes("받지 않았습니다"));
		const warnings = discord.posts((post) => post.includes("받지 않았습니다"));
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.content).toContain(`(${text.length}자)`);
		expect(discord.posts((post) => post.startsWith("🧪 inject"))).toHaveLength(0);
		expect(daemon.store.listInbound().filter((row) => row.textRef.startsWith("[자동 후속"))).toHaveLength(0);
	});

	test("leading whitespace does not hide the prefix", async () => {
		const text = withLength("  \n", AUTO_FOLLOWUP_MAX_CHARS + 1);
		await expect(daemon.inject({ origin: DM_ORIGIN, asOwner: true, text })).rejects.toThrow("글은");
		expect(discord.posts((post) => post.startsWith("🧪 inject"))).toHaveLength(0);
	});

	test("a text of the same length without the prefix goes in", async () => {
		const text = "가".repeat(AUTO_FOLLOWUP_MAX_CHARS + 1);
		const { nonce } = await daemon.inject({ origin: DM_ORIGIN, asOwner: true, text });
		expect(discord.posts((post) => post.startsWith(`🧪 inject ${nonce}`))).toHaveLength(1);
	});

	test("a [자동 후속] text of exactly the cap goes in", async () => {
		const text = withLength("", AUTO_FOLLOWUP_MAX_CHARS);
		const { nonce } = await daemon.inject({ origin: DM_ORIGIN, asOwner: true, text });
		expect(discord.posts((post) => post.startsWith(`🧪 inject ${nonce}`))).toHaveLength(1);
	});

	test("the [자동 후속] text apply writes for a failed step stays within the cap and keeps the receipt path and the instruction", async () => {
		const receiptPath = "/tmp/apply-receipt-20261207-000000.json";
		const requests: Record<string, unknown>[] = [];
		const receipt = {
			status: "failed",
			head: "abcdef1234567",
			steps: [{ name: "drain", ok: false, detail: "E".repeat(5000) }],
			gates: undefined,
			receiptPath,
		} as unknown as ApplyReceipt;
		await sendApplyReport(
			{
				callDaemon: async (request) => {
					requests.push(request as Record<string, unknown>);
					return { ok: true };
				},
				sleep: async () => undefined,
			},
			{ origin: DM_ORIGIN, thread: undefined, plain: false, stamp: "20261207-000000", reverted: "", receipt },
		);
		const text = String(requests.find((request) => request.op === "inject")?.text);
		expect(text.length).toBeLessThanOrEqual(AUTO_FOLLOWUP_MAX_CHARS);
		expect(text.startsWith("[자동 후속] apply 결과 failed")).toBe(true);
		expect(text).toContain("…");
		expect(text).toContain(`영수증 ${receiptPath}`);
		expect(text).toContain("새 수정·재시작 금지");
	});
});
