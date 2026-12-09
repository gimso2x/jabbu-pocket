import { afterEach, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import * as fc from "fast-check";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import type { GatewayLifecycleEvent } from "../src/discord/app-check";
import { preflightApplication } from "../src/discord/app-check";
import { DiscordGateway, type DiscordGatewayOptions, type GatewayTimers } from "../src/discord/gateway";
import { resumeGatewayError, skippedFrameSeq } from "../src/discord/gateway-guard";
import { DISCORD_INTENTS } from "../src/discord/gateway-op";
import { DiscordSocketTransport } from "../src/discord/socket-transport";
import {
	type DiscordChannelInfo,
	DiscordGatewayFatalError,
	type DiscordHandlers,
	type DiscordInteraction,
	type DiscordMessageEvent,
	type DiscordMessageUpdate,
	type DiscordRole,
} from "../src/discord/transport";
import { assertAsyncProp } from "./helpers/prop";

const WAIT_MS = 5_000;
// Not a real token: assembled at runtime so no token-shaped literal sits in the repo.
const TOKEN = ["TEST", "gateway", "token"].join(".");
const BOT = "500000000000000001";
const APP = "600000000000000001";
const INTERVAL = 1_000;
// The exact lines the two new guards report: asserted verbatim so a reworded message fails the test.
const RESUME_DENIED = "허용 범위 밖의 디스코드 재개 게이트웨이 주소라 연결을 거절했습니다";
const INTENT_FATAL_MESSAGE =
	"discord gateway closed 4014: 디스코드 개발자 포털에서 봇의 Message Content Intent를 켜야 합니다";

/** Manual clock: callbacks run only inside `advance`, in due order, so the test decides when time passes. */
class FakeTimers implements GatewayTimers {
	now = 0;
	#seq = 0;
	readonly pending = new Map<number, { fn: () => void; due: number; ms: number }>();

	set(fn: () => void, ms: number): unknown {
		this.#seq += 1;
		this.pending.set(this.#seq, { fn, due: this.now + ms, ms });
		return this.#seq;
	}

	clear(handle: unknown): void {
		this.pending.delete(handle as number);
	}

	delays(): number[] {
		return [...this.pending.values()].map((t) => t.ms).sort((a, b) => a - b);
	}

	advance(ms: number): void {
		const target = this.now + ms;
		for (;;) {
			let next: [number, { fn: () => void; due: number }] | undefined;
			for (const entry of this.pending)
				if (entry[1].due <= target && (!next || entry[1].due < next[1].due)) next = entry;
			if (next === undefined) break;
			this.pending.delete(next[0]);
			this.now = next[1].due;
			next[1].fn();
		}
		this.now = target;
	}
}

interface Frame {
	op: number;
	d: Record<string, unknown> | number | null;
}

interface Conn {
	ws: ServerWebSocket<{ path: string; search: string }>;
	path: string;
	search: string;
	received: Frame[];
	closed: boolean;
}

interface Harness {
	port: number;
	conns: Conn[];
	/** When false, heartbeats go unanswered (zombie connection). */
	ack: boolean;
	/** When false, Identify gets no READY (the test answers by hand). */
	autoReady: boolean;
	/** When false, a new connection gets no HELLO. */
	hello: boolean;
	/** The `heartbeat_interval` HELLO announces. */
	interval: number;
	notify(): void;
	until(cond: () => boolean): Promise<void>;
	send(conn: number, payload: unknown): void;
	stop(): void;
}

function startHarness(): Harness {
	const waiters: Array<() => void> = [];
	let sessions = 0;
	const h: Harness = {
		port: 0,
		conns: [],
		ack: true,
		autoReady: true,
		hello: true,
		interval: INTERVAL,
		notify: () => {
			for (const w of waiters.splice(0)) w();
		},
		until: async (cond) => {
			const deadline = Date.now() + WAIT_MS;
			while (!cond()) {
				const left = deadline - Date.now();
				if (left <= 0) throw new Error("timed out waiting for condition");
				const { promise, resolve } = Promise.withResolvers<void>();
				// Upper bound only: the wait ends on the next server or handler event; the timer just fails a hung test.
				const t = setTimeout(resolve, left);
				waiters.push(() => {
					clearTimeout(t);
					resolve();
				});
				await promise;
			}
		},
		send: (conn, payload) => {
			h.conns[conn]?.ws.send(JSON.stringify(payload));
		},
		stop: () => {},
	};
	const server = Bun.serve<{ path: string; search: string }>({
		port: 0,
		fetch(req, s) {
			const url = new URL(req.url);
			return s.upgrade(req, { data: { path: url.pathname, search: url.search } })
				? undefined
				: new Response("upgrade required", { status: 426 });
		},
		websocket: {
			open(ws) {
				h.conns.push({ ws, path: ws.data.path, search: ws.data.search, received: [], closed: false });
				if (h.hello) ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: h.interval } }));
				h.notify();
			},
			message(ws, raw) {
				const conn = h.conns.find((c) => c.ws === ws);
				const frame = JSON.parse(String(raw)) as Frame;
				conn?.received.push(frame);
				if (frame.op === 1 && h.ack) ws.send(JSON.stringify({ op: 11 }));
				if (frame.op === 2 && h.autoReady) {
					sessions += 1;
					ws.send(
						JSON.stringify({
							op: 0,
							t: "READY",
							s: 1,
							d: {
								v: 10,
								session_id: `sess-${sessions}`,
								resume_gateway_url: `ws://localhost:${h.port}/resume`,
								user: { id: BOT, bot: true },
								application: { id: APP },
							},
						}),
					);
				}
				if (frame.op === 6) {
					const seq = (frame.d as { seq: number }).seq;
					ws.send(JSON.stringify({ op: 0, t: "RESUMED", s: seq + 1, d: {} }));
				}
				h.notify();
			},
			close(ws) {
				const conn = h.conns.find((c) => c.ws === ws);
				if (conn) conn.closed = true;
				h.notify();
			},
		},
	});
	h.port = server.port ?? 0;
	h.stop = () => {
		void server.stop(true);
	};
	return h;
}

interface Recorded {
	messages: DiscordMessageEvent[];
	updates: DiscordMessageUpdate[];
	interactions: DiscordInteraction[];
	roles: DiscordRole[][];
	snapshots: Array<{ guildId: string | undefined; channelIds: readonly string[]; roleIds: readonly string[] }>;
	channels: DiscordChannelInfo[];
	gone: string[];
	ready: Array<{ resumed: boolean }>;
	fatal: DiscordGatewayFatalError[];
	reconnects: string[];
	errors: string[];
}

let harness: Harness | undefined;
let gateway: DiscordGateway | undefined;
let transport: DiscordSocketTransport | undefined;

afterEach(async () => {
	gateway?.stop();
	await transport?.stop();
	harness?.stop();
	gateway = undefined;
	transport = undefined;
	harness = undefined;
});

function make(
	h: Harness,
	timers: FakeTimers,
	extra: Partial<DiscordGatewayOptions> = {},
): { gw: DiscordGateway; rec: Recorded } {
	const rec: Recorded = {
		messages: [],
		updates: [],
		interactions: [],
		roles: [],
		snapshots: [],
		channels: [],
		gone: [],
		ready: [],
		fatal: [],
		reconnects: [],
		errors: [],
	};
	const handlers: DiscordHandlers = {
		message: async (event) => {
			rec.messages.push(event);
			h.notify();
		},
		messageUpdate: async (event) => {
			rec.updates.push(event);
			h.notify();
		},
		interaction: async (interaction) => {
			rec.interactions.push(interaction);
			h.notify();
		},
		roles: (_guildId, roles) => {
			rec.roles.push([...roles]);
			h.notify();
		},
		guildSnapshot: (guildId, channelIds, roleIds) => {
			rec.snapshots.push({ guildId, channelIds: [...channelIds], roleIds: [...roleIds] });
			h.notify();
		},
		channel: (info) => {
			rec.channels.push(info);
			h.notify();
		},
		channelGone: (id) => {
			rec.gone.push(id);
			h.notify();
		},
	};
	gateway = new DiscordGateway({
		token: TOKEN,
		url: `ws://localhost:${h.port}/gateway`,
		handlers,
		timers,
		now: () => timers.now,
		random: () => 0.25,
		backoffBaseMs: 100,
		backoffMaxMs: 1_000,
		identifyGapMs: 0,
		onReady: (info) => {
			rec.ready.push(info);
			h.notify();
		},
		onFatal: (error) => {
			rec.fatal.push(error);
			h.notify();
		},
		onReconnect: (reason) => {
			rec.reconnects.push(reason);
			h.notify();
		},
		onError: (error) => {
			rec.errors.push(error.message);
			h.notify();
		},
		...extra,
	});
	return { gw: gateway, rec };
}

/**
 * Lets the live connection prove itself stable: one heartbeat answered (a dispatch sent after the ACK arrives after it
 * on the same socket, so the handler seeing it means the gateway has processed the ACK), then 60 s pass by the clock
 * alone (no timer fires, so no further beat finds the ACK missing).
 */
async function proveStable(
	h: Harness,
	timers: FakeTimers,
	rec: Recorded,
	conn: number,
	gw: DiscordGateway,
): Promise<void> {
	timers.advance(250);
	await h.until(() => heartbeats(h.conns[conn]).length >= 1);
	const seen = rec.roles.length;
	// The sequence must stay consecutive: a jump over the last good sequence is a gap, not a proof of life.
	h.send(conn, {
		op: 0,
		t: "GUILD_ROLE_UPDATE",
		s: (gw.session().seq ?? 0) + 1,
		d: { guild_id: "40", role: { id: "41" } },
	});
	await h.until(() => rec.roles.length === seen + 1);
	timers.now += 60_000;
}

