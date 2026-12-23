import { afterEach, describe, expect, test } from "bun:test";
import type { Server, ServerWebSocket } from "bun";
import { DiscordGateway, type GatewayTimers } from "../src/discord/gateway";
import { resumeGatewayError } from "../src/discord/gateway-guard";

const WAIT_MS = 5_000;
const TOKEN = "TEST-discord-0";
const RESUME_DENIED = "허용 범위 밖의 디스코드 재개 게이트웨이 주소라 연결을 거절했습니다";
/** 30초 대기 안에 하트비트가 울리지 않는 간격(첫 박동은 interval × 0.25). */
const INTERVAL = 200_000;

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
		for (const [id, timer] of [...this.pending].sort((a, b) => a[1].due - b[1].due)) {
			if (timer.due > target || !this.pending.delete(id)) continue;
			this.now = timer.due;
			timer.fn();
		}
		this.now = target;
	}
}

interface Conn {
	ws: ServerWebSocket<string>;
	path: string;
	ops: number[];
}

let server: Server<string> | undefined;
let gateway: DiscordGateway | undefined;

afterEach(() => {
	gateway?.stop();
	void server?.stop(true);
	gateway = undefined;
	server = undefined;
});

const hello = (interval: number) => ({ op: 10, d: { heartbeat_interval: interval } });

/** 연결마다 HELLO를 보내는 서버와, 그 서버에 붙는(아직 시작 전인) 게이트웨이. READY는 `ready()`로 직접 보낸다. */
function boot(query = "") {
	const conns: Conn[] = [];
	const waiters: Array<() => void> = [];
	const reconnects: string[] = [];
	const readies: boolean[] = [];
	const notify = (): void => {
		for (const wake of waiters.splice(0)) wake();
	};
	const live = Bun.serve<string>({
		port: 0,
		fetch: (req, s) =>
			s.upgrade(req, { data: new URL(req.url).pathname }) ? undefined : new Response(null, { status: 426 }),
		websocket: {
			open(ws) {
				conns.push({ ws, path: ws.data, ops: [] });
				ws.send(JSON.stringify(hello(INTERVAL)));
				notify();
			},
			message(ws, raw) {
				const frame: { op: number } = JSON.parse(String(raw));
				conns.find((c) => c.ws === ws)?.ops.push(frame.op);
				notify();
			},
		},
	});
	server = live;
	const timers = new FakeTimers();
	const gw = new DiscordGateway({
		token: TOKEN,
		url: `ws://localhost:${live.port}/gateway${query}`,
		handlers: { message: async () => {}, interaction: async () => {} },
		timers,
		now: () => timers.now,
		random: () => 0.25,
		backoffBaseMs: 100,
		identifyGapMs: 0,
		onReady: ({ resumed }) => {
			readies.push(resumed);
			notify();
		},
		onReconnect: (reason) => {
			reconnects.push(reason);
			notify();
		},
	});
	gateway = gw;
	const until = async (cond: () => boolean): Promise<void> => {
		while (!cond()) {
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const bound = setTimeout(() => reject(new Error("timed out waiting for condition")), WAIT_MS);
			waiters.push(resolve);
			await promise.finally(() => clearTimeout(bound));
		}
	};
	const send = (conn: number, payload: unknown): void => {
		conns[conn]?.ws.send(JSON.stringify(payload));
	};
	const ready = (conn: number, resumeQuery = ""): void => {
		send(conn, {
			op: 0,
			t: "READY",
			s: 1,
			d: {
				session_id: "sess-1",
				resume_gateway_url: `ws://localhost:${live.port}/resume${resumeQuery}`,
				user: { id: "500000000000000001" },
				application: { id: "600000000000000001" },
			},
		});
	};
	/** 서버가 하트비트를 요청해 답이 올 때까지 기다린다: 앞서 보낸 프레임은 모두 처리된 뒤다. */
	const settle = async (conn: number): Promise<void> => {
		const beats = (): number => conns[conn]?.ops.filter((op) => op === 1).length ?? 0;
		const before = beats();
		send(conn, { op: 1 });
		await until(() => beats() > before);
	};
	const start = (): void => {
		void gw.start().catch(() => undefined);
	};
	return { conns, reconnects, readies, timers, until, send, ready, settle, start };
}

