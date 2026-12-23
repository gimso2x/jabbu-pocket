// Recovery comes back by itself after a transient failure, and never runs a message the live path already judged and dropped.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { BOOTSTRAP_LOOKBACK_MS } from "../src/channel/backfill";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import { snowflakeAt } from "../src/channel/discord-ids";
import type { CoreSink } from "../src/channel/types";
import type { DiscordAdapter } from "../src/discord/adapter";
import { discordBackfillTargets } from "../src/discord/backfill-targets";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import type { DiscordMessageEvent } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { makeHome, OWNER, type TestHome } from "./helpers/bot-home";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

const BOT = "500000000000000000";
const PEER = "200000000000000001";
const STRANGER = "100000000000000002";
const GUILD = "300000000000000001";
const CH = "111111111111111111";
const DM = "123456789012345678";
const DM2 = "123456789012345679";
const THREAD = "222222222222222222";
const NOW = 1_800_000_000_000;
const id = (msAgo: number) => snowflakeAt(NOW - msAgo);
const WATERMARK = id(3_600_000);

interface Timer {
	at: number;
	fn: () => unknown;
}

let home: TestHome;
let store: Store;
let transport: FakeDiscordTransport;
let taken: string[];
let known: Set<string>;
let cards: Set<string>;
let now: number;
let timers: Set<Timer>;
let delays: number[];

function core(): CoreSink {
	return {
		onInbound: (message) => {
			if (store.getInbound(message.platformMessageId) !== undefined) return { duplicate: true };
			taken.push(message.platformMessageId);
			store.ensureOrigin(message.originKey, join(home.dir, "s"));
			store.recordInbound({ ...message, textRef: message.text });
			return undefined;
		},
		onPeerInbound: () => ({ dropped: "peer_hop_cap" }),
		onCardReply: ({ threadRef }) => (cards.has(threadRef) ? { kind: "duplicate" } : undefined),
		knowsThread: (threadRef) => known.has(threadRef),
		hasInbound: (platformMessageId) => store.getInbound(platformMessageId) !== undefined,
		onCommand: () => undefined,
		onAction: () => {},
	};
}

async function boot(): Promise<DiscordAdapter> {
	const binding = new DiscordBinding(new DiscordChannel(transport, { ownerUserId: OWNER }), {
		peerPartWaitMs: 0,
		backfillTimers: {
			set: (fn, ms) => {
				const timer = { at: now + ms, fn };
				delays.push(ms);
				timers.add(timer);
				return timer;
			},
			clear: (handle) => void timers.delete(handle as Timer),
		},
	});
	const discord = home.config.channels.discord;
	if (discord === undefined) throw new Error("no discord config");
	const adapter = binding.createAdapter({
		core: core(),
		deliveries: { claimDue: () => [], confirm: () => {}, fail: () => {}, defer: () => {} },
		clock: { now: () => now },
		log: createLogger({ sink: () => {}, clock: { now: () => 0 }, redact }),
		config: {
			...home.config,
			channels: {
				discord: { ...discord, peerBots: [{ userId: PEER, name: "peer" }] },
			},
		},
		store,
		detach: () => {},
	}) as DiscordAdapter;
	await adapter.start();
	return adapter;
}

/** Fires the timers due within `ms`, then waits for the passes they started. */
async function advance(adapter: DiscordAdapter, ms: number): Promise<void> {
	now += ms;
	for (const timer of [...timers]) {
		if (timer.at > now || !timers.delete(timer)) continue;
		timer.fn();
	}
	await adapter.recoveryIdle();
}

async function recover(adapter: DiscordAdapter): Promise<void> {
	adapter.recover();
	await adapter.recoveryIdle();
}

const dm = (messageId: string, channel = DM): DiscordMessageEvent => ({
	id: messageId,
	channel_id: channel,
	author: { id: OWNER },
	content: "질문",
	type: 0,
});
const inThread = (
	messageId: string,
	content: string,
	extra: Partial<DiscordMessageEvent> = {},
): DiscordMessageEvent => ({
	id: messageId,
	channel_id: THREAD,
	guild_id: GUILD,
	author: { id: OWNER },
	content,
	type: 0,
	...extra,
});
const reads = (channel?: string) =>
	transport.calls.filter((c) => c.method === "listMessages" && (channel === undefined || c.channelId === channel))
		.length;