const opsOf = (conn: Conn | undefined): number[] => (conn?.received ?? []).map((f) => f.op);
const heartbeats = (conn: Conn | undefined): Frame[] => (conn?.received ?? []).filter((f) => f.op === 1);

describe("DiscordGateway", () => {
	test("Hello → Identify (token, intents 46593) → Ready keeps session_id, resume url and the bot ids", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		expect(gw.connectionState()).toEqual({ state: "down", since: 0 });
		expect(await gw.start()).toEqual({ botUserId: BOT, applicationId: APP });
		const conn = h.conns[0];
		expect(conn?.search).toContain("v=10");
		expect(conn?.search).toContain("encoding=json");
		const identify = conn?.received.find((f) => f.op === 2)?.d as Record<string, unknown>;
		expect(DISCORD_INTENTS).toBe(37377);
		expect(identify.token).toBe(TOKEN);
		expect(identify.intents).toBe(37377);
		expect(identify.properties).toMatchObject({ browser: "jabbu", device: "jabbu" });
		expect(identify.presence).toEqual({ status: "online", since: null, activities: [], afk: false });
		expect(gw.session()).toEqual({
			sessionId: "sess-1",
			resumeUrl: `ws://localhost:${h.port}/resume`,
			seq: 1,
		});
		expect(rec.ready).toEqual([{ resumed: false }]);
		timers.now = 42;
		h.send(0, {
			op: 0,
			t: "MESSAGE_CREATE",
			s: 2,
			d: { id: "1", channel_id: "2", author: { id: "3" }, content: "", type: 0 },
		});
		await h.until(() => rec.messages.length === 1);
		expect(gw.connectionState()).toEqual({ state: "up", since: 0 });
	});

	test("a 429 on the gateway url lookup waits out retry_after instead of the backoff", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		let calls = 0;
		const { gw, rec } = make(h, timers, {
			url: async () => {
				calls += 1;
				if (calls === 1) throw new DiscordRateLimitedError(60_000);
				return `ws://localhost:${h.port}/gateway`;
			},
		});
		const started = gw.start();
		await h.until(() => timers.delays().length === 1);
		// The lookup was refused with retry_after 60 s: the reconnect waits that long, not the 100 ms backoff.
		expect(timers.delays()).toEqual([60_000]);
		expect(rec.errors).toEqual(["discord rate limited, retry after 60000ms"]);
		timers.advance(60_000);
		expect(await started).toEqual({ botUserId: BOT, applicationId: APP });
		expect(calls).toBe(2);
	});

	test("a MESSAGE_CREATE without author or content is reported and dropped, never reaching the handler", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const errors: string[] = [];
		const { gw, rec } = make(h, timers, {
			onError: (error) => {
				errors.push(error.message);
				h.notify();
			},
		});
		await gw.start();
		h.send(0, { op: 0, t: "MESSAGE_CREATE", s: 2, d: { id: "1", channel_id: "2", content: "x", type: 0 } });
		h.send(0, { op: 0, t: "MESSAGE_CREATE", s: 3, d: { id: "2", channel_id: "2", author: { id: "3" }, type: 0 } });
		h.send(0, { op: 0, t: "MESSAGE_CREATE", s: 4, d: null });
		await h.until(() => errors.length === 3);
		expect(errors).toEqual([
			"discord MESSAGE_CREATE without the fields the adapter reads",
			"discord MESSAGE_CREATE without the fields the adapter reads",
			"discord MESSAGE_CREATE without the fields the adapter reads",
		]);
		expect(rec.messages).toEqual([]);
		h.send(0, {
			op: 0,
			t: "MESSAGE_CREATE",
			s: 5,
			d: { id: "5", channel_id: "2", author: { id: "3" }, content: "hi", type: 0 },
		});
		await h.until(() => rec.messages.length === 1);
		expect(gw.connectionState().state).toBe("up");
	});

	test("a MESSAGE_UPDATE without ids and an INTERACTION_CREATE without a token are reported and dropped", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const errors: string[] = [];
		const { gw, rec } = make(h, timers, {
			onError: (error) => {
				errors.push(error.message);
				h.notify();
			},
		});
		await gw.start();
		h.send(0, { op: 0, t: "MESSAGE_UPDATE", s: 2, d: { id: "1", content: "수정" } });
		h.send(0, { op: 0, t: "INTERACTION_CREATE", s: 3, d: { id: "7", type: 3 } });
		await h.until(() => errors.length === 2);
		expect(errors).toEqual([
			"discord MESSAGE_UPDATE without the fields the adapter reads",
			"discord INTERACTION_CREATE without the fields the adapter reads",
		]);
		expect(rec.updates).toEqual([]);
		expect(rec.interactions).toEqual([]);
	});

	test("a gateway host that never comes up is re-resolved after three dead connections", async () => {
		const h = startHarness();
		harness = h;
		h.hello = false;
		const timers = new FakeTimers();
		let calls = 0;
		const { gw } = make(h, timers, {
			url: async () => {
				calls += 1;
				return `ws://localhost:${h.port}/gateway${calls === 1 ? "" : "2"}`;
			},
		});
		const started = gw.start();
		// Three connections in a row get no HELLO: each hello timeout reconnects without a Ready, and the
		// cached URL is reused (the resolver is not called again) — until the third dead connection.
		for (let i = 0; i < 3; i++) {
			await h.until(() => h.conns.length === i + 1);
			expect(h.conns[i]?.path).toBe("/gateway");
			timers.advance(30_000);
			expect(calls).toBe(1);
			if (i === 2) h.hello = true;
			timers.advance(timers.delays()[0] ?? 0);
		}
		await h.until(() => calls === 2);
		expect(await started).toEqual({ botUserId: BOT, applicationId: APP });
		expect(h.conns).toHaveLength(4);
		expect(h.conns[3]?.path).toBe("/gateway2");
	});

	test("AC-A4: a resume host that never comes up is given up after three dead connections: the next one Identifies on the base url", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		// A scheduled reconnect is the event the test waits on: wake `h.until` when one is set.
		const set = timers.set.bind(timers);
		timers.set = (fn, ms) => {
			const handle = set(fn, ms);
			h.notify();
			return handle;
		};
		const { gw, rec } = make(h, timers);
		await gw.start();
		expect(gw.session().sessionId).toBe("sess-1");
		h.hello = false;
		h.conns[0]?.ws.close(4000, "Unknown error");
		await h.until(() => rec.reconnects.length === 1 && timers.delays().length > 0);
		// Each connection on the resume url gets no HELLO: its hello timeout reconnects, still resuming — until the third.
		for (let i = 1; i <= 3; i++) {
			timers.advance(timers.delays()[0] ?? 0);
			await h.until(() => h.conns.length === i + 1);
			expect(h.conns[i]?.path).toBe("/resume");
			if (i === 3) h.hello = true;
			timers.advance(30_000);
		}
		await h.until(() => h.conns.length === 5 || timers.delays().length > 0);
		if (h.conns.length < 5) timers.advance(timers.delays()[0] ?? 0);
		await h.until(() => h.conns.length === 5);
		expect(h.conns[4]?.path).toBe("/gateway");
		await h.until(() => opsOf(h.conns[4]).includes(2));
		expect(opsOf(h.conns[4])).not.toContain(6);
	});

	test("MESSAGE_UPDATE reaches messageUpdate as sent, partial fields included", async () => {
		const h = startHarness();
		harness = h;
		const { gw, rec } = make(h, new FakeTimers());
		await gw.start();
		h.send(0, { op: 0, t: "MESSAGE_UPDATE", s: 2, d: { id: "1", channel_id: "2", content: "수정" } });
		await h.until(() => rec.updates.length === 1);
		expect(rec.updates[0]).toEqual({ id: "1", channel_id: "2", content: "수정" });
		expect(rec.messages).toHaveLength(0);
	});

	test("the first heartbeat waits interval × jitter, then one per interval carrying the last sequence", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw } = make(h, timers);
		await gw.start();
		expect(timers.delays()).toEqual([250]);
		timers.advance(249);
		expect(timers.delays()).toEqual([250]);
		timers.advance(1);
		await h.until(() => heartbeats(h.conns[0]).length === 1);
		expect(heartbeats(h.conns[0])[0]?.d).toBe(1);
		expect(timers.delays()).toEqual([INTERVAL]);
		h.send(0, { op: 0, t: "TYPING_START", s: 2, d: {} });
		// Wait until the client has seen s=2: answer it with a server heartbeat request (op 1), which is answered at once.
		h.send(0, { op: 1, d: null });
		await h.until(() => heartbeats(h.conns[0]).length === 2);
		timers.advance(INTERVAL);
		await h.until(() => heartbeats(h.conns[0]).length === 3);
		expect(heartbeats(h.conns[0])[2]?.d).toBe(2);
		expect(h.conns).toHaveLength(1);
	});

	test("a heartbeat with no ACK within one interval closes the socket and resumes with session_id and the last s", async () => {
		const h = startHarness();
		harness = h;
		h.ack = false;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		h.send(0, {
			op: 0,
			t: "MESSAGE_CREATE",
			s: 2,
			d: { id: "10", channel_id: "20", author: { id: "30" }, content: "hi", type: 0 },
		});
		await h.until(() => rec.messages.length === 1);
		timers.advance(250);
		await h.until(() => heartbeats(h.conns[0]).length === 1);
		timers.advance(INTERVAL);
		await h.until(() => h.conns[0]?.closed === true && opsOf(h.conns[1]).includes(6));
		expect(h.conns[1]?.path).toBe("/resume");
		expect(h.conns[1]?.received.find((f) => f.op === 6)?.d).toEqual({ token: TOKEN, session_id: "sess-1", seq: 2 });
		expect(h.conns[1]?.received.find((f) => f.op === 6)?.d).not.toHaveProperty("presence");
		expect(opsOf(h.conns[1])).not.toContain(2);
		await h.until(() => rec.ready.length === 2);
		expect(rec.ready[1]).toEqual({ resumed: true });
		expect(rec.reconnects).toHaveLength(1);
	});

	test("r62 F1: an oversized dispatch is dropped but its s is kept, so the resume skips it", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		// A >1 MiB GUILD_CREATE: the payload is dropped, but s:7 must survive so the resume starts past it.
		const pad = "x".repeat(2 * 1024 * 1024);
		h.conns[0]?.ws.send(`{"op":0,"s":7,"t":"GUILD_CREATE","d":{"id":"1","pad":"${pad}"}}`);
		await h.until(() => h.conns.length === 2 && opsOf(h.conns[1]).includes(6));
		expect(h.conns[1]?.path).toBe("/resume");
		expect(h.conns[1]?.received.find((f) => f.op === 6)?.d).toEqual({ token: TOKEN, session_id: "sess-1", seq: 7 });
		expect(rec.snapshots).toEqual([]);
		expect(rec.errors.some((e) => e.includes("1 MiB"))).toBe(true);
		await h.until(() => rec.ready.length === 2);
		expect(rec.ready[1]).toEqual({ resumed: true });
	});

	test("r65 F1: an oversized dispatch in real wire order (d before s) is dropped but its s is kept", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		// Real Discord wire order is op, d, s, t: the sequence sits after a payload that alone exceeds 1 MiB.
		const pad = "x".repeat(2 * 1024 * 1024);
		h.conns[0]?.ws.send(`{"op":0,"d":{"id":"1","pad":"${pad}"},"s":7,"t":"GUILD_CREATE"}`);
		await h.until(() => h.conns.length === 2 && opsOf(h.conns[1]).includes(6));
		expect(h.conns[1]?.path).toBe("/resume");
		expect(h.conns[1]?.received.find((f) => f.op === 6)?.d).toEqual({ token: TOKEN, session_id: "sess-1", seq: 7 });
		expect(rec.snapshots).toEqual([]);
		expect(rec.errors.some((e) => e.includes("1 MiB"))).toBe(true);
		await h.until(() => rec.ready.length === 2);
		expect(rec.ready[1]).toEqual({ resumed: true });
	});

	test("r65 F1: skippedFrameSeq reads s after a large d payload (real Discord wire order)", () => {
		const real = (n: number): string =>
			`{"op":0,"d":{"id":"1","pad":"${"x".repeat(2000)}"},"s":${n},"t":"GUILD_CREATE"}`;
		expect(skippedFrameSeq(real(7), 1)).toBe(7);
		// An older sequence never moves the sequence backwards.
		expect(skippedFrameSeq(real(2), 5)).toBe(5);
		// An `s` inside the payload still never counts, even when it is the only `s` after a huge `d`.
		expect(skippedFrameSeq(`{"op":0,"d":{"s":99,"pad":"${"x".repeat(2000)}"},"t":"X"}`, 1)).toBe(1);
		// A string value that looks like an `s` key does not stop the scan for the real one.
		expect(skippedFrameSeq(`{"op":0,"t":"s","d":{"id":"1"},"s":8}`, 1)).toBe(8);
		// An escaped quote inside the payload does not throw the scan off.
		expect(skippedFrameSeq(`{"op":0,"d":{"id":"a\\"b","pad":"${"x".repeat(2000)}"},"s":9,"t":"X"}`, 1)).toBe(9);
	});

	test("r62 F1: skippedFrameSeq reads a top-level s and ignores one inside the payload", () => {
		const head = (n: number): string =>
			`{"op":0,"s":${n},"t":"GUILD_CREATE","d":{"id":"1","pad":"${"x".repeat(2000)}"}}`;
		expect(skippedFrameSeq(head(7), 1)).toBe(7);
		// An `s` inside the payload never counts, and a null `s` keeps the current sequence.
		expect(skippedFrameSeq(`{"op":0,"t":"X","d":{"s":99}}`, 1)).toBe(1);
		expect(skippedFrameSeq(`{"op":10,"s":null,"d":{"heartbeat_interval":41250}}`, 3)).toBe(3);
		// An older sequence never moves the sequence backwards.
		expect(skippedFrameSeq(head(2), 5)).toBe(5);
		expect(skippedFrameSeq(new TextEncoder().encode(head(9)).buffer as ArrayBuffer, 1)).toBe(9);
		expect(skippedFrameSeq(undefined, 4)).toBe(4);
	});

	test("r70 F1: a dispatch sequence gap closes the socket and resumes from the last good sequence", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		// A consecutive dispatch is delivered with no reconnect.
		h.send(0, {
			op: 0,
			t: "MESSAGE_CREATE",
			s: 2,
			d: { id: "1", channel_id: "2", author: { id: "3" }, content: "hi", type: 0 },
		});
		await h.until(() => rec.messages.length === 1);
		expect(h.conns).toHaveLength(1);
		// s jumps 2 → 4: the gap frame is not dispatched (Discord replays it after the resume), and the
		// resume carries the last good sequence so the missed s=3 is replayed too.
		h.send(0, {
			op: 0,
			t: "MESSAGE_CREATE",
			s: 4,
			d: { id: "2", channel_id: "2", author: { id: "3" }, content: "lost", type: 0 },
		});
		await h.until(() => h.conns.length === 2 && opsOf(h.conns[1]).includes(6));
		expect(h.conns[1]?.path).toBe("/resume");
		expect(h.conns[1]?.received.find((f) => f.op === 6)?.d).toEqual({ token: TOKEN, session_id: "sess-1", seq: 2 });
		expect(rec.messages).toHaveLength(1);
		expect(rec.reconnects).toEqual(["sequence gap"]);
		await h.until(() => rec.ready.length === 2);
		expect(rec.ready[1]).toEqual({ resumed: true });
		expect(gw.session().seq).toBe(3);
	});

	test("r70 F1: an unparseable frame followed by a jump still resumes from the last good sequence", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		// The unparseable frame loses its dispatch with only a log line; the next frame's jump exposes the gap.
		h.conns[0]?.ws.send("{not json");
		h.send(0, {
			op: 0,
			t: "MESSAGE_CREATE",
			s: 3,
			d: { id: "1", channel_id: "2", author: { id: "3" }, content: "hi", type: 0 },
		});
		await h.until(() => h.conns.length === 2 && opsOf(h.conns[1]).includes(6));
		expect(h.conns[1]?.received.find((f) => f.op === 6)?.d).toEqual({ token: TOKEN, session_id: "sess-1", seq: 1 });
		expect(rec.messages).toHaveLength(0);
		expect(rec.reconnects).toEqual(["sequence gap"]);
		expect(rec.errors).toContain("unparseable discord gateway frame");
		await h.until(() => rec.ready.length === 2);
		expect(rec.ready[1]).toEqual({ resumed: true });
		expect(gw.session().seq).toBe(2);
	});

	test("Reconnect (op 7) resumes at once", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw } = make(h, timers);
		await gw.start();
		h.send(0, { op: 7, d: null });
		await h.until(() => opsOf(h.conns[1]).includes(6));
		expect(h.conns[1]?.path).toBe("/resume");
		expect(h.conns[1]?.received.find((f) => f.op === 6)?.d).toEqual({ token: TOKEN, session_id: "sess-1", seq: 1 });
	});

	test("an op 7 right after every RESUMED is backed off, not answered with another at-once reconnect (qa-z #84)", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		h.send(0, { op: 7, d: null });
		await h.until(() => rec.ready.length === 2);
		expect(rec.ready[1]).toEqual({ resumed: true });
		expect(h.conns).toHaveLength(2);
		h.send(1, { op: 7, d: null });
		await h.until(() => h.conns[1]?.closed === true);
		// The resume that just came up does not buy a second at-once reconnect: the next connect waits for its timer.
		const waits = timers.delays().filter((ms) => ms !== 250 && ms !== INTERVAL);
		expect(waits).toHaveLength(1);
		expect(h.conns).toHaveLength(2);
		timers.advance(waits[0] ?? 0);
		await h.until(() => h.conns.length === 3);
	});

	test("r50 F1: a stable close-reconnect restores the at-once allowance for the next op 7", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		// The first op 7 spends the session's one at-once reconnect.
		h.send(0, { op: 7, d: null });
		await h.until(() => rec.ready.length === 2);
		expect(rec.ready[1]).toEqual({ resumed: true });
		// The resumed connection proves stable, then drops on a close: the reconnect waits the (reset) backoff.
		await proveStable(h, timers, rec, 1, gw);
		h.conns[1]?.ws.close(4000, "Unknown error");
		await h.until(() => rec.reconnects.length === 2);
		expect(timers.delays().filter((ms) => ms !== 250 && ms !== INTERVAL)).toEqual([100]);
		timers.advance(100);
		await h.until(() => rec.ready.length === 3);
		// The stable reconnect restored the allowance: the next op 7 resumes at once, with no backoff timer.
		h.send(2, { op: 7, d: null });
		await h.until(() => rec.ready.length === 4);
		expect(h.conns[3]?.path).toBe("/resume");
		expect(opsOf(h.conns[3])).toContain(6);
		expect(timers.delays().filter((ms) => ms !== 250 && ms !== INTERVAL)).toEqual([]);
	});

	test("Invalid Session d:true resumes; d:false identifies anew after a 1–5 s wait", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw } = make(h, timers);
		await gw.start();
		h.send(0, { op: 9, d: true });
		await h.until(() => opsOf(h.conns[1]).includes(6));
		expect(h.conns[1]?.path).toBe("/resume");

		h.send(1, { op: 9, d: false });
		await h.until(() => h.conns[1]?.closed === true);
		const waits = timers.delays().filter((ms) => ms !== 250 && ms !== INTERVAL);
		expect(waits).toHaveLength(1);
		const wait = waits[0] ?? 0;
		expect(wait).toBeGreaterThanOrEqual(1_000);
		expect(wait).toBeLessThanOrEqual(5_000);
		expect(h.conns).toHaveLength(2);
		timers.advance(wait);
		await h.until(() => gw.session().sessionId === "sess-2");
		expect(h.conns[2]?.path).toBe("/gateway");
		expect(opsOf(h.conns[2])).toContain(2);
		expect(opsOf(h.conns[2])).not.toContain(6);
	});

	test("close 4004 before Ready rejects start and never reconnects", async () => {
		const h = startHarness();
		harness = h;
		h.autoReady = false;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		const started = gw.start();
		await h.until(() => opsOf(h.conns[0]).includes(2));
		h.conns[0]?.ws.close(4004, "Authentication failed.");
		const error = await started.then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(DiscordGatewayFatalError);
		expect((error as DiscordGatewayFatalError).code).toBe(4004);
		expect(rec.fatal).toHaveLength(1);
		expect(rec.reconnects).toEqual([]);
		expect(timers.delays()).toEqual([]);
		timers.advance(60_000);
		expect(h.conns).toHaveLength(1);
		expect(gw.connectionState().state).toBe("down");
	});

	for (const code of [4013, 4014]) {
		test(`close ${code} after Ready is fatal: onFatal, state down, no reconnect`, async () => {
			const h = startHarness();
			harness = h;
			const timers = new FakeTimers();
			const { gw, rec } = make(h, timers);
			await gw.start();
			timers.now = 900;
			h.conns[0]?.ws.close(code, "fatal");
			await h.until(() => rec.fatal.length === 1);
			expect(rec.fatal[0]?.code).toBe(code);
			expect(gw.connectionState()).toEqual({ state: "down", since: 900 });
			expect(rec.reconnects).toEqual([]);
			expect(timers.delays()).toEqual([]);
			timers.advance(60_000);
			expect(h.conns).toHaveLength(1);
		});
	}

	test("close 4000 reconnects after the backoff and resumes; 4009 reconnects with a new Identify", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		timers.now = 500;
		h.conns[0]?.ws.close(4000, "Unknown error");
		await h.until(() => rec.reconnects.length === 1);
		expect(gw.connectionState()).toEqual({ state: "down", since: 500 });
		expect(timers.delays()).toEqual([100]);
		timers.advance(100);
		await h.until(() => opsOf(h.conns[1]).includes(6));
		expect(h.conns[1]?.path).toBe("/resume");
		await h.until(() => rec.ready.length === 2);
		expect(gw.connectionState().state).toBe("up");

		await proveStable(h, timers, rec, 1, gw);
		h.conns[1]?.ws.close(4009, "Session timed out");
		await h.until(() => rec.reconnects.length === 2);
		const backoff = timers.delays().filter((ms) => ms !== 250 && ms !== INTERVAL);
		expect(backoff).toEqual([100]);
		timers.advance(100);
		await h.until(() => opsOf(h.conns[2]).includes(2));
		expect(h.conns[2]?.path).toBe("/gateway");
		expect(opsOf(h.conns[2])).not.toContain(6);
	});

	test("close 4003 after Ready identifies anew instead of resuming (r69 F1)", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		await proveStable(h, timers, rec, 0, gw);
		h.conns[0]?.ws.close(4003, "Not authenticated");
		await h.until(() => rec.reconnects.length === 1);
		timers.advance(100);
		await h.until(() => opsOf(h.conns[1]).includes(2));
		expect(h.conns[1]?.path).toBe("/gateway");
		expect(opsOf(h.conns[1])).not.toContain(6);
	});

	test("a gateway url that is no URL is reported and looked up again after the backoff; start still resolves", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		let lookups = 0;
		const { gw, rec } = make(h, timers, {
			url: async () => {
				lookups += 1;
				return lookups === 1 ? "::not a gateway url::" : `ws://localhost:${h.port}/gateway`;
			},
		});
		const started = gw.start();
		await h.until(() => rec.errors.length === 1);
		expect(h.conns).toHaveLength(0);
		expect(timers.delays()).toEqual([100]);
		timers.advance(100);
		expect(await started).toEqual({ botUserId: BOT, applicationId: APP });
		expect(lookups).toBe(2);
		expect(h.conns[0]?.path).toBe("/gateway");
	});

	test("a definitive gateway-url lookup failure after start is fatal on the third (r69 F6)", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		let lookups = 0;
		const { gw, rec } = make(h, timers, {
			url: async () => {
				lookups += 1;
				if (lookups === 1) return `ws://localhost:${h.port}/gateway`;
				throw new DiscordCallError("definitive", "gateway lookup refused", 401);
			},
		});
		await gw.start();
		expect(lookups).toBe(1);
		// Three connections that never reach Ready drop the cached URL and the session, so the next connect looks up again.
		h.hello = false;
		h.conns[0]?.ws.close(4000, "Unknown error");
		await h.until(() => rec.reconnects.length === 1);
		for (let i = 0; i < 3; i++) {
			timers.advance(100 * 2 ** i);
			await h.until(() => h.conns.length === 2 + i);
			timers.advance(30_000);
			await h.until(() => rec.reconnects.length === 2 + i);
		}
		// The first two refusals still retry; the third stops the gateway for good. Each refusal is reported
		// before the retry is scheduled, so waiting for the report also flushes the scheduling microtask.
		timers.advance(800);
		await h.until(() => rec.errors.length === 1);
		expect(lookups).toBe(2);
		expect(rec.fatal).toHaveLength(0);
		timers.advance(1_000);
		await h.until(() => rec.errors.length === 2);
		expect(lookups).toBe(3);
		expect(rec.fatal).toHaveLength(0);
		timers.advance(1_000);
		await h.until(() => rec.fatal.length === 1);
		expect(lookups).toBe(4);
		expect(rec.fatal[0]?.code).toBe(4004);
		expect(gw.connectionState().state).toBe("down");
		expect(timers.delays()).toEqual([]);
		timers.advance(60_000);
		expect(h.conns).toHaveLength(4);
		expect(lookups).toBe(4);
	});

	test("a resume url outside the allowlist drops the session: reported, then a new Identify on the gateway url", async () => {
		const h = startHarness();
		harness = h;
		h.autoReady = false;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		const started = gw.start();
		await h.until(() => opsOf(h.conns[0]).includes(2));
		h.send(0, {
			op: 0,
			t: "READY",
			s: 1,
			d: {
				session_id: "sess-x",
				resume_gateway_url: "wss://evil.example.com",
				user: { id: BOT },
				application: { id: APP },
			},
		});
		await h.until(() => rec.errors.length === 1);
		expect(rec.errors[0]).toBe(RESUME_DENIED);
		expect(gw.session().sessionId).toBeUndefined();
		const backoff = timers.delays().filter((ms) => ms !== 250 && ms !== INTERVAL);
		expect(backoff).toEqual([100]);
		timers.advance(100);
		await h.until(() => opsOf(h.conns[1]).includes(2));
		expect(h.conns[1]?.path).toBe("/gateway");
		expect(opsOf(h.conns[1])).not.toContain(6);
		h.send(1, {
			op: 0,
			t: "READY",
			s: 1,
			d: {
				session_id: "sess-y",
				resume_gateway_url: `ws://localhost:${h.port}/resume`,
				user: { id: BOT },
				application: { id: APP },
			},
		});
		expect(await started).toEqual({ botUserId: BOT, applicationId: APP });
	});

	test("no HELLO within 30 s: the socket is closed and reconnected after the backoff; start does not reject", async () => {
		const h = startHarness();
		harness = h;
		h.hello = false;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		let rejected: unknown;
		const started = gw.start().catch((e: unknown) => {
			rejected = e;
			return undefined;
		});
		await h.until(() => h.conns.length === 1);
		expect(timers.delays()).toEqual([30_000]);
		timers.advance(29_999);
		expect(rec.reconnects).toEqual([]);
		timers.advance(1);
		await h.until(() => h.conns[0]?.closed === true);
		expect(rec.reconnects).toEqual(["hello timeout"]);
		expect(timers.delays()).toEqual([100]);
		h.hello = true;
		timers.advance(100);
		expect(await started).toEqual({ botUserId: BOT, applicationId: APP });
		expect(rejected).toBeUndefined();
		expect(h.conns).toHaveLength(2);
	});

	test("a connection that drops right after Ready keeps growing the backoff; a stable one resets it", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		h.conns[0]?.ws.close(4000, "Unknown error");
		await h.until(() => rec.reconnects.length === 1);
		expect(timers.delays()).toEqual([100]);
		timers.advance(100);
		await h.until(() => rec.ready.length === 2);
		// Resumed, then lost again at once: not stable, so the wait doubles instead of starting over.
		h.conns[1]?.ws.close(4000, "Unknown error");
		await h.until(() => rec.reconnects.length === 2);
		expect(timers.delays()).toEqual([200]);
		timers.advance(200);
		await h.until(() => rec.ready.length === 3);
		// Acknowledged and up for 60 s: the next loss starts from the base wait again.
		await proveStable(h, timers, rec, 2, gw);
		h.conns[2]?.ws.close(4000, "Unknown error");
		await h.until(() => rec.reconnects.length === 3);
		expect(timers.delays().filter((ms) => ms !== 250 && ms !== INTERVAL)).toEqual([100]);
	});

	test("a connection up 60 s but never acknowledged is not stable", async () => {
		const h = startHarness();
		harness = h;
		h.ack = false;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		timers.now += 60_000;
		h.conns[0]?.ws.close(4000, "Unknown error");
		await h.until(() => rec.reconnects.length === 1);
		expect(timers.delays().filter((ms) => ms !== 250 && ms !== INTERVAL)).toEqual([100]);
		timers.advance(100);
		await h.until(() => rec.ready.length === 2);
		timers.now += 60_000;
		h.conns[1]?.ws.close(4000, "Unknown error");
		await h.until(() => rec.reconnects.length === 2);
		expect(timers.delays().filter((ms) => ms !== 250 && ms !== INTERVAL)).toEqual([200]);
	});

	test("close 4008 (rate limited) waits at least 60 s before the next connection", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		h.conns[0]?.ws.close(4008, "Rate limited");
		await h.until(() => rec.reconnects.length === 1);
		expect(rec.fatal).toEqual([]);
		expect(timers.delays().filter((ms) => ms !== 250 && ms !== INTERVAL)).toEqual([60_000]);
		timers.advance(59_999);
		expect(h.conns).toHaveLength(1);
		timers.advance(1);
		await h.until(() => h.conns.length === 2);
	});

	test("a new Identify waits out the 5 s gap since the last one; a resume does not", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers, { identifyGapMs: 5_000 });
		await gw.start();
		timers.now = 500;
		h.conns[0]?.ws.close(4009, "Session timed out");
		await h.until(() => rec.reconnects.length === 1);
		expect(timers.delays().filter((ms) => ms !== 250 && ms !== INTERVAL)).toEqual([4_500]);
		timers.advance(4_499);
		expect(h.conns).toHaveLength(1);
		timers.advance(1);
		await h.until(() => opsOf(h.conns[1]).includes(2));
		await h.until(() => rec.ready.length === 2);
		timers.now = 5_600;
		h.conns[1]?.ws.close(4000, "Unknown error");
		await h.until(() => rec.reconnects.length === 2);
		expect(timers.delays().filter((ms) => ms !== 250 && ms !== INTERVAL)).toEqual([200]);
	});

	test("HELLO answered but no READY within 30 s: reconnected after the backoff; Ready cancels the wait", async () => {
		const h = startHarness();
		harness = h;
		h.autoReady = false;
		// One beat at most inside the 30 s (first at interval × 0.25): no beat finds a missing ACK before the wait ends.
		h.interval = 100_000;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		let rejected: unknown;
		const started = gw.start().catch((e: unknown) => {
			rejected = e;
			return undefined;
		});
		await h.until(() => opsOf(h.conns[0]).includes(2));
		expect(timers.delays()).toContain(30_000);
		timers.advance(29_999);
		expect(rec.reconnects).toEqual([]);
		timers.advance(1);
		await h.until(() => h.conns[0]?.closed === true);
		expect(rec.reconnects).toEqual(["ready timeout"]);
		expect(timers.delays()).toEqual([100]);
		h.autoReady = true;
		timers.advance(100);
		expect(await started).toEqual({ botUserId: BOT, applicationId: APP });
		expect(rejected).toBeUndefined();
		expect(timers.delays()).not.toContain(30_000);
	});

	test("a HELLO whose heartbeat_interval is beyond a timer's reach is a bad hello: no Identify, no beat, backoff", async () => {
		// Sent as raw JSON: `1e999` only reaches the client as Infinity through the wire, not through `JSON.stringify`.
		for (const literal of ["1e999", String(2 ** 31), "1e21"]) {
			const h = startHarness();
			harness = h;
			h.hello = false;
			const timers = new FakeTimers();
			const { gw, rec } = make(h, timers);
			void gw.start().catch(() => undefined);
			await h.until(() => h.conns.length === 1);
			h.conns[0]?.ws.send(`{"op":10,"d":{"heartbeat_interval":${literal}}}`);
			await h.until(() => rec.reconnects.length >= 1 || opsOf(h.conns[0]).includes(2));
			expect(rec.reconnects).toEqual(["bad hello"]);
			expect(rec.errors).toContain("discord hello with an unusable heartbeat_interval");
			expect(opsOf(h.conns[0])).not.toContain(2);
			expect(timers.delays()).toEqual([100]);
			gateway?.stop();
			h.stop();
			gateway = undefined;
			harness = undefined;
		}
	});

	test("a READY without resume_gateway_url is reported, closed and identified anew after the backoff", async () => {
		const h = startHarness();
		harness = h;
		h.autoReady = false;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		let rejected: unknown;
		const started = gw.start().catch((e: unknown) => {
			rejected = e;
			return undefined;
		});
		await h.until(() => opsOf(h.conns[0]).includes(2));
		h.send(0, { op: 0, t: "READY", s: 1, d: { session_id: "sess-bad", user: { id: BOT }, application: { id: APP } } });
		await h.until(() => rec.reconnects.length === 1 && h.conns[0]?.closed === true);
		expect(rec.errors).toEqual(["discord ready without session or ids"]);
		expect(gw.session().sessionId).toBeUndefined();
		expect(timers.delays()).toEqual([100]);
		timers.advance(100);
		await h.until(() => opsOf(h.conns[1]).includes(2));
		expect(h.conns[1]?.path).toBe("/gateway");
		h.send(1, {
			op: 0,
			t: "READY",
			s: 1,
			d: {
				session_id: "sess-ok",
				resume_gateway_url: `ws://localhost:${h.port}/resume`,
				user: { id: BOT },
				application: { id: APP },
			},
		});
		expect(await started).toEqual({ botUserId: BOT, applicationId: APP });
		expect(rejected).toBeUndefined();
	});

	test("Dispatch events reach the message and interaction handlers; other events are ignored", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		const message = { id: "10", channel_id: "20", guild_id: "40", author: { id: "30" }, content: "hi", type: 0 };
		const interaction = { id: "77", application_id: APP, type: 3, token: "itok", data: { custom_id: "x" } };
		h.send(0, { op: 0, t: "GUILD_CREATE", s: 2, d: { id: "40" } });
		h.send(0, { op: 0, t: "MESSAGE_CREATE", s: 3, d: message });
		h.send(0, { op: 0, t: "MESSAGE_REACTION_ADD", s: 4, d: { user_id: "30", channel_id: "20", message_id: "10" } });
		h.send(0, { op: 0, t: "INTERACTION_CREATE", s: 5, d: interaction });
		await h.until(() => rec.interactions.length === 1);
		expect(rec.messages).toEqual([message as DiscordMessageEvent]);
		expect(rec.interactions).toEqual([interaction as DiscordInteraction]);
		expect(gw.session().seq).toBe(5);
	});

	test("GUILD_CREATE and GUILD_ROLE_CREATE/UPDATE hand the guild roles to the roles handler", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		const everyone = { id: "40", name: "@everyone" };
		const managed = { id: "41", name: "bot-b", tags: { bot_id: "30" } };
		h.send(0, { op: 0, t: "GUILD_CREATE", s: 2, d: { id: "40", roles: [everyone, managed] } });
		h.send(0, {
			op: 0,
			t: "GUILD_ROLE_CREATE",
			s: 3,
			d: { guild_id: "40", role: { id: "42", tags: { bot_id: "31" } } },
		});
		h.send(0, {
			op: 0,
			t: "GUILD_ROLE_UPDATE",
			s: 4,
			d: { guild_id: "40", role: { id: "41", tags: { bot_id: "30" } } },
		});
		await h.until(() => rec.roles.length === 3);
		expect(rec.roles).toEqual([
			[everyone, managed],
			[{ id: "42", tags: { bot_id: "31" } }],
			[{ id: "41", tags: { bot_id: "30" } }],
		] as DiscordRole[][]);
	});

	test("GUILD_CREATE hands its channel and role ids to the guildSnapshot handler", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		const managed = { id: "41", tags: { bot_id: "30" } };
		const noId = { name: "no id" };
		h.send(0, {
			op: 0,
			t: "GUILD_CREATE",
			s: 2,
			d: {
				id: "40",
				roles: [managed, noId],
				channels: [{ id: "50", type: 0 }, { name: "no id" }],
				threads: [{ id: "51", type: 11, parent_id: "50" }],
			},
		});
		await h.until(() => rec.snapshots.length === 1);
		expect(rec.snapshots).toEqual([{ guildId: "40", channelIds: ["50", "51"], roleIds: ["41"] }]);
		expect(rec.roles).toEqual([[managed, noId] as never]);
	});

	test("GUILD_CREATE channels and threads take the guild id; updates replace and deletes drop a channel", async () => {
		const h = startHarness();
		harness = h;
		const { gw, rec } = make(h, new FakeTimers());
		await gw.start();
		h.send(0, {
			op: 0,
			t: "GUILD_CREATE",
			s: 2,
			d: {
				id: "40",
				channels: [{ id: "50", type: 0, name: "배포", topic: "토픽" }, { name: "no id" }],
				threads: [{ id: "51", type: 11, parent_id: "50", guild_id: "40", name: "스레드" }],
			},
		});
		h.send(0, { op: 0, t: "CHANNEL_UPDATE", s: 3, d: { id: "50", type: 0, guild_id: "40", name: "배포2", topic: 7 } });
		h.send(0, {
			op: 0,
			t: "THREAD_UPDATE",
			s: 4,
			d: { id: "51", type: 11, parent_id: "50", guild_id: "40", name: "새 이름" },
		});
		h.send(0, { op: 0, t: "CHANNEL_DELETE", s: 5, d: { id: "50", type: 0, guild_id: "40" } });
		h.send(0, { op: 0, t: "THREAD_DELETE", s: 6, d: { id: "51", type: 11, guild_id: "40", parent_id: "50" } });
		await h.until(() => rec.gone.length === 2);
		expect(rec.channels).toEqual([
			{ id: "50", type: 0, guildId: "40", name: "배포", topic: "토픽" },
			{ id: "51", type: 11, parentId: "50", guildId: "40", name: "스레드" },
			{ id: "50", type: 0, guildId: "40", name: "배포2" },
			{ id: "51", type: 11, parentId: "50", guildId: "40", name: "새 이름" },
		]);
		expect(rec.gone).toEqual(["50", "51"]);
	});

	test("a throwing handler is reported and the connection stays", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const errors: string[] = [];
		const { gw } = make(h, timers, {
			handlers: {
				message: async () => {
					throw new Error("handler boom");
				},
				interaction: async () => {},
			},
			onError: (error) => {
				errors.push(error.message);
				h.notify();
			},
		});
		await gw.start();
		h.send(0, {
			op: 0,
			t: "MESSAGE_CREATE",
			s: 2,
			d: { id: "1", channel_id: "2", author: { id: "3" }, content: "", type: 0 },
		});
		await h.until(() => errors.includes("handler boom"));
		expect(gw.connectionState().state).toBe("up");
		expect(h.conns[0]?.closed).toBe(false);
		expect(h.conns).toHaveLength(1);
	});

	test("a throwing onReady is reported and the start still resolves", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const errors: string[] = [];
		const ready: Array<{ resumed: boolean }> = [];
		const { gw } = make(h, timers, {
			onReady: (info) => {
				ready.push(info);
				throw new Error("ready boom");
			},
			onError: (error) => {
				errors.push(error.message);
				h.notify();
			},
		});
		expect(await gw.start()).toEqual({ botUserId: BOT, applicationId: APP });
		expect(errors).toEqual(["ready boom"]);
		expect(ready).toEqual([{ resumed: false }]);
		expect(gw.connectionState().state).toBe("up");
	});

	test("a throwing onFatal is reported and the fatal close still rejects the start", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const errors: string[] = [];
		const { gw } = make(h, timers, {
			onFatal: () => {
				throw new Error("fatal boom");
			},
			onError: (error) => {
				errors.push(error.message);
				h.notify();
			},
		});
		const started = gw.start();
		await h.until(() => h.conns.length === 1);
		h.conns[0]?.ws.close(4004, "bad token");
		await expect(started).rejects.toThrow("discord gateway closed 4004");
		expect(errors).toEqual(["fatal boom"]);
		expect(gw.connectionState().state).toBe("down");
	});

	test("a throwing onReconnect is reported and the resume still happens", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const errors: string[] = [];
		const { gw, rec } = make(h, timers, {
			onReconnect: () => {
				throw new Error("reconnect boom");
			},
			onError: (error) => {
				errors.push(error.message);
				h.notify();
			},
		});
		await gw.start();
		h.send(0, { op: 7, d: null });
		await h.until(() => errors.includes("reconnect boom"));
		await h.until(() => rec.ready.length === 2);
		expect(rec.ready[1]).toEqual({ resumed: true });
	});

	test("a roles handler that throws is reported like any handler and the connection stays (qa-l #26, #59)", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const errors: string[] = [];
		const { gw } = make(h, timers, {
			handlers: {
				message: async () => {},
				interaction: async () => {},
				roles: () => {
					throw new Error("roles boom");
				},
			},
			onError: (error) => {
				errors.push(error.message);
				h.notify();
			},
		});
		await gw.start();
		h.send(0, { op: 0, t: "GUILD_CREATE", s: 2, d: { id: "40", roles: [null] } });
		h.send(0, { op: 0, t: "GUILD_ROLE_UPDATE", s: 3, d: { guild_id: "40", role: { id: "41" } } });
		await h.until(() => errors.length === 2);
		expect(errors).toEqual(["roles boom", "roles boom"]);
		expect(gw.connectionState().state).toBe("up");
		expect(h.conns).toHaveLength(1);
	});

	test("null, array and number frames are reported once each and dropped; the next dispatch still arrives", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const errors: string[] = [];
		const { gw, rec } = make(h, timers, {
			onError: (error) => {
				errors.push(error.message);
				h.notify();
			},
		});
		await gw.start();
		let seq = 1;
		for (const frame of ["null", "[]", "1"]) {
			const before = errors.length;
			h.conns[0]?.ws.send(frame);
			seq += 1;
			h.send(0, {
				op: 0,
				t: "MESSAGE_CREATE",
				s: seq,
				d: { id: String(seq), channel_id: "2", author: { id: "3" }, content: "", type: 0 },
			});
			await h.until(() => rec.messages.length === seq - 1);
			expect(errors.slice(before)).toEqual(["non-object discord gateway frame"]);
		}
		expect(gw.session().seq).toBe(seq);
		expect(gw.connectionState().state).toBe("up");
		expect(h.conns).toHaveLength(1);
	});

	test("an unknown gateway op is reported and dropped; the next dispatch still arrives", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const errors: string[] = [];
		const { gw, rec } = make(h, timers, {
			onError: (error) => {
				errors.push(error.message);
				h.notify();
			},
		});
		await gw.start();
		h.send(0, { op: 99, d: {} });
		await h.until(() => errors.includes("unknown discord gateway op 99"));
		h.send(0, {
			op: 0,
			t: "MESSAGE_CREATE",
			s: 2,
			d: { id: "1", channel_id: "2", author: { id: "3" }, content: "", type: 0 },
		});
		await h.until(() => rec.messages.length === 1);
		expect(gw.connectionState().state).toBe("up");
		expect(h.conns).toHaveLength(1);
	});

	test("stop closes the socket and prevents reconnects", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw } = make(h, timers);
		await gw.start();
		gw.stop();
		await h.until(() => h.conns[0]?.closed === true);
		expect(timers.delays()).toEqual([]);
		timers.advance(60_000);
		expect(h.conns).toHaveLength(1);
		expect(gw.connectionState().state).toBe("down");
	});

	test("a frame past the 1 MiB cap is refused before parsing; the session resumes without it", async () => {
		const h = startHarness();
		harness = h;
		const timers = new FakeTimers();
		const { gw, rec } = make(h, timers);
		await gw.start();
		const frame = { op: 0, t: "MESSAGE_CREATE", s: 2, d: { big: "x".repeat(1024 * 1024) } };
		const wire = JSON.stringify(frame);
		expect(wire.length).toBeGreaterThan(1_048_576);
		h.send(0, frame);
		await h.until(() => rec.errors.length === 1);
		expect(rec.errors[0]).toBe(`디스코드 게이트웨이 프레임이 1 MiB를 넘겨 연결을 끊습니다: ${wire.length}B`);
		timers.advance(0);
		await h.until(() => h.conns.length === 2 && opsOf(h.conns[1]).includes(6));
		expect(opsOf(h.conns[1])).not.toContain(2);
		expect(gw.session().sessionId).toBe("sess-1");
	});
});

