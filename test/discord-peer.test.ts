import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ChannelBinding } from "../src/channel/adapter";
import type { JabbuConfig } from "../src/config";
import { peerThreadContextBlock, type ThreadMessage } from "../src/core/mailbox-thread-context";
import { normalizePeerInbound, originKeyForMessage, threadRefOf } from "../src/core/normalize";
import { parseChatOrigin } from "../src/core/origin-key";
import type { Daemon } from "../src/daemon/daemon";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { writeFreeze } from "../src/ops/freeze";
import { redact } from "../src/redact";
import { type FloorsSurface, spawnSystemPrompt } from "../src/safety/prompt";
import { makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";

// Discord peer bots: a peer mention notifies the peer, the floors name the
// conversation platform's peers in its mention syntax, and a Discord peer request runs a turn end to end on the real
// ledger with the fake omp driver. Waits are on log lines and posts (bounded), never sleeps.
describe("discord-peer-bots", () => {
	const PEER = "200000000000000001";
	const STRANGER = "200000000000000009";
	const BOT = "500000000000000000";
	const GUILD = "300000000000000001";
	const CH = "111111111111111111";
	const WAIT_MS = 4_000;

	describe("allowedMentions (C)", () => {
		test("only the owner and peer bots named in the content are notified; parse stays empty", () => {
			const channel = new DiscordChannel(new WaitingDiscordTransport(), {
				ownerUserId: OWNER,
				peerBots: [{ userId: PEER }],
			});
			expect(channel.allowedMentions(`<@${PEER}> <@!${OWNER}> <@${STRANGER}> @everyone 검토`)).toEqual({
				parse: [],
				users: [OWNER, PEER],
			});
			expect(channel.allowedMentions(`<@${STRANGER}> 만`)).toEqual({ parse: [] });
		});

		test("r23 F6: a mention that lives only in an embed's description or fields still notifies", () => {
			const channel = new DiscordChannel(new WaitingDiscordTransport(), {
				ownerUserId: OWNER,
				peerBots: [{ userId: PEER }],
			});
			expect(channel.allowedMentions("요약…", [{ description: `오너 <@${OWNER}> 결정해 주세요.` }])).toEqual({
				parse: [],
				users: [OWNER],
			});
			expect(channel.allowedMentions("요약…", [{ fields: [{ name: "담당", value: `<@${PEER}> 확인` }] }])).toEqual({
				parse: [],
				users: [PEER],
			});
			expect(channel.allowedMentions("요약…", [{ description: `<@${STRANGER}> 만` }])).toEqual({ parse: [] });
			expect(channel.allowedMentions("요약…")).toEqual({ parse: [] });
		});

		test("r26 F3: a mention that lives only in an embed's title still notifies", () => {
			const channel = new DiscordChannel(new WaitingDiscordTransport(), {
				ownerUserId: OWNER,
				peerBots: [{ userId: PEER }],
			});
			expect(channel.allowedMentions("요약…", [{ title: `오너 <@${OWNER}> 결정해 주세요.` }])).toEqual({
				parse: [],
				users: [OWNER],
			});
			expect(channel.allowedMentions("요약…", [{ title: `<@${STRANGER}> 만` }])).toEqual({ parse: [] });
		});

		test("r50 F4: a mention that appears only inside a code fence or inline code does not notify", () => {
			const channel = new DiscordChannel(new WaitingDiscordTransport(), {
				ownerUserId: OWNER,
				peerBots: [{ userId: PEER }],
			});
			expect(channel.allowedMentions(`쓰려면 \`<@${OWNER}>\` 를 붙이세요`)).toEqual({ parse: [] });
			expect(channel.allowedMentions(`\`\`\`\n<@${OWNER}> 예시\n\`\`\``)).toEqual({ parse: [] });
			expect(channel.allowedMentions(`\`<@${PEER}>\` 말고 <@${OWNER}> 진짜`)).toEqual({
				parse: [],
				users: [OWNER],
			});
			// An embed mention still notifies when the content mention is only in code.
			expect(channel.allowedMentions(`\`<@${OWNER}>\``, [{ description: `오너 <@${PEER}> 결정해 주세요.` }])).toEqual({
				parse: [],
				users: [PEER],
			});
		});
	});

	let home: TestHome;
	let daemon: Daemon | undefined;
	let lines: string[];
	let waiters: Set<() => void>;
	let built: Array<{ origin: string; tools: string[]; driver: FakeOmpDriver }>;

	function waitForLog(done: () => boolean, what: string): Promise<void> {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const check = () => {
			if (!done()) return;
			clearTimeout(timer);
			waiters.delete(check);
			resolve();
		};
		const timer = setTimeout(() => {
			waiters.delete(check);
			reject(new Error(`timed out waiting for ${what}`));
		}, WAIT_MS);
		waiters.add(check);
		check();
		return promise;
	}

	async function boot(config: JabbuConfig, discord: WaitingDiscordTransport, hold = false): Promise<Daemon> {
		const sessions = new FakeSessionStore();
		const discordConfig = config.channels.discord;
		const channels: ChannelBinding[] = [
			new DiscordBinding(new DiscordChannel(discord, { ownerUserId: OWNER, peerBots: discordConfig?.peerBots }), {
				peerPartWaitMs: 0,
			}),
		];
		const clock = { now: () => Date.now() };
		const started = testDaemon({
			config,
			channels,
			clock,
			log: createLogger({
				sink: (line) => {
					lines.push(line);
					for (const waiter of [...waiters]) waiter();
				},
				clock,
				redact,
			}),
			bootId: "boot-discord-peer",
			stopDrainMs: 0,
			gateSweepMs: 0,
			taskSweepMs: 0,
			driverFactory: (origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: hold });
				built.push({ origin, tools: (daemon ?? started).hostToolsFor(origin).map((t) => t.name), driver });
				return driver;
			},
		});
		daemon = started;
		await started.start();
		return started;
	}

	function withPeers(): JabbuConfig {
		const config = home.config;
		const discord = config.channels.discord;
		if (discord === undefined) throw new Error("home without channels.discord");
		return {
			...config,
			channels: { ...config.channels, discord: { ...discord, peerBots: [{ userId: PEER, name: "떡" }] } },
		};
	}

	beforeEach(() => {
		home = makeHome("jabbu-discord-peer-");
		lines = [];
		waiters = new Set();
		built = [];
		daemon = undefined;
	});

	afterEach(async () => {
		for (const b of built) b.driver.release();
		await daemon?.stop();
		daemon = undefined;
		home.remove();
	});

	describe("floors peer line (D)", () => {
		function floors(originKey: string, surface: FloorsSurface): { text: string; dynamic: string[] } {
			const sessionDir = join(home.dir, "sessions", "e1");
			mkdirSync(sessionDir, { recursive: true });
			const logged: string[] = [];
			const text = spawnSystemPrompt({
				secretsDir: join(home.dir, "secrets"),
				originKey,
				sessionDir,
				surface,
				now: Date.now(),
				log: createLogger({ sink: (line) => logged.push(line), clock: { now: () => 0 }, redact }),
			});
			const dynamic = /floors_dynamic="?([^"\s]*)/.exec(
				logged.find((line) => line.includes("omp_spawn_prompt")) ?? "",
			)?.[1];
			return { text, dynamic: (dynamic ?? "").split(",").filter((name) => name !== "") };
		}

		test("Discord origins name channels.discord.peerBots as <@snowflake>", async () => {
			const made = await boot(withPeers(), new WaitingDiscordTransport());
			const discord = floors(
				`discord/ch/${CH}/t/700000000000000001`,
				made.floorsSurfaceFor(`discord/ch/${CH}/t/700000000000000001`),
			);
			expect(discord.text).toContain(`- 이 대화의 피어 봇: 떡 = <@${PEER}>`);
			expect(discord.dynamic).toContain("peers");
		});

		test("a platform without peers gets no line and no tag", async () => {
			const made = await boot(home.config, new WaitingDiscordTransport());
			const origin = `discord/ch/${CH}/t/700000000000000001`;
			expect(made.floorsSurfaceFor(origin).peers).toBeUndefined();
			const out = floors(origin, made.floorsSurfaceFor(origin));
			expect(out.text).not.toContain("이 대화의 피어 봇");
			expect(out.dynamic).not.toContain("peers");
			const empty = floors(origin, { peers: [] });
			expect(empty.text).not.toContain("이 대화의 피어 봇");
		});
	});

	describe("daemon: a Discord peer request (AC-5)", () => {
		test("opens a turn; a failed turn answers the peer in the same thread in Discord syntax; the origin is peerTouched", async () => {
			const discord = new WaitingDiscordTransport();
			discord.setChannel({ id: CH, type: 0, guildId: GUILD });
			const made = await boot(withPeers(), discord, true);
			const root = "700000000000000001";
			await discord.emitMessage({
				id: root,
				channel_id: CH,
				guild_id: GUILD,
				author: { id: PEER, bot: true },
				content: `<@${BOT}> 이 스펙 검토해 줘`,
				type: 0,
			});
			const origin = `discord/ch/${CH}/t/${root}`;
			await waitForLog(() => lines.some((line) => line.includes("event=turn_start")), "peer turn_start");
			expect(made.store.getInbound(`${CH}:${root}`)).toMatchObject({ peerUserId: PEER, originKey: origin });
			expect(discord.calls.filter((call) => call.method === "startThread")).toHaveLength(1);

			const failed = (text: string) => text.includes("응답 실패(");
			const posted = discord.waitForPosts(failed, 1, WAIT_MS);
			built[0]?.driver.abort();
			await posted;
			const [notice, ...rest] = discord.posts(failed);
			expect(rest).toEqual([]);
			expect(notice?.channelId).toBe(root);
			expect(notice?.content).toStartWith(`<@${PEER}> <@${BOT}> 응답 실패(aborted)`);
			expect(notice?.allowedMentions).toEqual({ parse: [], users: [PEER] });

			expect(made.peerTouched(origin)).toBe(true);
			expect(built[0]?.origin).toBe(origin);
			// The reduced set: no lane tool, which an untouched thread of the same channel has.
			expect(built[0]?.tools).not.toContain("jabbu_work_start");
			expect(made.hostToolsFor(`discord/ch/${CH}/t/700000000000000099`).map((t) => t.name)).toContain(
				"jabbu_work_start",
			);
		});

		test("frozen: the peer row is recorded and the thread is made, with no turn and no ⏳ status", async () => {
			writeFreeze(home.dir, { reason: "hold", by: "cli", now: Date.now() });
			const discord = new WaitingDiscordTransport();
			discord.setChannel({ id: CH, type: 0, guildId: GUILD });
			const made = await boot(withPeers(), discord);
			const root = "700000000000000011";
			await discord.emitMessage({
				id: root,
				channel_id: CH,
				guild_id: GUILD,
				author: { id: PEER, bot: true },
				content: `<@${BOT}> 이 스펙 검토해 줘`,
				type: 0,
			});
			expect(made.store.getInbound(`${CH}:${root}`)).toMatchObject({ state: "pending", peerUserId: PEER });
			expect(lines.filter((line) => line.includes("event=frozen_deferred"))).toHaveLength(1);
			expect(lines.some((line) => line.includes("event=turn_start"))).toBe(false);
			expect(discord.calls.filter((call) => call.method === "startThread")).toHaveLength(1);
			expect(discord.posts()).toEqual([]);
		});

		test("r26 F5: a peer post's huge embeds are capped before they reach the model", async () => {
			const discord = new WaitingDiscordTransport();
			discord.setChannel({ id: CH, type: 0, guildId: GUILD });
			const made = await boot(withPeers(), discord, true);
			const root = "700000000000000021";
			await discord.emitMessage({
				id: root,
				channel_id: CH,
				guild_id: GUILD,
				author: { id: PEER, bot: true },
				content: `<@${BOT}> 이 스펙 검토해 줘`,
				type: 0,
				embeds: Array.from({ length: 10 }, () => ({ description: "Q".repeat(4400) })),
			});
			await waitForLog(() => lines.some((line) => line.includes("event=turn_start")), "peer turn_start");
			const text = made.store.getInbound(`${CH}:${root}`)?.textRef ?? "";
			expect(text.match(/Q/g)?.length).toBeLessThanOrEqual(2000);
			expect(text).not.toContain("Q".repeat(501));
		});

		test("a peer reply in a thread the owner's clean child already runs in reuses that child: no restart (AC-1)", async () => {
			const discord = new WaitingDiscordTransport();
			discord.setChannel({ id: CH, type: 0, guildId: GUILD });
			await boot(withPeers(), discord);
			const root = "700000000000000002";
			await discord.emitMessage({
				id: root,
				channel_id: CH,
				guild_id: GUILD,
				author: { id: OWNER },
				content: `<@${BOT}> 오너 질문`,
				type: 0,
			});
			const origin = `discord/ch/${CH}/t/${root}`;
			await waitForLog(() => lines.some((line) => line.includes("event=turn_start")), "owner turn_start");
			expect(built.map((b) => b.origin)).toEqual([origin]);
			expect(built[0]?.tools).toContain("jabbu_work_start");
			await discord.waitForPosts((text) => text.startsWith("ECHO "), 1, WAIT_MS);

			discord.setChannel({ id: root, type: 11, parentId: CH, guildId: GUILD });
			await discord.emitMessage({
				id: "700000000000000003",
				channel_id: root,
				guild_id: GUILD,
				author: { id: PEER, bot: true },
				content: `<@${BOT}> 검토`,
				type: 0,
			});
			await waitForLog(
				() => lines.filter((line) => line.includes("event=turn_start")).length >= 2,
				"peer turn_start on the same child",
			);
			expect(daemon?.peerTouched(origin)).toBe(true);
			expect(built.map((b) => b.origin)).toEqual([origin]);
		});
	});
});