const marks = () => store.listCursorKeys("bfs:");

beforeEach(() => {
	home = makeHome("jabbu-discord-backfill-marks-");
	now = NOW;
	store = openStore({ path: join(home.dir, "test.db"), clock: { now: () => now }, redact });
	transport = new FakeDiscordTransport({ botUserId: BOT });
	transport.setChannel({ id: CH, type: 0, guildId: GUILD });
	transport.setChannel({ id: THREAD, type: 11, parentId: CH, guildId: GUILD });
	transport.setChannel({ id: DM, type: 1 });
	transport.setChannel({ id: DM2, type: 1 });
	taken = [];
	known = new Set();
	cards = new Set();
	timers = new Set();
	delays = [];
});

afterEach(() => {
	store.close();
	home.remove();
});

describe("일시 오류 뒤 복구 다시 예약", () => {
	beforeEach(() => {
		for (const channel of [DM, DM2]) {
			store.setCursor(`dc:${channel}`, WATERMARK);
			transport.history.set(channel, [dm(id(1000), channel)]);
		}
	});

	test("429 뒤 정해진 시간이 지나면 멈춘 채널과 남은 채널을 읽는다", async () => {
		const adapter = await boot();
		transport.failNext.listMessages = [new DiscordRateLimitedError(60_000)];
		await recover(adapter);
		expect(taken).toEqual([]);
		expect(timers.size).toBe(2);
		await advance(adapter, 59_999);
		expect(reads()).toBe(1);
		await advance(adapter, 1);
		expect(taken.sort()).toEqual([`${DM}:${id(1000)}`, `${DM2}:${id(1000)}`]);
		expect(timers.size).toBe(0);
	});

	test("5xx 로 읽지 못한 채널만 점점 늦춰 다시 읽고, 성공하면 간격이 처음으로 돌아간다", async () => {
		const adapter = await boot();
		const fail = () => new DiscordCallError("ambiguous", "discord_http_502", 502);
		transport.failNext.listMessages = [fail()];
		await recover(adapter);
		// A second trigger while the retry is pending adds no second timer.
		transport.failNext.listMessages = [fail()];
		await recover(adapter);
		expect(timers.size).toBe(1);
		const first = delays[0] ?? 0;
		transport.failNext.listMessages = [fail()];
		await advance(adapter, first);
		expect(delays[1]).toBe(first * 2);
		const before = reads(DM2);
		await advance(adapter, delays[1] ?? 0);
		expect(reads(DM2)).toBe(before);
		expect(taken).toHaveLength(2);
		expect(timers.size).toBe(0);
		transport.failNext.listMessages = [fail()];
		await recover(adapter);
		expect(delays.at(-1)).toBe(first);
	});

	test("메시지 처리의 일시 실패도 다시 읽고, 같은 실패가 이어져도 간격에 상한이 있다", async () => {
		store.deleteCursor(`dc:${DM2}`);
		const adapter = await boot();
		let failures = 12;
		const record = store.recordInbound.bind(store);
		store.recordInbound = (input) => {
			if (failures-- > 0) throw new Error("SQLITE_BUSY: database is locked");
			return record(input);
		};
		await recover(adapter);
		for (let i = 0; i < 12; i++) await advance(adapter, delays.at(-1) ?? 0);
		expect(Math.max(...delays)).toBeLessThanOrEqual(5 * 60_000);
		expect(delays.at(-1)).toBe(delays.at(-2));
		expect(timers.size).toBe(0);
	});

	test("종료하면 예약이 모두 취소되고 그 뒤로는 읽지 않는다", async () => {
		const adapter = await boot();
		transport.failNext.listMessages = [new DiscordRateLimitedError(1000)];
		await recover(adapter);
		const pending = [...timers];
		await adapter.stop();
		expect(timers.size).toBe(0);
		for (const timer of pending) timer.fn();
		await recover(adapter);
		expect(reads()).toBe(1);
		expect(timers.size).toBe(0);
	});

	test("읽을 수 없어 격리한 채널은 다시 예약하지 않는다", async () => {
		store.deleteCursor(`dc:${DM2}`);
		const adapter = await boot();
		transport.failNext.listMessages = [new DiscordCallError("definitive", "discord_http_403", 403, 50001)];
		await recover(adapter);
		expect(store.getCursor(`bfq:dc:${DM}`)).toBeDefined();
		expect(timers.size).toBe(0);
	});
});

