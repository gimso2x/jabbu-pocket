import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { join } from "node:path";
import { snowflakeAt } from "../src/channel/discord-ids";
import type { CoreSink, DeliverySource } from "../src/channel/types";
import type { JabbuConfig } from "../src/config";
import type { DiscordAdapter } from "../src/discord/adapter";
import { DiscordBackfill } from "../src/discord/backfill";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import type { DiscordMessageEvent } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { makeHome, OWNER, type TestHome } from "./helpers/bot-home";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

// A thread Discord has not finished creating answers 404 for a moment: its posts must survive that. Retry timers are
// fired by hand.
const BOT = "500000000000000000";
const PEER = "700000000000000007";
const GUILD = "300000000000000001";
const CH = "111111111111111111";
const LOG = "222222222222222222";
const THREAD = "444444444444444444";
const QUARANTINE = `bfq:dc:${THREAD}`;

let home: TestHome;
let config: JabbuConfig;
let store: Store;
let transport: FakeDiscordTransport;
let logs: string[];
let inbound: string[];
let peerInbound: Array<{ id: string; text: string }>;
let pending: Set<() => void>;
let onPeerArrived: () => void;
let adapter: DiscordAdapter | undefined;

const timers = {
	set: (fn: () => void) => {
		pending.add(fn);
		return fn;
	},
	clear: (handle: unknown) => void pending.delete(handle as () => void),
};

const log = () => createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact });
const noDeliveries: DeliverySource = { claimDue: () => [], confirm: () => {}, fail: () => {}, defer: () => {} };

function core(): CoreSink {
	const seen = new Set<string>();
	const take = (id: string, record: () => void) => {
		if (seen.has(id)) return { duplicate: true };
		seen.add(id);
		record();
		return undefined;
	};
	return {
		onInbound: (m) => take(m.platformMessageId, () => inbound.push(m.platformMessageId)),
		onPeerInbound: (m) =>
			take(m.platformMessageId, () => peerInbound.push({ id: m.platformMessageId, text: m.text })) ?? {},
		onPeerArrived: () => onPeerArrived(),
		onCommand: () => undefined,
		onAction: () => {},
	};
}

async function boot(peerPartWaitMs = 0): Promise<DiscordAdapter> {
	const binding = new DiscordBinding(
		new DiscordChannel(transport, { ownerUserId: OWNER, peerBots: config.channels.discord?.peerBots }),
		{ backfillTimers: timers, peerPartWaitMs },
	);
	adapter = binding.createAdapter({
		core: core(),
		deliveries: noDeliveries,
		clock: { now: () => Date.now() },
		log: log(),
		config,
		store,
		detach: () => {},
	}) as DiscordAdapter;
	await adapter.start();
	return adapter;
}

async function recover(a: DiscordAdapter): Promise<void> {
	a.recover();
	await a.recoveryIdle();
}

/** Fires the single pending retry timer and waits for the pass it starts. */
async function fireRetry(idle: () => Promise<void>): Promise<void> {
	expect(pending.size).toBe(1);
	const [fire] = pending;
	pending.clear();
	fire?.();
	await idle();
}

function post(channel: string, offset: number, author: string, content: string): DiscordMessageEvent {
	const id = snowflakeAt(Date.now() - 10_000 + offset);
	return { id, channel_id: channel, guild_id: GUILD, author: { id: author }, content, type: 0 };
}

/** The thread becomes readable and its history holds `posts`. */
function appear(posts: DiscordMessageEvent[]): void {
	transport.setChannel({ id: THREAD, type: 11, parentId: CH, guildId: GUILD });
	transport.history.set(THREAD, posts);
}

const attempts = () =>
	logs.filter((l) => l.includes("event=backfill_new_channel_retry")).map((l) => /attempt=(\d+)/.exec(l)?.[1]);

beforeEach(() => {
	home = makeHome("jabbu-discord-grace-");
	config = {
		...home.config,
		channels: {
			...home.config.channels,
			discord: {
				...(home.config.channels.discord as NonNullable<JabbuConfig["channels"]["discord"]>),
				peerBots: [{ userId: PEER, name: "peer" }],
				logChannelId: LOG,
			},
		},
	};
	store = openStore({ path: join(home.dir, "test.db"), clock: { now: () => Date.now() }, redact });
	transport = new FakeDiscordTransport({ botUserId: BOT });
	transport.setChannel({ id: CH, type: 0, guildId: GUILD });
	logs = [];
	inbound = [];
	peerInbound = [];
	pending = new Set();
	onPeerArrived = () => {};
});

afterEach(async () => {
	jest.useRealTimers();
	await adapter?.stop();
	adapter = undefined;
	store.close();
	home.remove();
});

