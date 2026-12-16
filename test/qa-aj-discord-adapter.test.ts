import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import { snowflakeAt } from "../src/channel/discord-ids";
import type { CoreSink, DeliverySource, InboundMessage, PeerInboundMessage } from "../src/channel/types";
import { DiscordAdapter, type DiscordAdapterOptions } from "../src/discord/adapter";
import { type BackfillCursors, type BackfillTarget, snowflakeTime } from "../src/discord/backfill";
import { DiscordChannel } from "../src/discord/channel";
import {
	DiscordGatewayFatalError,
	type DiscordHandlers,
	type DiscordMessageEvent,
	type DiscordMessageUpdate,
} from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";

// QA AJ, Discord adapter: a new channel's first message whose lookup failed is recovered, a backfilled head joins the
// live peer gather, a start that fails after `start()` returned reaches onFatal once, a backfilled edit of a message the
// bot never took is no command, an edit keeps its original's addressing, and a rate-limited peer thread is retried.
const OWNER = "100000000000000001";
const PEER = "400000000000000009";
const BOT = "500000000000000000";
const GUILD = "300000000000000001";
const CH = "111111111111111111";
const NEW_CH = "111111111111111112";
const LOG_CH = "111111111111111113";
const DM = "123456789012345678";
/** Every message is posted this long before the clock; the recovery's bootstrap window (a day) reaches it. */
const T0 = 1_800_000_000_000;

let transport: FakeDiscordTransport;
let inbound: InboundMessage[];
let peerInbound: PeerInboundMessage[];
let logs: string[];
let failures: number;
let seq: number;
let made: DiscordAdapter | undefined;

const noDeliveries: DeliverySource = { claimDue: () => [], confirm: () => {}, fail: () => {}, defer: () => {} };

function core(): CoreSink {
	const seen = new Set<string>();
	return {
		onInbound: (message) => {
			if (seen.has(message.platformMessageId)) return { duplicate: true };
			seen.add(message.platformMessageId);
			inbound.push(message);
			return undefined;
		},
		onPeerInbound: (message) => {
			if (seen.has(message.platformMessageId)) return { duplicate: true };
			seen.add(message.platformMessageId);
			peerInbound.push(message);
			return {};
		},
		onCommand: () => undefined,
		onAction: () => {},
		knowsThread: (threadRef) => [...inbound, ...peerInbound].some((m) => m.threadRef === threadRef),
		hasInbound: (platformMessageId) => inbound.some((m) => m.platformMessageId === platformMessageId),
		inboundOrigin: (id) => inbound.find((m) => m.platformMessageId === id)?.originKey,
	};
}

/** Backfill cursors over a plain map; every channel with a `dc:` cursor is a target (DMs listed in `dms`). */
function recovery(dms: readonly string[] = []): {
	keys: Map<string, string>;
	options: { cursors: BackfillCursors; targets: () => BackfillTarget[] };
} {
	const keys = new Map<string, string>();
	return {
		keys,
		options: {
			cursors: {
				getCursor: (key) => keys.get(key),
				setCursor: (key, value) => {
					keys.set(key, value);
				},
				deleteCursor: (key) => {
					keys.delete(key);
				},
			},
			targets: () =>
				[...keys.keys()]
					.filter((key) => key.startsWith("dc:"))
					.map((key) => ({ channelId: key.slice(3), dm: dms.includes(key.slice(3)) })),
		},
	};
}

async function adapter(options: Partial<DiscordAdapterOptions> = {}): Promise<DiscordAdapter> {
	const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
	const adapter = new DiscordAdapter({
		channel,
		core: core(),
		deliveries: noDeliveries,
		ownerUserId: OWNER,
		clock: { now: () => T0 },
		log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact }),
		onInboundFailure: () => {
			failures += 1;
			// Like the daemon: a failed inbound starts the missed-message recovery.
			made?.recover();
		},
		inline: { originOf: (id) => inbound.find((m) => m.platformMessageId === id)?.originKey },
		...options,
	});
	made = adapter;
	await adapter.start();
	return adapter;
}

/** A message id posted `ago` ms before the clock, unique per call. */
function nextId(ago = 3_600_000): string {
	seq += 1;
	return snowflakeAt(T0 - ago + seq * 1_000);
}

function message(content: string, overrides: Partial<DiscordMessageEvent> = {}): DiscordMessageEvent {
	return { id: nextId(), channel_id: CH, guild_id: GUILD, author: { id: OWNER }, content, type: 0, ...overrides };
}

const edited = (original: DiscordMessageEvent, content: string): DiscordMessageEvent => ({
	...original,
	content,
	edited_timestamp: new Date(snowflakeTime(original.id) + 60_000).toISOString(),
});

const calls = <M extends FakeDiscordCall["method"]>(method: M) =>
	transport.calls.filter((c): c is FakeDiscordCall & { method: M } => c.method === method);
const logged = (needle: string) => logs.some((line) => line.includes(needle));
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const transient = () => new DiscordCallError("ambiguous", "discord_http_503", 503);

