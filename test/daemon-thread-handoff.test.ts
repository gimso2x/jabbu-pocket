import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelPort } from "../src/channel/port";
import { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { buildOpenThreadTool } from "../src/daemon/daemon-thread-handoff";
import type { DiscordMessageEvent } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { buildFloorsPrompt } from "../src/safety/prompt";
import { openStore } from "../src/store/db";
import {
	CHANNEL as CH,
	OWNER_DM as DM,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { echoes } from "./helpers/turn-prompt";

const OTHER_CH = "222222222222222222";
const PEER = "900000000000000001";

const sf = (n: number): string => String(800_000_000_000_000_000n + BigInt(n));
const ownerMsg = (n: number, text: string, channelId = CH): DiscordMessageEvent => ({
	id: sf(n),
	channel_id: channelId,
	guild_id: GUILD,
	author: { id: OWNER },
	content: text,
	type: 0,
});

let home: TestHome;
let daemon: Daemon | undefined;
let transport: WaitingDiscordTransport;
let drivers: Array<{ origin: string; driver: FakeOmpDriver }>;

beforeEach(() => {
	home = makeHome("jabbu-thread-handoff-");
	daemon = undefined;
	onDriver = undefined;
	drivers = [];
});

afterEach(async () => {
	for (const { driver } of drivers) driver.release();
	await daemon?.stop();
	home.remove();
});

let onDriver: ((origin: string, driver: FakeOmpDriver) => void) | undefined;

async function boot(inlineReplyChannels: string[] = [CH]): Promise<Daemon> {
	transport = new WaitingDiscordTransport();
	transport.setChannel({ id: CH, type: 0, guildId: GUILD });
	transport.setChannel({ id: OTHER_CH, type: 0, guildId: GUILD });
	const peerBots = [{ userId: PEER, name: "서팍" }];
	const discord = home.config.channels.discord;
	if (discord === undefined) throw new Error("makeHome without channels.discord");
	const sessions = new FakeSessionStore();
	const clock = { now: () => Date.now() };
	daemon = new Daemon({
		config: {
			...home.config,
			channels: {
				...home.config.channels,
				discord: {
					...discord,
					mentionFreeChannels: [CH, OTHER_CH],
					peerBots,
					inlineReplyChannels,
				},
			},
			hostSessionCeiling: 0,
		},
		channels: [discordBinding(transport, { peerBots })],
		clock,
		log: createLogger({ sink: () => undefined, clock, redact }),
		ompVersion: "omp-test 0",
		bootId: "boot-handoff",
		stopDrainMs: 0,
		sweepMs: 3_600_000,
		gateSweepMs: 0,
		taskSweepMs: 0,
		driverFactory: (origin, sessionDir) => {
			const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true });
			drivers.push({ origin, driver });
			onDriver?.(origin, driver);
			return driver;
		},
	});
	await daemon.start();
	return daemon;
}

describe("jabbu_open_thread availability & prompt surface", () => {
	test("registers jabbu_open_thread and sets inlineChannel surface only for untouched inline channel origins", async () => {
		const started = await boot([CH]);
		const inlineOrigin = `discord/ch/${CH}`;
		const otherOrigin = `discord/ch/${OTHER_CH}`;
		const threadOrigin = `discord/ch/${CH}/t/${sf(1)}`;
		const dmOrigin = `discord/dm/${DM}`;

		expect(started.hostToolsFor(inlineOrigin).map((t) => t.name)).toContain("jabbu_open_thread");
		expect(started.hostToolsFor(otherOrigin).map((t) => t.name)).not.toContain("jabbu_open_thread");
		expect(started.hostToolsFor(threadOrigin).map((t) => t.name)).not.toContain("jabbu_open_thread");
		expect(started.hostToolsFor(dmOrigin).map((t) => t.name)).not.toContain("jabbu_open_thread");

		const inlineSurface = started.floorsSurfaceFor(inlineOrigin);
		expect(inlineSurface.inlineChannel).toBe(true);
		expect(started.floorsSurfaceFor(otherOrigin).inlineChannel).toBeUndefined();
		expect(started.floorsSurfaceFor(threadOrigin).inlineChannel).toBeUndefined();
		expect(started.floorsSurfaceFor(dmOrigin).inlineChannel).toBeUndefined();

		const secrets = join(home.config.homeDir, "secrets");
		expect(buildFloorsPrompt(secrets, inlineOrigin, false, false, false, inlineSurface)).toContain("jabbu_open_thread");
		expect(buildFloorsPrompt(secrets, inlineOrigin, false, false, true, inlineSurface)).not.toContain(
			"jabbu_open_thread",
		);

		started.store.ensureOrigin(inlineOrigin, join(home.config.homeDir, "sessions", "ch"));
		started.store.recordInbound({
			originKey: inlineOrigin,
			platformMessageId: `${CH}:${sf(2)}`,
			textRef: "피어 글",
			threadRef: `${CH}:${sf(2)}`,
			peerUserId: PEER,
		});
		expect(started.hostToolsFor(inlineOrigin).map((t) => t.name)).not.toContain("jabbu_open_thread");
		expect(started.floorsSurfaceFor(inlineOrigin).inlineChannel).toBeUndefined();
	});
});