describe("버전·인코딩 쿼리가 붙은 게이트웨이 주소", () => {
	const query = "?v=10&encoding=json";

	test("기본 주소에 쿼리가 있어도 READY를 받아들여 연결이 올라오고 재개 주소를 따라간다", async () => {
		for (const resumeQuery of ["", query]) {
			const { conns, reconnects, readies, until, ready, start } = boot(query);
			start();
			await until(() => conns[0]?.ops.includes(2) === true);
			ready(0, resumeQuery);
			await until(() => readies.length === 1 || reconnects.length === 1);
			expect(reconnects).toEqual([]);
			conns[0]?.ws.close(4000);
			await until(() => reconnects.length === 1);
			gateway?.stop();
			void server?.stop(true);
		}
	});

	test("알려진 쿼리만 허용하고 다른 호스트·평문·자격 정보·모르는 키·해시는 그대로 거절한다", () => {
		const base = `wss://gateway.discord.gg/${query}`;
		expect(resumeGatewayError("wss://resume.discord.gg", base)).toBeUndefined();
		expect(resumeGatewayError(`wss://resume.discord.gg/${query}`, "wss://gateway.discord.gg")).toBeUndefined();
		const denied = [
			`wss://evil.example.com/${query}`,
			`ws://resume.discord.gg/${query}`,
			`wss://user:pass@resume.discord.gg/${query}`,
			`wss://resume.discord.gg/${query}&token=x`,
			"wss://resume.discord.gg/?token=x",
			`wss://resume.discord.gg/${query}#frag`,
			"wss://resume.discord.gg/?v=secret",
			"wss://resume.discord.gg/?v=10&v=secret",
			"wss://resume.discord.gg/?encoding=etf",
		];
		for (const resume of denied) expect(resumeGatewayError(resume, base)).toBe(RESUME_DENIED);
		for (const bad of ["?token=x", `${query}&token=x`, `${query}#frag`])
			expect(resumeGatewayError("wss://resume.discord.gg", `wss://gateway.discord.gg/${bad}`)).toBe(RESUME_DENIED);
	});
});

describe("한 소켓에 반복해서 오는 HELLO", () => {
	test("READY 전의 두 번째 HELLO는 다시 Identify하지 않고 기존 타이머를 그대로 둔다", async () => {
		const { conns, reconnects, timers, until, send, settle, start } = boot();
		start();
		await until(() => conns[0]?.ops.includes(2) === true);
		expect(timers.delays()).toEqual([30_000, INTERVAL * 0.25]);
		timers.advance(20_000);
		send(0, hello(400_000));
		await settle(0);
		expect(conns[0]?.ops).toEqual([2, 1]);
		expect(timers.delays()).toEqual([30_000, INTERVAL * 0.25]);
		timers.advance(10_000);
		expect(reconnects).toEqual(["ready timeout"]);
	});

	test("READY 뒤의 HELLO는 아무것도 다시 보내지 않고 대기 시간도 새로 걸지 않는다", async () => {
		const { conns, readies, timers, until, send, ready, settle, start } = boot();
		start();
		await until(() => conns[0]?.ops.includes(2) === true);
		ready(0);
		await until(() => readies.length === 1);
		send(0, hello(INTERVAL));
		await settle(0);
		expect(conns[0]?.ops).toEqual([2, 1]);
		expect(timers.delays()).toEqual([INTERVAL * 0.25]);
	});

	test("다시 연결한 새 소켓의 첫 HELLO에는 Resume이나 Identify를 정상으로 보낸다", async () => {
		const { conns, readies, timers, until, ready, start } = boot();
		start();
		await until(() => conns[0]?.ops.includes(2) === true);
		ready(0);
		await until(() => readies.length === 1);
		conns[0]?.ws.close(4000);
		await until(() => timers.delays().includes(100));
		timers.advance(100);
		await until(() => conns[1]?.ops.includes(6) === true);
		conns[1]?.ws.close(4009);
		await until(() => timers.delays().includes(200));
		timers.advance(200);
		await until(() => conns[2]?.ops.includes(2) === true);
	});
});