beforeEach(() => {
	transport = new FakeDiscordTransport({ botUserId: BOT });
	transport.setChannel({ id: CH, type: 0, guildId: GUILD });
	inbound = [];
	peerInbound = [];
	logs = [];
	failures = 0;
	seq = 0;
	made = undefined;
});

afterEach(() => {
	made = undefined;
});

describe("AC-4(a) a new server channel whose first lookup failed is recovered", () => {
	test("the channel becomes a backfill target and recover() takes its first message", async () => {
		transport.setChannel({ id: NEW_CH, type: 0, guildId: GUILD });
		const { keys, options } = recovery();
		await adapter({ recovery: options });
		const first = message(`<@${BOT}> 첫 글`, { channel_id: NEW_CH });
		transport.history.set(NEW_CH, [first]);
		transport.failNext.getChannel = [transient()];
		await transport.emitMessage(first);
		expect(failures).toBe(1);
		expect(keys.has(`dc:${NEW_CH}`)).toBe(true);
		await made?.recoveryIdle();
		expect(inbound.map((m) => [m.platformMessageId, m.text])).toEqual([[`${NEW_CH}:${first.id}`, "첫 글"]]);
	});

	test("the log channel is not registered", async () => {
		transport.setChannel({ id: LOG_CH, type: 0, guildId: GUILD });
		const { keys, options } = recovery();
		await adapter({ recovery: options, logChannel: LOG_CH });
		transport.failNext.getChannel = [transient()];
		await transport.emitMessage(message(`<@${BOT}> 로그`, { channel_id: LOG_CH }));
		expect(failures).toBe(1);
		expect(keys.has(`dc:${LOG_CH}`)).toBe(false);
	});
});

describe("AC-4(b) a backfilled peer head joins the live gather", () => {
	test("the part that arrives after the head is in the one recorded body", async () => {
		const { options } = recovery();
		await adapter({
			recovery: options,
			peerBots: [{ userId: PEER, name: "떡" }],
			// The wait is closed by its own timer, never by the test: the backfill joins it while it runs.
			peerPartWaitMs: 150,
		});
		options.cursors.setCursor(`dc:${CH}`, "1");
		const head = message(`<@${BOT}> 앞부분`, { author: { id: PEER, bot: true } });
		const tail = message("뒷부분", { author: { id: PEER, bot: true } });
		transport.history.set(CH, [head]);
		// The live head's own lookup is held, so the backfill's copy of it reaches the thread's chain first.
		const origGetChannel = transport.getChannel.bind(transport);
		const held = Promise.withResolvers<void>();
		let lookups = 0;
		transport.getChannel = async (channelId) => {
			lookups += 1;
			if (lookups === 1) await held.promise;
			return origGetChannel(channelId);
		};
		const live = transport.emitMessage(head);
		await settle();
		await transport.emitMessage(tail);
		expect(logged("event=peer_part_merged")).toBe(true);
		made?.recover();
		await settle();
		held.resolve();
		await live;
		await made?.recoveryIdle();
		expect(peerInbound).toHaveLength(1);
		expect(peerInbound[0]?.text).toContain("앞부분\n뒷부분");
	});
});

describe("AC-5(b) a start that fails after start() returned", () => {
	/** A gateway whose start settles when the test says so. */
	class GatedTransport extends FakeDiscordTransport {
		readonly gate = Promise.withResolvers<{ botUserId: string; applicationId: string }>();
		override async start(handlers: DiscordHandlers): Promise<{ botUserId: string; applicationId: string }> {
			this.handlers = handlers;
			return this.gate.promise;
		}
	}
	const fatalOf = () => new DiscordGatewayFatalError(4004, "Authentication failed");
	/** Resolves once the adapter's own rejection handler has run (it was registered first). */
	const afterRejection = (gated: GatedTransport) => gated.gate.promise.catch(() => undefined);

	test("the rejection reaches onFatal exactly once and the adapter is told", async () => {
		const gated = new GatedTransport({ botUserId: BOT });
		transport = gated;
		const fatals: Error[] = [];
		await adapter({ startWaitMs: 5, onFatal: (error) => fatals.push(error) });
		expect(logged("event=discord_start_pending")).toBe(true);
		const failure = new Error("gateway refused");
		gated.gate.reject(failure);
		await afterRejection(gated);
		expect(fatals).toEqual([failure]);
	});

	test("a fatal close and the rejection of the same start report once, in either order", async () => {
		for (const fatalFirst of [true, false]) {
			const gated = new GatedTransport({ botUserId: BOT });
			transport = gated;
			const fatals: Error[] = [];
			await adapter({ startWaitMs: 5, onFatal: (error) => fatals.push(error) });
			if (fatalFirst) gated.emitFatal(fatalOf());
			gated.gate.reject(fatalOf());
			await afterRejection(gated);
			if (!fatalFirst) gated.emitFatal(fatalOf());
			expect(fatals).toHaveLength(1);
		}
	});

	test("a start that fails before start() returned rejects start() and reports no fatal", async () => {
		const gated = new GatedTransport({ botUserId: BOT });
		transport = gated;
		const fatals: Error[] = [];
		gated.gate.reject(new Error("refused early"));
		await expect(adapter({ startWaitMs: 5_000, onFatal: (error) => fatals.push(error) })).rejects.toThrow(
			"discord gateway did not come up",
		);
		expect(fatals).toHaveLength(0);
	});
});