describe("실시간에 버린 글은 복구가 다시 실행하지 않는다", () => {
	beforeEach(() => {
		store.setCursor(`dc:${THREAD}`, WATERMARK);
	});

	const replay = async (messages: DiscordMessageEvent[]) => {
		transport.history.set(THREAD, messages);
		const restarted = await boot();
		await recover(restarted);
	};

	test("모르는 스레드라 버린 글은 봇이 그 스레드를 알게 된 뒤 재시작해도 실행하지 않는다", async () => {
		const note = inThread(id(2000), "메모");
		const adapter = await boot();
		await adapter.handleMessage(note);
		await adapter.stop();
		known.add(`${CH}:${THREAD}`);
		await replay([note]);
		expect(taken).toEqual([]);
	});

	test("끊긴 사이의 멘션은 뒤에 온 글이 먼저 버려져도 정확히 한 번 실행한다", async () => {
		const missed = inThread(id(3000), `<@${BOT}> 해줘`);
		const later = inThread(id(2000), "메모");
		const adapter = await boot();
		await adapter.handleMessage(later);
		known.add(`${CH}:${THREAD}`);
		transport.history.set(THREAD, [missed, later]);
		await recover(adapter);
		await recover(adapter);
		expect(taken).toEqual([`${CH}:${missed.id}`]);
	});

	test("멘션 없는 피어 글과 상한에 걸린 피어 글도 다시 실행하지 않는다", async () => {
		const plain = inThread(id(3000), "보고", { author: { id: PEER, bot: true } });
		const capped = inThread(id(2000), `<@${BOT}> 더`, { author: { id: PEER, bot: true } });
		const adapter = await boot();
		await adapter.handleMessage(plain);
		await adapter.handleMessage(capped);
		expect(marks()).toEqual([`bfs:dc:${THREAD}:${plain.id}`, `bfs:dc:${THREAD}:${capped.id}`]);
	});

	test("열린 카드가 거절한 답장은 카드가 닫힌 뒤에도 실행하지 않는다", async () => {
		known.add(`${CH}:${THREAD}`);
		cards.add(`${CH}:${THREAD}`);
		const reply = inThread(id(2000), "글쎄");
		const adapter = await boot();
		await adapter.handleMessage(reply);
		cards.clear();
		await replay([reply]);
		expect(taken).toEqual([]);
	});

	test("모르는 사람과 봇 자신의 글에는 표시를 남기지 않고, 실시간으로 못 받은 멘션은 실행한다", async () => {
		const adapter = await boot();
		await adapter.handleMessage(inThread(id(3000), "안녕", { author: { id: STRANGER } }));
		await adapter.handleMessage(inThread(id(2500), "답", { author: { id: BOT, bot: true } }));
		expect(marks()).toEqual([]);
		const missed = inThread(id(2000), `<@${BOT}> 해줘`);
		await replay([missed]);
		expect(taken).toEqual([`${CH}:${missed.id}`]);
	});

	test("표시는 커서가 지났거나, 커서 없이 하루가 넘으면 지우고, 커서 뒤의 것은 남긴다", async () => {
		const passed = `bfs:dc:${DM}:${id(5000)}`;
		const old = `bfs:dc:${DM2}:${id(BOOTSTRAP_LOOKBACK_MS + 1000)}`;
		const fresh = `bfs:dc:${DM2}:${id(1000)}`;
		for (const key of [passed, old, fresh]) store.setCursor(key, "1");
		store.setCursor(`dc:${DM}`, id(5000));
		const stale = `bfs:dc:${CH}:${id(BOOTSTRAP_LOOKBACK_MS * 2)}`;
		store.setCursor(stale, "1");
		store.setCursor(`dc:${CH}`, id(BOOTSTRAP_LOOKBACK_MS * 3));
		const adapter = await boot();
		await recover(adapter);
		expect(marks()).toEqual([stale, fresh]);
	});

	test("표시 키는 복구할 채널로 읽히지 않는다", () => {
		store.setCursor(`bfs:dc:${DM}:${id(1000)}`, "1");
		expect(discordBackfillTargets(store).map((t) => t.channelId)).toEqual([THREAD]);
	});
});