// Discord peer bots, core side: the peer inbound carries the keys its adapter
// built and the peer thread context compares 19-digit snowflakes exactly.
describe("discord-peer-core", () => {
	const CONV = "345678901234567890";
	const SELF = "456789012345678901";
	const PEER = "567890123456789012";
	const OWNER = "678901234567890123";

	describe("normalizePeerInbound with Discord keys", () => {
		test("keeps the adapter's keys, so a Discord thread origin reads back as Discord", () => {
			const id = "1300000000000000000";
			const out = normalizePeerInbound({
				peer: { userId: PEER, name: "떡" },
				text: "검토 부탁",
				quoted: [],
				platformMessageId: threadRefOf(CONV, id),
				originKey: originKeyForMessage(CONV, "channel", id, undefined, "", "discord"),
				threadRef: threadRefOf(CONV, id),
			});
			if (!out.accept) throw new Error("rejected");
			expect(parseChatOrigin(out.inbound.originKey)).toEqual({
				platform: "discord",
				kind: "ch",
				conversationId: CONV,
				threadId: id,
			});
			expect(out.inbound.threadRef).toBe(`${CONV}:${id}`);
			expect(out.inbound.platformMessageId).toBe(`${CONV}:${id}`);
		});
	});

	describe("peerThreadContextBlock with snowflakes", () => {
		test("an attachment note in the root and in a peer post is washed, not handed to the peer live", () => {
			const note = "[첨부: /home/dev/.jabbu/media/inbound/111_222/doc_1.txt (text/plain)]";
			const x = 1300000000000000000n;
			const messages: ThreadMessage[] = [
				{ ts: "1299999999999990000", text: `root\n${note}`, user: OWNER, at: 1_700_000_000_000 },
				{ ts: String(x), text: "self last post", user: SELF, botId: SELF, at: 1_700_000_001_000 },
				{ ts: String(x + 1n), text: `peer note\n${note}`, user: PEER, botId: PEER, at: 1_700_000_002_000 },
				{ ts: String(x + 2n), text: "current request", user: PEER, botId: PEER, at: 1_700_000_003_000 },
			];
			const block = peerThreadContextBlock(
				messages,
				SELF,
				String(x + 2n),
				`${CONV}:1299999999999990000`,
				"0123456789abcdef",
			);
			expect(block).not.toBeNull();
			expect(block).toContain("과거 첨부");
			expect(block).toContain("doc_1.txt");
			expect(block).not.toContain("/home/dev");
			expect(block).not.toContain("[첨부: ");
		});

		test("ids one apart past 2^53 stay ordered: the peer post after this bot's last one is in, the rest out", () => {
			// 1.3e18 is a multiple of 256 (the double spacing there): X, X+1 and X+2 all read as the same Number.
			const x = 1300000000000000000n;
			const messages: ThreadMessage[] = [
				{ ts: "1299999999999990000", text: "root by owner", user: OWNER, at: 1_700_000_000_000 },
				{ ts: String(x), text: "self last post", user: SELF, botId: SELF, at: 1_700_000_001_000 },
				{ ts: String(x + 1n), text: "peer follow-up", user: PEER, botId: PEER, at: 1_700_000_002_000 },
				{ ts: String(x + 2n), text: "current request", user: PEER, botId: PEER, at: 1_700_000_003_000 },
			];
			const block = peerThreadContextBlock(
				messages,
				SELF,
				String(x + 2n),
				`${CONV}:1299999999999990000`,
				"0123456789abcdef",
			);
			expect(block).not.toBeNull();
			expect(block).toContain("root by owner");
			expect(block).toContain("peer follow-up");
			expect(block).not.toContain("self last post");
			expect(block).not.toContain("current request");
			// The time shown is the message's own `at`, not the id read as epoch seconds.
			expect(block).toContain(new Date(1_700_000_002_000).toISOString());
		});

		test("a long thread keeps the root: the 30-message cap cuts the oldest after the root, not the root", () => {
			const x = 1300000000000000000n;
			const messages: ThreadMessage[] = [
				{ ts: "1299999999999990000", text: "ROOT-QUESTION", user: OWNER, at: 1_700_000_000_000 },
				...Array.from({ length: 39 }, (_, i) => ({
					ts: String(x + BigInt(i)),
					text: `peer-${i}`,
					user: PEER,
					botId: PEER,
					at: 1_700_000_001_000 + i * 1000,
				})),
				{ ts: String(x + 39n), text: "current request", user: PEER, botId: PEER, at: 1_700_000_040_000 },
			];
			const block = peerThreadContextBlock(
				messages,
				SELF,
				String(x + 39n),
				`${CONV}:1299999999999990000`,
				"0123456789abcdef",
			);
			expect(block).not.toBeNull();
			expect(block).toContain("ROOT-QUESTION");
			expect(block).toContain("peer-38");
			expect(block).toContain("peer-10");
			expect(block).not.toContain("peer-0");
			expect(block).not.toContain("peer-9");
			expect(block).not.toContain("current request");
			expect(block?.match(/peer-\d+/g)).toHaveLength(29); // root + the newest 29 after it
		});

		test("a thread over 16KB keeps the root: the byte trim cuts the oldest after the root first", () => {
			const x = 1300000000000000000n;
			const messages: ThreadMessage[] = [
				{ ts: "1299999999999990000", text: "ROOT-QUESTION", user: OWNER, at: 1_700_000_000_000 },
				...[0, 1, 2, 3, 4].map((i) => ({
					ts: String(x + BigInt(i)),
					text: `peer-${i}-${"x".repeat(3990)}`,
					user: PEER,
					botId: PEER,
					at: 1_700_000_001_000 + i * 1000,
				})),
				{ ts: String(x + 5n), text: "current request", user: PEER, botId: PEER, at: 1_700_000_006_000 },
			];
			const block = peerThreadContextBlock(
				messages,
				SELF,
				String(x + 5n),
				`${CONV}:1299999999999990000`,
				"0123456789abcdef",
			);
			expect(block).not.toBeNull();
			expect(block).toContain("ROOT-QUESTION");
			expect(block).toContain("peer-4-");
			expect(block).toContain("peer-1-");
			expect(block).not.toContain("peer-0-");
			expect(block).not.toContain("current request");
		});
	});
});