describe("DiscordSocketTransport", () => {
	test("reads the gateway url over REST, connects, and routes REST calls and gateway events", async () => {
		const h = startHarness();
		harness = h;
		const restCalls: string[] = [];
		const api = Bun.serve({
			port: 0,
			fetch(req) {
				const url = new URL(req.url);
				restCalls.push(`${req.method} ${url.pathname}`);
				if (url.pathname.endsWith("/gateway/bot")) return Response.json({ url: `ws://localhost:${h.port}/gateway` });
				if (url.pathname.endsWith("/oauth2/applications/@me"))
					return Response.json({ id: "app-id", flags: (1 << 18) | (1 << 19) });
				return Response.json({ id: "901" });
			},
		});
		try {
			const messages: DiscordMessageEvent[] = [];
			const ready: Array<{ resumed: boolean }> = [];
			transport = new DiscordSocketTransport(
				{ botToken: TOKEN },
				{ baseUrl: `http://localhost:${api.port}/api/v10`, onReady: (info) => ready.push(info) },
			);
			expect(transport.connectionState().state).toBe("down");
			const started = await transport.start({
				message: async (event) => {
					messages.push(event);
					h.notify();
				},
				interaction: async () => {},
			});
			expect(started).toEqual({ botUserId: BOT, applicationId: APP });
			expect(ready).toEqual([{ resumed: false }]);
			expect(transport.connectionState().state).toBe("up");
			expect(await transport.createMessage({ channelId: "20", content: "hi" })).toEqual({ id: "901" });
			expect(restCalls).toEqual([
				"GET /api/v10/oauth2/applications/@me",
				"GET /api/v10/gateway/bot",
				"POST /api/v10/channels/20/messages",
			]);
			h.send(0, {
				op: 0,
				t: "MESSAGE_CREATE",
				s: 2,
				d: { id: "1", channel_id: "2", author: { id: "3" }, content: "x", type: 0 },
			});
			await h.until(() => messages.length === 1);
		} finally {
			void api.stop(true);
		}
	});

	test("an app without the Message Content intent bits is refused at start with a fatal 4014", async () => {
		const h = startHarness();
		harness = h;
		let flags: number | undefined = 0;
		const fatals: string[] = [];
		const api = Bun.serve({
			port: 0,
			fetch(req) {
				const url = new URL(req.url);
				if (url.pathname.endsWith("/gateway/bot")) return Response.json({ url: `ws://localhost:${h.port}/gateway` });
				if (url.pathname.endsWith("/oauth2/applications/@me")) return Response.json({ id: "app-id", flags });
				return Response.json({ id: BOT });
			},
		});
		try {
			transport = new DiscordSocketTransport(
				{ botToken: TOKEN },
				{ baseUrl: `http://localhost:${api.port}/api/v10`, onFatal: (error) => fatals.push(error.message) },
			);
			let refused: unknown;
			try {
				await transport.start({ message: async () => {}, interaction: async () => {} });
			} catch (err) {
				refused = err;
			}
			expect(refused).toBeInstanceOf(DiscordGatewayFatalError);
			const fatal = refused as DiscordGatewayFatalError;
			expect(fatal.code).toBe(4014);
			expect(fatal.message).toBe(INTENT_FATAL_MESSAGE);
			expect(fatals).toEqual([INTENT_FATAL_MESSAGE]);
			expect(h.conns).toHaveLength(0);
			expect(transport.connectionState().state).toBe("down");
			flags = (1 << 18) | (1 << 19);
			const started = await transport.start({ message: async () => {}, interaction: async () => {} });
			expect(started).toEqual({ botUserId: BOT, applicationId: APP });
			expect(transport.connectionState().state).toBe("up");
		} finally {
			void api.stop(true);
		}
	});

	test("r62 F2+F6: an app with an Interactions Endpoint URL is refused at start instead of warning", async () => {
		const h = startHarness();
		harness = h;
		const api = Bun.serve({
			port: 0,
			fetch(req) {
				const url = new URL(req.url);
				if (url.pathname.endsWith("/gateway/bot")) return Response.json({ url: `ws://localhost:${h.port}/gateway` });
				if (url.pathname.endsWith("/oauth2/applications/@me"))
					return Response.json({
						id: "app-id",
						flags: (1 << 18) | (1 << 19),
						interactions_endpoint_url: "https://buttons.example.com/discord",
					});
				return Response.json({ id: BOT });
			},
		});
		try {
			transport = new DiscordSocketTransport({ botToken: TOKEN }, { baseUrl: `http://localhost:${api.port}/api/v10` });
			let refused: unknown;
			try {
				await transport.start({ message: async () => {}, interaction: async () => {} });
			} catch (err) {
				refused = err;
			}
			expect(refused).toBeInstanceOf(Error);
			expect((refused as Error).message).toContain("Interactions Endpoint URL");
			expect(h.conns).toHaveLength(0);
			expect(transport.connectionState().state).toBe("down");
		} finally {
			void api.stop(true);
		}
	});

	test("r62 F2: a 5xx preflight failure is retried and the start succeeds", async () => {
		const h = startHarness();
		harness = h;
		let appHits = 0;
		const waits: number[] = [];
		const api = Bun.serve({
			port: 0,
			fetch(req) {
				const url = new URL(req.url);
				if (url.pathname.endsWith("/gateway/bot")) return Response.json({ url: `ws://localhost:${h.port}/gateway` });
				if (url.pathname.endsWith("/oauth2/applications/@me")) {
					appHits += 1;
					if (appHits === 1) return Response.json({ message: "Internal Server Error" }, { status: 500 });
					return Response.json({ id: "app-id", flags: (1 << 18) | (1 << 19) });
				}
				return Response.json({ id: BOT });
			},
		});
		try {
			transport = new DiscordSocketTransport(
				{ botToken: TOKEN },
				{
					baseUrl: `http://localhost:${api.port}/api/v10`,
					sleepMs: async (ms) => {
						waits.push(ms);
					},
				},
			);
			const started = await transport.start({ message: async () => {}, interaction: async () => {} });
			expect(started).toEqual({ botUserId: BOT, applicationId: APP });
			expect(appHits).toBe(2);
			expect(waits).toEqual([1_000]);
			expect(transport.connectionState().state).toBe("up");
		} finally {
			void api.stop(true);
		}
	});

	test("r62 F2: a 429 preflight failure waits out retry_after and the start succeeds", async () => {
		const h = startHarness();
		harness = h;
		let appHits = 0;
		const waits: number[] = [];
		const api = Bun.serve({
			port: 0,
			fetch(req) {
				const url = new URL(req.url);
				if (url.pathname.endsWith("/gateway/bot")) return Response.json({ url: `ws://localhost:${h.port}/gateway` });
				if (url.pathname.endsWith("/oauth2/applications/@me")) {
					appHits += 1;
					if (appHits === 1) return Response.json({ retry_after: 1 }, { status: 429 });
					return Response.json({ id: "app-id", flags: (1 << 18) | (1 << 19) });
				}
				return Response.json({ id: BOT });
			},
		});
		try {
			transport = new DiscordSocketTransport(
				{ botToken: TOKEN },
				{
					baseUrl: `http://localhost:${api.port}/api/v10`,
					// A real wait: the REST layer's own bucket enforces retry_after in real time, so an instant
					// fake sleep would hit the still-closed bucket on the retry.
					sleepMs: async (ms) => {
						waits.push(ms);
						await Bun.sleep(ms);
					},
				},
			);
			const started = await transport.start({ message: async () => {}, interaction: async () => {} });
			expect(started).toEqual({ botUserId: BOT, applicationId: APP });
			expect(appHits).toBe(2);
			expect(waits).toEqual([1_000]);
			expect(transport.connectionState().state).toBe("up");
		} finally {
			void api.stop(true);
		}
	});

	test("r62 F2: a definitive preflight failure fails at once, an ambiguous one exhausts its retries", async () => {
		const h = startHarness();
		harness = h;
		// A 401 is definitive: one hit, no wait.
		let appHits = 0;
		const waits: number[] = [];
		const api401 = Bun.serve({
			port: 0,
			fetch(req) {
				const url = new URL(req.url);
				if (url.pathname.endsWith("/gateway/bot")) return Response.json({ url: `ws://localhost:${h.port}/gateway` });
				if (url.pathname.endsWith("/oauth2/applications/@me")) {
					appHits += 1;
					return Response.json({ message: "Unauthorized" }, { status: 401 });
				}
				return Response.json({ id: BOT });
			},
		});
		try {
			transport = new DiscordSocketTransport(
				{ botToken: TOKEN },
				{
					baseUrl: `http://localhost:${api401.port}/api/v10`,
					sleepMs: async (ms) => {
						waits.push(ms);
					},
				},
			);
			let refused: unknown;
			try {
				await transport.start({ message: async () => {}, interaction: async () => {} });
			} catch (err) {
				refused = err;
			}
			expect(refused).toBeInstanceOf(DiscordCallError);
			expect((refused as DiscordCallError).kind).toBe("definitive");
			expect(appHits).toBe(1);
			expect(waits).toEqual([]);
		} finally {
			void api401.stop(true);
		}
		// A 500 is ambiguous: three hits, 1 s then 2 s of waiting, then the last failure surfaces.
		appHits = 0;
		waits.length = 0;
		const api500 = Bun.serve({
			port: 0,
			fetch(req) {
				const url = new URL(req.url);
				if (url.pathname.endsWith("/gateway/bot")) return Response.json({ url: `ws://localhost:${h.port}/gateway` });
				if (url.pathname.endsWith("/oauth2/applications/@me")) {
					appHits += 1;
					return Response.json({ message: "Internal Server Error" }, { status: 500 });
				}
				return Response.json({ id: BOT });
			},
		});
		try {
			transport = new DiscordSocketTransport(
				{ botToken: TOKEN },
				{
					baseUrl: `http://localhost:${api500.port}/api/v10`,
					sleepMs: async (ms) => {
						waits.push(ms);
					},
				},
			);
			let refused: unknown;
			try {
				await transport.start({ message: async () => {}, interaction: async () => {} });
			} catch (err) {
				refused = err;
			}
			expect(refused).toBeInstanceOf(DiscordCallError);
			expect((refused as DiscordCallError).kind).toBe("ambiguous");
			expect(appHits).toBe(3);
			expect(waits).toEqual([1_000, 2_000]);
			expect(h.conns).toHaveLength(0);
		} finally {
			void api500.stop(true);
		}
	});

	test("r64 F3: a 429 with retry_after above the old 10 s per-wait cap succeeds inside the cumulative budget", async () => {
		// The old per-wait cap burned all 3 attempts before a bucket with retry_after 25 s unparked (10 s + 10 s,
		// then the third attempt still hit the parked bucket). The cumulative 60 s budget waits the full 25 s once.
		let hits = 0;
		const waits: number[] = [];
		const rest = {
			getCurrentApplication: async () => {
				hits += 1;
				if (hits === 1) throw new DiscordRateLimitedError(25_000);
				return { flags: (1 << 18) | (1 << 19), interactionsEndpointUrl: undefined };
			},
		};
		await preflightApplication(rest, { sleepMs: async (ms) => void waits.push(ms) }, {});
		expect(hits).toBe(2);
		expect(waits).toEqual([25_000]);
	});

	test("r64 F3: a bucket parked past the cumulative budget fails after one capped wait", async () => {
		let hits = 0;
		const waits: number[] = [];
		const rest = {
			getCurrentApplication: async () => {
				hits += 1;
				throw new DiscordRateLimitedError(70_000);
			},
		};
		let refused: unknown;
		try {
			await preflightApplication(rest, { sleepMs: async (ms) => void waits.push(ms) }, {});
		} catch (err) {
			refused = err;
		}
		expect(refused).toBeInstanceOf(DiscordRateLimitedError);
		// One 60 s wait spends the whole budget; the retry still hits the parked bucket and the budget is gone.
		expect(hits).toBe(2);
		expect(waits).toEqual([60_000]);
	});

	test("r70 F3: a stop during preflight leaves no live gateway, and a later start works", async () => {
		const h = startHarness();
		harness = h;
		let releasePreflight!: () => void;
		let notePreflightHit!: () => void;
		const preflightGate = new Promise<void>((resolve) => {
			releasePreflight = resolve;
		});
		// The REST hit itself resolves this: `h.until` only wakes on gateway events, never on a REST hit.
		const preflightHit = new Promise<void>((resolve) => {
			notePreflightHit = resolve;
		});
		const api = Bun.serve({
			port: 0,
			async fetch(req) {
				const url = new URL(req.url);
				if (url.pathname.endsWith("/gateway/bot")) return Response.json({ url: `ws://localhost:${h.port}/gateway` });
				if (url.pathname.endsWith("/oauth2/applications/@me")) {
					notePreflightHit();
					await preflightGate;
					return Response.json({ id: "app-id", flags: (1 << 18) | (1 << 19) });
				}
				return Response.json({ id: BOT });
			},
		});
		try {
			transport = new DiscordSocketTransport({ botToken: TOKEN }, { baseUrl: `http://localhost:${api.port}/api/v10` });
			const starting = transport.start({ message: async () => {}, interaction: async () => {} });
			await preflightHit;
			await transport.stop();
			releasePreflight();
			let refused: unknown;
			try {
				await starting;
			} catch (err) {
				refused = err;
			}
			expect(refused).toBeInstanceOf(Error);
			expect((refused as Error).message).toBe("discord transport stopped before start");
			expect(h.conns).toHaveLength(0);
			expect(transport.connectionState().state).toBe("down");
			// The stopped start left no stale gateway behind: a fresh start connects.
			const started = await transport.start({ message: async () => {}, interaction: async () => {} });
			expect(started).toEqual({ botUserId: BOT, applicationId: APP });
			expect(h.conns).toHaveLength(1);
			expect(transport.connectionState().state).toBe("up");
		} finally {
			void api.stop(true);
		}
	});

	test("r70 F3 (property): a stop during any preflight retry wait leaves no live gateway", async () => {
		await assertAsyncProp(
			fc.asyncProperty(fc.integer({ min: 1, max: 2 }), async (stopAtAttempt) => {
				const h = startHarness();
				let appHits = 0;
				const waits: number[] = [];
				const api = Bun.serve({
					port: 0,
					fetch(req) {
						const url = new URL(req.url);
						if (url.pathname.endsWith("/gateway/bot"))
							return Response.json({ url: `ws://localhost:${h.port}/gateway` });
						if (url.pathname.endsWith("/oauth2/applications/@me")) {
							appHits += 1;
							if (appHits <= 2) return Response.json({ message: "Internal Server Error" }, { status: 500 });
							return Response.json({ id: "app-id", flags: (1 << 18) | (1 << 19) });
						}
						return Response.json({ id: BOT });
					},
				});
				let stoppedTransport: DiscordSocketTransport | undefined;
				try {
					stoppedTransport = new DiscordSocketTransport(
						{ botToken: TOKEN },
						{
							baseUrl: `http://localhost:${api.port}/api/v10`,
							sleepMs: async (ms) => {
								waits.push(ms);
								if (waits.length === stopAtAttempt) await stoppedTransport?.stop();
							},
						},
					);
					let refused: unknown;
					try {
						await stoppedTransport.start({ message: async () => {}, interaction: async () => {} });
					} catch (err) {
						refused = err;
					}
					expect(refused).toBeInstanceOf(Error);
					expect((refused as Error).message).toBe("discord transport stopped before start");
					expect(h.conns).toHaveLength(0);
					expect(stoppedTransport.connectionState().state).toBe("down");
				} finally {
					await stoppedTransport?.stop();
					h.stop();
					void api.stop(true);
				}
			}),
			10,
		);
	});

	test("applies the configured display name once at start; a refused patch is logged, not fatal", async () => {
		const h = startHarness();
		harness = h;
		const patches: Array<{ name: string | undefined }> = [];
		const api = Bun.serve({
			port: 0,
			async fetch(req) {
				const url = new URL(req.url);
				if (url.pathname.endsWith("/gateway/bot")) return Response.json({ url: `ws://localhost:${h.port}/gateway` });
				if (url.pathname.endsWith("/oauth2/applications/@me"))
					return Response.json({ id: "app-id", flags: (1 << 18) | (1 << 19) });
				if (req.method === "PATCH") {
					patches.push({
						name: (JSON.parse(await req.text()) as { display_name?: unknown }).display_name as string,
					});
					return Response.json({ message: "Invalid Form Body" }, { status: 400 });
				}
				return Response.json({ id: BOT });
			},
		});
		const lifecycle: GatewayLifecycleEvent[] = [];
		const errors: string[] = [];
		const original = console.error;
		console.error = (line: string) => errors.push(String(line));
		try {
			transport = new DiscordSocketTransport(
				{ botToken: TOKEN },
				{
					baseUrl: `http://localhost:${api.port}/api/v10`,
					displayName: "bot-a",
					onLifecycle: (event) => lifecycle.push(event),
				},
			);
			const started = await transport.start({
				message: async () => {},
				interaction: async () => {},
			});
			expect(started).toEqual({ botUserId: BOT, applicationId: APP });
			expect(transport.connectionState().state).toBe("up");
			expect(patches).toEqual([{ name: "bot-a" }]);
			expect(lifecycle).toEqual([
				{ type: "connected" },
				{ type: "display_name_failed", detail: "discord_http_400 Invalid Form Body" },
			]);
			expect(errors).toEqual([]);
		} finally {
			console.error = original;
			void api.stop(true);
		}
	});

	test("a gateway error reaches the lifecycle callback only, never console.error", async () => {
		const h = startHarness();
		harness = h;
		const api = Bun.serve({
			port: 0,
			fetch(req) {
				const url = new URL(req.url);
				if (url.pathname.endsWith("/gateway/bot")) return Response.json({ url: `ws://localhost:${h.port}/gateway` });
				if (url.pathname.endsWith("/oauth2/applications/@me"))
					return Response.json({ id: "app-id", flags: (1 << 18) | (1 << 19) });
				return Response.json({ id: BOT });
			},
		});
		const lifecycle: GatewayLifecycleEvent[] = [];
		const errors: string[] = [];
		const original = console.error;
		console.error = (line: string) => errors.push(String(line));
		try {
			transport = new DiscordSocketTransport(
				{ botToken: TOKEN },
				{
					baseUrl: `http://localhost:${api.port}/api/v10`,
					onLifecycle: (event) => {
						lifecycle.push(event);
						h.notify();
					},
				},
			);
			await transport.start({
				message: async () => {
					throw new Error("handler boom");
				},
				interaction: async () => {},
			});
			h.send(0, {
				op: 0,
				t: "MESSAGE_CREATE",
				s: 2,
				d: { id: "1", channel_id: "2", author: { id: "3" }, content: "x", type: 0 },
			});
			await h.until(() => lifecycle.some((event) => event.type === "error"));
			expect(lifecycle).toContainEqual({ type: "error", detail: "handler boom" });
			expect(errors).toEqual([]);
			expect(transport.connectionState().state).toBe("up");
		} finally {
			console.error = original;
			void api.stop(true);
		}
	});
});

