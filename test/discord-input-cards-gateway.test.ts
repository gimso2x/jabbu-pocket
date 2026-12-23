import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Server, ServerWebSocket } from "bun";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import type { Daemon } from "../src/daemon/daemon";
import { type ApplicationInfo, type GatewayLifecycleEvent, preflightApplication } from "../src/discord/app-check";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import { DiscordGateway, type GatewayTimers } from "../src/discord/gateway";
import { DiscordSocketTransport } from "../src/discord/socket-transport";
import type { DiscordHandlers } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { makeHome, OWNER } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

const TOKEN = "TEST-discord-0";
const BOT = "500000000000000001";
const APP = "600000000000000001";
const OK_APP: ApplicationInfo = { flags: 1 << 18, interactionsEndpointUrl: undefined };
const IDLE: DiscordHandlers = { message: async () => {}, interaction: async () => {} };
const DAY_MS = 24 * 60 * 60 * 1_000;

const stoppers: Array<() => unknown> = [];
afterEach(async () => {
	for (const stop of stoppers.splice(0).reverse()) await stop();
});

/** Manual clock: a timer fires only when the test takes it, earliest first. */
class FakeTimers implements GatewayTimers {
	now = 0;
	#seq = 0;
	readonly pending = new Map<number, { fn: () => void; due: number; ms: number }>();
	#waiter: (() => void) | undefined;

	set(fn: () => void, ms: number): unknown {
		this.#seq += 1;
		this.pending.set(this.#seq, { fn, due: this.now + ms, ms });
		this.#waiter?.();
		return this.#seq;
	}

	clear(handle: unknown): void {
		this.pending.delete(handle as number);
	}

	/** Moves the clock to the earliest pending timer and runs it. */
	fire(): void {
		let next: [number, { fn: () => void; due: number }] | undefined;
		for (const entry of this.pending) if (next === undefined || entry[1].due < next[1].due) next = entry;
		if (next === undefined) throw new Error("no pending timer");
		this.pending.delete(next[0]);
		this.now = next[1].due;
		next[1].fn();
	}
}

/** Events the server and the gateway raise; `until` wakes on each one instead of polling. */
class Signal {
	#waiters: Array<() => void> = [];
	notify = (): void => {
		for (const wake of this.#waiters.splice(0)) wake();
	};
	async until(cond: () => boolean): Promise<void> {
		while (!cond()) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#waiters.push(resolve);
			await promise;
		}
	}
}

interface GatewayServer {
	url: string;
	sockets: ServerWebSocket<undefined>[];
	identifies: number;
}

/** A gateway that sends HELLO and answers each Identify with `onIdentify`. */
function gatewayServer(
	signal: Signal,
	onIdentify: (ws: ServerWebSocket<undefined>, url: string) => void,
): GatewayServer {
	const state: GatewayServer = { url: "", sockets: [], identifies: 0 };
	const server = Bun.serve<undefined>({
		port: 0,
		fetch: (req, s) => (s.upgrade(req, { data: undefined }) ? undefined : new Response("", { status: 426 })),
		websocket: {
			open(ws) {
				state.sockets.push(ws);
				ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 2 ** 30 } }));
			},
			message(ws, raw) {
				const frame = JSON.parse(String(raw)) as { op: number };
				if (frame.op === 1) ws.send(JSON.stringify({ op: 11 }));
				if (frame.op === 2) {
					state.identifies += 1;
					onIdentify(ws, state.url);
				}
				signal.notify();
			},
		},
	});
	state.url = `ws://localhost:${server.port}`;
	stoppers.push(() => server.stop(true));
	return state;
}

const sendReady = (ws: ServerWebSocket<undefined>, url: string): void => {
	ws.send(
		JSON.stringify({
			op: 0,
			t: "READY",
			s: 1,
			d: { session_id: "s", resume_gateway_url: url, user: { id: BOT }, application: { id: APP } },
		}),
	);
};

/** REST double: `app` answers the preflight read, the gateway lookup points at `gatewayUrl`. */
function restApi(gatewayUrl: string, app: () => Response): string {
	const server: Server<undefined> = Bun.serve({
		port: 0,
		fetch(req) {
			const path = new URL(req.url).pathname;
			if (path.endsWith("/oauth2/applications/@me")) return app();
			return Response.json({ url: gatewayUrl });
		},
	});
	stoppers.push(() => server.stop(true));
	return `http://localhost:${server.port}/api/v10`;
}