describe("AC-7(a) a backfilled edit of a message the bot never took", () => {
	test("a DM `!new` and a server `<@bot> !new` are dropped as edit_command, a plain edit is the message itself", async () => {
		transport.setChannel({ id: DM, type: 1 });
		const { options } = recovery([DM]);
		await adapter({ recovery: options });
		options.cursors.setCursor(`dc:${DM}`, "1");
		options.cursors.setCursor(`dc:${CH}`, "1");
		const dmNew = edited(message("!new", { channel_id: DM, guild_id: undefined }), "!new");
		const serverNew = edited(message(`<@${BOT}> !new`), `<@${BOT}> !new`);
		const plain = edited(message(`<@${BOT}> 질문`), `<@${BOT}> 질문 고침`);
		transport.history.set(DM, [dmNew]);
		transport.history.set(CH, [serverNew, plain]);
		made?.recover();
		await made?.recoveryIdle();
		expect(logs.filter((line) => line.includes("reason=edit_command"))).toHaveLength(2);
		expect(inbound.map((m) => m.text)).toEqual(["질문 고침"]);
	});
});

describe("AC-7(b) an edit keeps its original's addressing", () => {
	test("a root edited to drop the mention is taken as an edit, not dropped as not_addressed", async () => {
		await adapter();
		const root = message(`<@${BOT}> 시작`);
		await transport.emitMessage(root);
		expect(inbound).toHaveLength(1);
		const fixed: DiscordMessageUpdate = edited(root, "시작, 조건 추가");
		await transport.emitMessageUpdate(fixed);
		expect(logged("reason=not_addressed")).toBe(false);
		expect(inbound).toHaveLength(2);
		expect(inbound[1]?.platformMessageId).toBe(`${CH}:${root.id}#edit:${fixed.edited_timestamp}`);
		expect(inbound[1]?.text).toContain("시작, 조건 추가");
	});

	test("an edit of a message the bot never took is still dropped", async () => {
		await adapter();
		const root = message("멘션 없는 글");
		await transport.emitMessageUpdate(edited(root, "고침"));
		expect(inbound).toHaveLength(0);
		expect(logged("reason=edit_no_original")).toBe(true);
	});
});

describe("AC-8 a rate-limited peer thread is retried by the recovery", () => {
	const peerRoot = () => message(`<@${BOT}> 요청`, { author: { id: PEER, bot: true } });
	const noticeCalls = () => calls("createMessage").filter((c) => c.content?.includes("스레드를 만들지") === true);

	test("one 429 leaves no permission notice and the recovered peer post is recorded", async () => {
		const { keys, options } = recovery();
		await adapter({ recovery: options, peerBots: [{ userId: PEER, name: "떡" }], peerPartWaitMs: 0 });
		const root = peerRoot();
		transport.history.set(CH, [root]);
		transport.failNext.startThread = [new DiscordRateLimitedError(1_000)];
		await transport.emitMessage(root);
		expect(failures).toBe(1);
		expect(keys.has(`dc:${CH}`)).toBe(true);
		expect(noticeCalls()).toHaveLength(0);
		await made?.recoveryIdle();
		expect(peerInbound.map((m) => m.platformMessageId)).toEqual([`${CH}:${root.id}`]);
		expect(logged("reason=thread_start_failed")).toBe(false);
	});

	test("a persistent 429 ends the pass: no notice, no record, no endless retry", async () => {
		const { options } = recovery();
		await adapter({ recovery: options, peerBots: [{ userId: PEER, name: "떡" }], peerPartWaitMs: 0 });
		const root = peerRoot();
		transport.history.set(CH, [root]);
		transport.failNext.startThread = Array.from({ length: 10 }, () => new DiscordRateLimitedError(1_000));
		await transport.emitMessage(root);
		await made?.recoveryIdle();
		// The live try and one recovery pass; the rest of the queue is untouched.
		expect(calls("startThread")).toHaveLength(2);
		expect(noticeCalls()).toHaveLength(0);
		expect(peerInbound).toHaveLength(0);
		expect(logged("event=backfill_message_retryable")).toBe(true);
	});

	test("another failure still drops the post as thread_start_failed", async () => {
		await adapter({ peerBots: [{ userId: PEER, name: "떡" }], peerPartWaitMs: 0 });
		transport.failNext.startThread = [new DiscordCallError("definitive", "discord_http_403:50013", 403, 50013)];
		await transport.emitMessage(peerRoot());
		expect(failures).toBe(0);
		expect(logged("reason=thread_start_failed")).toBe(true);
		expect(peerInbound).toHaveLength(0);
	});
});