describe("resumeGatewayError", () => {
	// base + resume pairs outside the allowlist: the exact refusal line every one of them gets.
	const denied: Array<[string | undefined, string | undefined]> = [
		["wss://user:pass@gateway.discord.gg", "wss://gateway.discord.gg"],
		["wss://gateway.discord.gg", "ws://localhost:9/gateway"],
		["ws://localhost:9", "wss://gateway.discord.gg"],
		["wss://evil.example.com", "wss://gateway.discord.gg"],
		["wss://gateway.discord.gg", undefined],
		["wss://gateway.discord.gg", "::not a base::"],
		["javascript:alert(1)", "wss://gateway.discord.gg"],
		// r66 F8: a query or fragment can carry credentials outside userinfo, so it refuses on either side —
		// the stored URLs never carry either (`withQuery` adds `?v=10&encoding=json` at connect time only).
		["wss://gateway.discord.gg/?token=x", "wss://gateway.discord.gg"],
		["wss://gateway.discord.gg/#frag", "wss://gateway.discord.gg"],
		["ws://localhost:9/?x=1", "ws://localhost:9/gateway"],
		["wss://gateway.discord.gg", "wss://gateway.discord.gg/?v=10"],
	];
	const allowed: Array<[string, string]> = [
		["wss://discord.gg", "wss://gateway.discord.gg"],
		["wss://gateway.discord.gg", "wss://gateway.discord.gg"],
		["ws://localhost:9", "ws://localhost:9/gateway"],
		["ws://mine.localhost:9", "http://127.0.0.1:8/api"],
		["wss://[::1]:9", "http://127.0.0.1:8/api"],
	];

	test("deny: credentials, scheme mismatches, hosts outside the base's allowlist, unreadable urls", () => {
		for (const [resume, base] of denied) expect(resumeGatewayError(resume, base)).toBe(RESUME_DENIED);
	});

	test("allow: discord.gg family on the production base, loopback ws/wss on a loopback base", () => {
		for (const [resume, base] of allowed) expect(resumeGatewayError(resume, base)).toBeUndefined();
	});
});