describe("new thread lookup grace", () => {
	test("a burst of owner posts in a not-yet-readable thread is not quarantined and each is taken once", async () => {
		const a = await boot();
		const posts = [1, 2, 3].map((n) => post(THREAD, n, OWNER, `<@${BOT}> 메시지 ${n}`));
		for (const message of posts) {
			await transport.emitMessage(message);
			await a.recoveryIdle();
		}
		expect(store.getCursor(QUARANTINE)).toBeUndefined();
		expect(attempts()).toEqual(["1"]);
		appear(posts);
		await fireRetry(() => a.recoveryIdle());
		await recover(a);
		expect(inbound).toEqual(posts.map((m) => `${CH}:${m.id}`));
	});

	test("a channel that stays unknown is quarantined after its timer reads, whatever full passes run between", async () => {
		const a = await boot();
		await transport.emitMessage(post(THREAD, 1, OWNER, `<@${BOT}> 없는 곳`));
		await a.recoveryIdle();
		for (let timerRead = 1; timerRead <= 2; timerRead++) {
			await recover(a);
			await recover(a);
			expect(store.getCursor(QUARANTINE)).toBeUndefined();
			await fireRetry(() => a.recoveryIdle());
		}
		expect(store.getCursor(QUARANTINE)).toBeDefined();
		expect(attempts()).toEqual(["1", "2"]);
		expect(pending.size).toBe(0);
	});

	test("a timer that fires during a pass counts as one read", async () => {
		let held: Promise<void> | undefined;
		let asked = () => {};
		const backfill = new DiscordBackfill({
			transport: { listMessages: async () => [] },
			cursors: store,
			log: log(),
			now: () => Date.now(),
			targets: () => [{ channelId: THREAD }],
			ready: async () => true,
			locate: async () => {
				asked();
				await held;
				return undefined;
			},
			ingest: async () => "recorded",
			timers,
		});
		backfill.noteNewChannel(THREAD);
		backfill.trigger();
		await backfill.waitForIdle();
		const gate = Promise.withResolvers<void>();
		const reading = Promise.withResolvers<void>();
		held = gate.promise;
		asked = reading.resolve;
		backfill.trigger();
		await reading.promise;
		await fireRetry(async () => {});
		gate.resolve();
		await backfill.waitForIdle();
		expect(store.getCursor(QUARANTINE)).toBeUndefined();
		expect(attempts()).toEqual(["1", "2"]);
		expect(pending.size).toBe(1);
	});

	test("a read that finishes after stop() does not quarantine the channel", async () => {
		const gate = Promise.withResolvers<void>();
		const reading = Promise.withResolvers<void>();
		const backfill = new DiscordBackfill({
			transport: { listMessages: async () => [] },
			cursors: store,
			log: log(),
			now: () => Date.now(),
			targets: () => [{ channelId: THREAD }],
			ready: async () => true,
			locate: async () => {
				reading.resolve();
				await gate.promise;
				return undefined;
			},
			ingest: async () => "recorded",
			timers,
		});
		backfill.noteNewChannel(THREAD);
		backfill.trigger();
		await reading.promise;
		backfill.stop();
		gate.resolve();
		await backfill.waitForIdle();
		expect(store.getCursor(QUARANTINE)).toBeUndefined();
		expect(pending.size).toBe(0);
	});

	test("a peer mention in a not-yet-readable thread is taken once when the thread appears", async () => {
		const a = await boot();
		const message = post(THREAD, 1, PEER, `<@${BOT}> 확인 부탁`);
		await transport.emitMessage(message);
		await a.recoveryIdle();
		expect(store.getCursor(QUARANTINE)).toBeUndefined();
		appear([message]);
		await fireRetry(() => a.recoveryIdle());
		await recover(a);
		expect(peerInbound.map((m) => m.id)).toEqual([`${CH}:${message.id}`]);
	});

	test("recovery joins the live gather of a failed peer mention, so a later part is kept and nothing repeats", async () => {
		const a = await boot(60_000);
		const head = post(THREAD, 1, PEER, `<@${BOT}> 첫 조각`);
		jest.useFakeTimers();
		// The live post fails its lookup and leaves its gather open; the recovery that follows still finds no thread.
		await transport.emitMessage(head);
		await a.recoveryIdle();
		const arrived = Promise.withResolvers<void>();
		onPeerArrived = arrived.resolve;
		appear([head]);
		a.recover();
		await Promise.race([arrived.promise, a.recoveryIdle()]);
		await transport.emitMessage(post(THREAD, 2, PEER, "둘째 조각"));
		jest.advanceTimersByTime(60_000);
		await a.recoveryIdle();
		expect(peerInbound).toHaveLength(1);
		expect(peerInbound[0]?.text).toContain("첫 조각");
		expect(peerInbound[0]?.text).toContain("둘째 조각");
	});

	test("a peer mention in the unreadable log channel enrols nothing", async () => {
		const a = await boot();
		await transport.emitMessage(post(LOG, 1, PEER, `<@${BOT}> 기록`));
		await a.recoveryIdle();
		expect(store.getCursor(`dc:${LOG}`)).toBeUndefined();
		expect(pending.size).toBe(0);
		expect(peerInbound).toEqual([]);
	});

	test("an unmentioned peer post in an unreadable thread enrols nothing", async () => {
		const a = await boot();
		await transport.emitMessage(post(THREAD, 1, PEER, "혼잣말"));
		await a.recoveryIdle();
		expect(store.getCursor(`dc:${THREAD}`)).toBeUndefined();
		expect(pending.size).toBe(0);
		expect(logs.some((l) => l.includes("event=inbound_failed"))).toBe(false);
	});
});