describe("기동 앱 조회의 일시 장애", () => {
	test("500과 429가 여섯 번 이어진 뒤 풀리면 저절로 붙고 대기마다 이유를 남긴다", async () => {
		const signal = new Signal();
		const gateway = gatewayServer(signal, sendReady);
		let hits = 0;
		const baseUrl = restApi(gateway.url, () => {
			hits += 1;
			if (hits > 6) return Response.json({ flags: 1 << 18 });
			return hits % 2 === 0
				? Response.json({ retry_after: 90 }, { status: 429 })
				: Response.json({ message: "Internal Server Error" }, { status: 500 });
		});
		let clock = 1_000_000;
		const waits: number[] = [];
		const lifecycle: GatewayLifecycleEvent[] = [];
		const transport = new DiscordSocketTransport(
			{ botToken: TOKEN },
			{
				baseUrl,
				now: () => clock,
				sleepMs: async (ms) => {
					waits.push(ms);
					clock += ms;
				},
				onLifecycle: (event) => lifecycle.push(event),
			},
		);
		stoppers.push(() => transport.stop());
		expect(await transport.start(IDLE)).toEqual({ botUserId: BOT, applicationId: APP });
		expect(hits).toBe(7);
		expect(waits).toEqual([1_000, 90_000, 4_000, 90_000, 16_000, 90_000]);
		const retries = lifecycle.filter((event) => event.type === "error");
		expect(retries).toHaveLength(6);
		expect(JSON.stringify(retries)).not.toContain(TOKEN);
	});

	test("네트워크 오류가 이어지면 대기가 60초까지 늘고 풀리면 끝난다", async () => {
		let hits = 0;
		const waits: number[] = [];
		const rest = {
			getCurrentApplication: async () => {
				hits += 1;
				if (hits <= 8) throw new DiscordCallError("ambiguous", "discord request failed: ECONNRESET");
				return OK_APP;
			},
		};
		await preflightApplication(rest, { sleepMs: async (ms) => void waits.push(ms) }, {});
		expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
	});

	test("토큰 거절(401)과 권한 거절(403)은 다시 시도하지 않고 바로 실패한다", async () => {
		for (const status of [401, 403]) {
			let hits = 0;
			const refusal = new DiscordCallError("definitive", `discord_http_${status}`, status);
			const rest = {
				getCurrentApplication: async (): Promise<ApplicationInfo> => {
					hits += 1;
					throw refusal;
				},
			};
			const waits: number[] = [];
			await expect(preflightApplication(rest, { sleepMs: async (ms) => void waits.push(ms) }, {})).rejects.toBe(
				refusal,
			);
			expect(hits).toBe(1);
			expect(waits).toEqual([]);
		}
	});

	test("긴 재시도 대기 중에 멈추면 바로 끝나고 타이머를 지우며 더 조회하지 않는다", async () => {
		let hits = 0;
		const waiting = Promise.withResolvers<void>();
		const rest = {
			getCurrentApplication: async (): Promise<ApplicationInfo> => {
				hits += 1;
				throw new DiscordRateLimitedError(3_600_000);
			},
		};
		const abort = new AbortController();
		const cleared = spyOn(globalThis, "clearTimeout");
		const set = spyOn(globalThis, "setTimeout");
		try {
			const running = preflightApplication(rest, { signal: abort.signal, onLifecycle: () => waiting.resolve() }, {});
			const outcome = running.then(
				() => "resolved",
				(error: unknown) => (error as Error).message,
			);
			await waiting.promise;
			await Promise.resolve();
			const at = set.mock.calls.findIndex((call) => call[1] === 3_600_000);
			expect(at).toBeGreaterThanOrEqual(0);
			abort.abort(new Error("stopped"));
			expect(await outcome).toBe("stopped");
			expect(cleared.mock.calls.some((call) => call[0] === set.mock.results[at]?.value)).toBe(true);
			expect(hits).toBe(1);
		} finally {
			set.mockRestore();
			cleared.mockRestore();
		}
	});

	test("전송이 재시도하며 기다리는 중 stop()하면 start가 끝나고 연결 상태는 down이다", async () => {
		let hits = 0;
		const baseUrl = restApi("ws://localhost:1", () => {
			hits += 1;
			return Response.json({ message: "Internal Server Error" }, { status: 500 });
		});
		const waiting = Promise.withResolvers<void>();
		const transport = new DiscordSocketTransport(
			{ botToken: TOKEN },
			{
				baseUrl,
				sleepMs: () => {
					waiting.resolve();
					return new Promise<void>(() => {});
				},
			},
		);
		stoppers.push(() => transport.stop());
		const outcome = transport.start(IDLE).then(
			() => "resolved",
			(error: unknown) => (error as Error).message,
		);
		await waiting.promise;
		expect(transport.connectionState().state).toBe("down");
		await transport.stop();
		expect(await outcome).toBe("discord transport stopped before start");
		expect(hits).toBe(1);
	});
});

