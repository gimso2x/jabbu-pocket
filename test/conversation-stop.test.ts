import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DiscordChannelConfig } from "../src/config";
import { OWNER_STOPPED_TEXT } from "../src/core/mailbox-notices";
import type { Daemon } from "../src/daemon/daemon";
import type { DiscordMessageEvent } from "../src/discord/transport";
import { isConversationStopPhrase } from "../src/lanes/control";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import {
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	OWNER_DM,
	ownerMessage,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

describe("ordinary conversation stop phrases", () => {
	const clock = { now: () => Date.now() };
	const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
	const MSG = (n: number): string => String(720_000_000_000_000_000n + BigInt(n));
	const idOf = (n: number): string => `${OWNER_DM}:${MSG(n)}`;

	let home: TestHome;
	let daemons: Daemon[];
	let drivers: Map<string, FakeOmpDriver>;
	let transport: WaitingDiscordTransport;
	let sessions: FakeSessionStore;
	let logs: string[];

	beforeEach(() => {
		home = makeHome("jabbu-conversation-stop-");
		daemons = [];
		drivers = new Map();
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		sessions = new FakeSessionStore();
		logs = [];
	});

	afterEach(async () => {
		for (const driver of drivers.values()) driver.release();
		for (const daemon of daemons) await daemon.stop();
		home.remove();
	});

	async function until(cond: () => boolean, tries = 5000): Promise<void> {
		for (let i = 0; !cond() && i < tries; i++) await Promise.resolve();
		expect(cond()).toBeTrue();
	}

	async function startDaemon(options: { hold?: boolean } = {}): Promise<Daemon> {
		const discord = home.config.channels.discord as DiscordChannelConfig;
		const daemon = testDaemon({
			config: {
				...home.config,
				channels: { ...home.config.channels, discord: { ...discord, mentionFreeChannels: [CHANNEL] } },
			},
			channels: [discordBinding(transport)],
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			stopDrainMs: 10,
			driverFactory: (origin, sessionDir) => {
				const driver = new FakeOmpDriver({
					sessionDir,
					store: sessions,
					...(options.hold === true ? { holdTurns: true } : {}),
				});
				drivers.set(origin, driver);
				return driver;
			},
		});
		daemons.push(daemon);
		await daemon.start();
		return daemon;
	}

	const prompts = (origin: string): string[] =>
		drivers.get(origin)?.calls.filter((call) => call.startsWith("prompt:")) ?? [];
	const steers = (origin: string): string[] =>
		drivers.get(origin)?.calls.filter((call) => call.startsWith("steer:")) ?? [];
	const aborts = (origin: string): string[] =>
		(drivers.get(origin)?.calls ?? []).filter((call) => call === "abort" || call === "abortAndClearQueue");

	test("AC-1: a DM stop phrase during a running turn is !stop: aborts once, never steers, and runs the next row", async () => {
		const daemon = await startDaemon({ hold: true });
		await transport.emitMessage(ownerMessage(MSG(1), "긴 작업"));
		await until(() => prompts(DM_ORIGIN).length === 1);

		await transport.emitMessage(ownerMessage(MSG(2), "멈춰"));
		await transport.waitForPosts((text) => text.includes("멈췄습니다"));

		const stopRow = daemon.store.getInbound(idOf(2));
		expect(stopRow).toMatchObject({
			originKey: DM_ORIGIN,
			state: "answered",
			opRef: `stop:${idOf(2)}`,
			textRef: "!stop",
		});
		expect(steers(DM_ORIGIN)).toEqual([]);
		expect(aborts(DM_ORIGIN)).toEqual(["abortAndClearQueue"]);
		expect(transport.posts((text) => text.includes("[turn failed]"))).toHaveLength(0);

		await transport.emitMessage(ownerMessage(MSG(3), "다음 작업"));
		await until(() => prompts(DM_ORIGIN).length === 2);
		expect(prompts(DM_ORIGIN)[1]).toContain("다음 작업");
		expect(daemon.store.getInbound(idOf(3))?.state).toBe("dispatched");
		expect(logs.some((line) => line.includes("event=conversation_stop"))).toBe(true);
	});

	test("AC-1: an ordinary channel thread treats a stop phrase the same way", async () => {
		const daemon = await startDaemon({ hold: true });
		const rootId = MSG(10);
		const origin = `discord/ch/${CHANNEL}/t/${rootId}`;
		await transport.emitMessage({
			id: rootId,
			channel_id: CHANNEL,
			guild_id: GUILD,
			author: { id: OWNER },
			content: "채널에서 작업",
			type: 0,
		});
		await until(() => prompts(origin).length === 1);

		await transport.emitMessage({
			id: MSG(11),
			channel_id: rootId,
			guild_id: GUILD,
			author: { id: OWNER },
			content: "멈춰",
			type: 0,
		});
		await transport.waitForPosts((text) => text.includes(OWNER_STOPPED_TEXT));

		const stopRow = daemon.store.getInbound(`${CHANNEL}:${MSG(11)}`);
		expect(stopRow).toMatchObject({ originKey: origin, state: "answered", textRef: "!stop" });
		expect(steers(origin)).toEqual([]);
		expect(aborts(origin)).toEqual(["abortAndClearQueue"]);
	});

	test("AC-2: without a running turn a stop phrase is an ordinary message", async () => {
		const daemon = await startDaemon({ hold: true });
		await transport.emitMessage(ownerMessage(MSG(20), "멈춰"));
		await until(() => prompts(DM_ORIGIN).length === 1);

		expect(prompts(DM_ORIGIN)[0]).toContain("멈춰");
		await until(() => daemon.store.getInbound(idOf(20))?.state === "dispatched");
		expect(daemon.store.getInbound(idOf(20))).toMatchObject({ textRef: "멈춰", state: "dispatched" });
		expect(aborts(DM_ORIGIN)).toEqual([]);
		expect(transport.posts((text) => text.includes("멈췄습니다") || text.includes("멈출 작업이 없습니다"))).toEqual([]);
	});

	test("AC-3: only the whole listed phrase counts (normalization reused, everyday words excluded)", () => {
		for (const text of ["멈춰", "그만", "중지", "중단", "stop", "STOP", "멈춰!", "그만.", "  중지~  "]) {
			expect(isConversationStopPhrase(text)).toBe(true);
		}
		for (const text of [
			"멈춰야 하나?",
			"멈춰 그리고 계속",
			"잠깐",
			"잠깐만",
			"잠시만",
			"pause",
			"계속",
			"멈춰? 아니야",
			"멈춰\n[첨부 실패: 1개 — 미디어 저장이 구성되지 않았습니다]",
		]) {
			expect(isConversationStopPhrase(text)).toBe(false);
		}
		expect(isConversationStopPhrase("  멈춰요  ")).toBe(false);
	});

	test("AC-3: partial, extra and attached messages are steered, not treated as stop", async () => {
		const daemon = await startDaemon({ hold: true });
		await transport.emitMessage(ownerMessage(MSG(30), "긴 작업"));
		await until(() => prompts(DM_ORIGIN).length === 1);

		const sendAndWaitSteer = async (n: number, overrides: Partial<DiscordMessageEvent> = {}) => {
			const before = steers(DM_ORIGIN).length;
			await transport.emitMessage(ownerMessage(MSG(n), overrides.content ?? "멈춰", overrides));
			await until(() => steers(DM_ORIGIN).length === before + 1);
		};

		await sendAndWaitSteer(31, { content: "멈춰야 하나?" });
		await sendAndWaitSteer(32, { content: "멈춰 그리고 계속" });
		await sendAndWaitSteer(33, {
			content: "멈춰",
			attachments: [
				{
					id: "400000000000000001",
					filename: "note.txt",
					size: 4,
					url: "https://cdn.discordapp.com/attachments/1/2/note.txt",
					content_type: "text/plain",
				},
			],
		});

		expect(aborts(DM_ORIGIN)).toEqual([]);
		expect(prompts(DM_ORIGIN)).toHaveLength(1);
		expect(daemon.store.getInbound(idOf(31))?.state).toBe("dispatched");
		expect(daemon.store.getInbound(idOf(32))?.state).toBe("dispatched");
		expect(daemon.store.getInbound(idOf(33))?.state).toBe("dispatched");
		expect(transport.posts((text) => text.includes("멈췄습니다") || text.includes("멈출 작업이 없습니다"))).toEqual([]);
	});

	test("AC-3: an edit turned into 멈춰 and 잠깐 are steered, not treated as stop", async () => {
		const daemon = await startDaemon({ hold: true });
		await transport.emitMessage(ownerMessage(MSG(40), "긴 작업"));
		await until(() => prompts(DM_ORIGIN).length === 1);

		const original = ownerMessage(MSG(41), "원래 글");
		await transport.emitMessage(original);
		await until(() => steers(DM_ORIGIN).length === 1);
		const editedTimestamp = new Date(Number((BigInt(original.id) >> 22n) + 60_000n)).toISOString();
		await transport.emitMessageUpdate({ ...original, content: "멈춰", edited_timestamp: editedTimestamp });
		await until(() => steers(DM_ORIGIN).length === 2);
		expect(steers(DM_ORIGIN).at(-1)).toContain("앞 글을 고쳤다");

		await transport.emitMessage(ownerMessage(MSG(42), "잠깐"));
		await until(() => steers(DM_ORIGIN).length === 3);
		expect(steers(DM_ORIGIN).at(-1)).toContain("잠깐");

		expect(aborts(DM_ORIGIN)).toEqual([]);
		expect(prompts(DM_ORIGIN)).toHaveLength(1);
		expect(daemon.store.getInbound(`${OWNER_DM}:${original.id}#edit:${editedTimestamp}`)?.state).toBe("dispatched");
		expect(daemon.store.getInbound(idOf(42))?.state).toBe("dispatched");
		expect(transport.posts((text) => text.includes("멈췄습니다") || text.includes("멈출 작업이 없습니다"))).toEqual([]);
	});
});