describe("jabbu_open_thread permalink failure", () => {
	test("a permalink failure still hands off, without a link, and logs permalink_failed", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-handoff-permalink-"));
		try {
			const logs: string[] = [];
			const log = createLogger({ sink: (line) => logs.push(line), clock: { now: () => Date.now() }, redact });
			const store = openStore({
				timezone: "Asia/Seoul",
				path: join(dir, "jabbu.db"),
				clock: { now: () => Date.now() },
				redact,
			});
			try {
				const originKey = `discord/ch/${CH}`;
				const threadRef = `${CH}:${sf(7001)}`;
				const port: ChannelPort = {
					platform: "discord",
					post: async () => {
						throw new Error("unused");
					},
					edit: async () => undefined,
					react: async () => undefined,
					uploadFile: async () => {
						throw new Error("unused");
					},
					permalink: async () => {
						throw new Error("discord read failed");
					},
					mentionUser: (userId) => `<@${userId}>`,
					openThread: async () => undefined,
				};
				const ctx = {
					options: { config: { homeDir: dir, channels: { discord: { inlineReplyChannels: [CH] } } } },
					channels: registryOf(port),
					log,
					store,
					router: undefined,
				} as unknown as DaemonContext;
				store.ensureOrigin(originKey, join(dir, "sessions", "ch"));
				store.recordInbound({
					originKey,
					platformMessageId: `${CH}:${sf(7001)}`,
					textRef: "원본 요청",
					threadRef,
				});
				const [tool] = buildOpenThreadTool(ctx, originKey);
				if (tool === undefined) throw new Error("jabbu_open_thread missing");
				const reply = await tool.execute({ title: "분석" }, { signal: new AbortController().signal });
				expect(reply).toContain("handed off");
				expect(reply).not.toContain("https://");
				expect(logs.some((line) => line.includes("permalink_failed"))).toBe(true);
			} finally {
				store.close();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("jabbu_open_thread daemon handoff", () => {
	test("opens thread on owner's inline message, dispatches isolated thread session idempotently, and isolates replies", async () => {
		const seenChannel = Promise.withResolvers<FakeOmpDriver>();
		const seenThread = Promise.withResolvers<FakeOmpDriver>();
		onDriver = (origin, driver) => {
			if (origin === `discord/ch/${CH}`) seenChannel.resolve(driver);
			if (origin === `discord/ch/${CH}/t/${sf(9001)}`) seenThread.resolve(driver);
		};
		const started = await boot([CH]);

		await transport.emitMessage(ownerMsg(9001, "구조 분석해서 개선해줘"));
		await transport.waitForPosts((text) => text.startsWith("⏳ 작업 중"));
		const channelDriver = await seenChannel.promise;

		expect(transport.calls.filter((c) => c.method === "startThread")).toHaveLength(0);
		const statusPost = transport.posts((text) => text.startsWith("⏳ 작업 중"))[0];
		expect(statusPost?.channelId).toBe(CH);
		expect(statusPost?.messageReference).toEqual({ messageId: sf(9001) });

		const tool = started.hostToolsFor(`discord/ch/${CH}`).find((candidate) => candidate.name === "jabbu_open_thread");
		if (!tool) throw new Error("jabbu_open_thread missing");

		const firstReply = await tool.execute(
			{ title: "구조 개선 분석", handoff: "코드 확인 후 스펙 작성" },
			{ signal: new AbortController().signal },
		);
		expect(firstReply).toContain(`discord/ch/${CH}/t/${sf(9001)}`);
		expect(firstReply).toContain("handed off");
		expect(transport.calls.filter((c) => c.method === "startThread")).toEqual([
			{ method: "startThread", channelId: CH, messageId: sf(9001), name: "구조 개선 분석", id: sf(9001) },
		]);

		const threadDriver = await seenThread.promise;
		const threadInbound = started.store.getInbound(`${CH}:${sf(9001)}#handoff`);
		expect(threadInbound?.originKey).toBe(`discord/ch/${CH}/t/${sf(9001)}`);
		expect(threadInbound?.textRef).toContain("구조 분석해서 개선해줘");
		expect(threadInbound?.textRef).toContain("[메인 채널에서 스레드로 넘긴 작업 메모]\n코드 확인 후 스펙 작성");

		// Idempotent on repeat calls for the same inline message.
		const secondReply = await tool.execute({ title: "구조 개선 분석" }, { signal: new AbortController().signal });
		expect(secondReply).toContain("already handed off");

		let resolveDelete!: () => void;
		const statusDeleted = new Promise<void>((resolve) => {
			resolveDelete = resolve;
		});
		const origDelete = transport.deleteMessage.bind(transport);
		transport.deleteMessage = async (args) => {
			await origDelete(args);
			if (args.messageId === statusPost?.id) resolveDelete();
		};

		channelDriver.release();
		await transport.waitForPosts((text) => echoes("구조 분석해서 개선해줘")(text));
		await statusDeleted;

		threadDriver.release();
		await transport.waitForPosts((text) => text.includes("코드 확인 후 스펙 작성"));

		const answers = transport.posts((text) => text.includes("ECHO "));
		expect(answers.length).toBeGreaterThanOrEqual(2);
		expect(answers.every((p) => p.channelId === sf(9001))).toBe(true);

		await transport.emitMessage(ownerMsg(9002, "추가 지시", sf(9001)));
		expect(started.store.getInbound(`${CH}:${sf(9002)}`)?.originKey).toBe(`discord/ch/${CH}/t/${sf(9001)}`);
		expect(started.store.getInbound(`${CH}:${sf(9002)}`)?.originKey).not.toBe(`discord/ch/${CH}`);
	});
});