describe("앱 조회를 재시도하는 동안의 데몬", () => {
	test("데몬은 정상으로 뜨고 Discord 어댑터는 붙은 채 연결 상태가 down이며 멈출 수 있다", async () => {
		const home = makeHome("jabbu-gateway-retry-");
		stoppers.push(() => home.remove());
		const baseUrl = restApi("ws://localhost:1", () =>
			Response.json({ message: "Internal Server Error" }, { status: 500 }),
		);
		const transport = new DiscordSocketTransport(
			{ botToken: TOKEN },
			{ baseUrl, sleepMs: () => new Promise<void>(() => {}) },
		);
		const logs: string[] = [];
		const sessions = new FakeSessionStore();
		const daemon: Daemon = testDaemon({
			config: home.config,
			channels: [new DiscordBinding(new DiscordChannel(transport, { ownerUserId: OWNER }), { startWaitMs: 10 })],
			log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => Date.now() }, redact }),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		stoppers.push(() => daemon.stop());
		await daemon.start();
		expect(logs.some((line) => line.includes("event=discord_start_pending"))).toBe(true);
		expect(logs.some((line) => line.includes("event=daemon_ready"))).toBe(true);
		expect(logs.some((line) => line.includes("event=adapter_start_failed"))).toBe(false);
		expect(transport.connectionState().state).toBe("down");
		expect(daemon.status().detachedAdapters ?? []).toEqual([]);
	});
});

describe("새 세션(Identify) 횟수 제한", () => {
	function bootGateway(signal: Signal, server: GatewayServer, timers: FakeTimers, errors: string[]): DiscordGateway {
		const gateway = new DiscordGateway({
			token: TOKEN,
			url: server.url,
			handlers: IDLE,
			timers,
			now: () => timers.now,
			random: () => 0.25,
			onReconnect: () => queueMicrotask(signal.notify),
			onReady: () => signal.notify(),
			onError: (error) => errors.push(error.message),
		});
		stoppers.push(() => gateway.stop());
		return gateway;
	}

	/** The delay of the one reconnect timer (the HELLO wait and the heartbeat are told apart by their length). */
	const reconnectDelay = (timers: FakeTimers): number | undefined =>
		[...timers.pending.values()].find((timer) => timer.ms !== 30_000 && timer.ms !== 2 ** 28)?.ms;

	test("하루 내내 세션이 무효가 되어도 Identify는 1,000회 이하이고 멈추지 않는다", async () => {
		const signal = new Signal();
		const server = gatewayServer(signal, (ws) => ws.send(JSON.stringify({ op: 9, d: false })));
		const timers = new FakeTimers();
		const errors: string[] = [];
		const gateway = bootGateway(signal, server, timers, errors);
		void gateway.start().catch(() => {});
		let identifies = 0;
		for (;;) {
			// Identify sent, op 9 answered, reconnect scheduled: then the clock jumps to it.
			await signal.until(() => server.identifies > identifies && reconnectDelay(timers) !== undefined);
			identifies = server.identifies;
			if (timers.now >= DAY_MS) break;
			timers.fire();
		}
		expect(identifies).toBeLessThanOrEqual(1_000);
		expect(identifies).toBeGreaterThan(800);
		expect(reconnectDelay(timers)).toBe(600_000);
		expect(errors.some((message) => message.includes("identify"))).toBe(true);
	}, 30_000);

	test("정상 연결이 된 뒤의 다음 끊김은 처음 지연으로 돌아간다", async () => {
		const signal = new Signal();
		let healthy = false;
		const server = gatewayServer(signal, (ws, url) => {
			if (healthy) sendReady(ws, url);
			else ws.send(JSON.stringify({ op: 9, d: false }));
		});
		const timers = new FakeTimers();
		const gateway = bootGateway(signal, server, timers, []);
		const started = gateway.start();
		const delays: number[] = [];
		for (let i = 1; i <= 8; i++) {
			await signal.until(() => server.identifies === i && reconnectDelay(timers) !== undefined);
			delays.push(reconnectDelay(timers) ?? 0);
			healthy = i === 8;
			timers.fire();
		}
		// max(1-5 s wait = 2000 ms here, backoff 1, 2, 4 ... 60 s).
		expect(delays).toEqual([5_000, 5_000, 5_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
		await started;
		// One beat acknowledged, then 60 s up by the clock: the connection counts as stable.
		const socket = server.sockets.at(-1);
		socket?.send(JSON.stringify({ op: 11 }));
		timers.now += 60_000;
		socket?.send(JSON.stringify({ op: 9, d: false }));
		await signal.until(() => reconnectDelay(timers) !== undefined);
		expect(reconnectDelay(timers)).toBe(2_000);
	});
});
