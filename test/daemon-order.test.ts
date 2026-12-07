// I17: start is recovery → adapter → IPC → new children; stop is IPC → adapter → drain of running turns → ledger close.
// Only the injected seams are used: the log sink, the wrapped channel binding, the driver factory and a driver's prompt().
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ChannelBinding } from "../src/channel/adapter";
import { openBotStore } from "../src/core/origin";
import { Daemon } from "../src/daemon/daemon";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { discordBinding, makeHome, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { daemonTestOptions } from "./helpers/disk";
import { until } from "./helpers/process-wait";

const DEAD = `discord/dm/${OWNER_DM}`; // an origin whose dispatched row a dead process left behind
const FRESH_DM = "200000000000000002"; // gitleaks:allow (fake snowflake)
const FRESH = `discord/dm/${FRESH_DM}`; // an origin with a pending row: its child starts after recovery
const MSG = (n: number): string => `70000000000000000${n}`;
const clock = { now: () => Date.now() };

let home: TestHome;
let sessions: FakeSessionStore;
let events: string[];
let daemon: Daemon | undefined;

beforeEach(() => {
	home = makeHome("jabbu-daemon-order-");
	sessions = new FakeSessionStore();
	events = [];
	daemon = undefined;
});

afterEach(async () => {
	await daemon?.stop();
	home.remove();
});

/** Seeds `DEAD` with a dispatched row (its turn answered in the omp session) and `FRESH` with a pending row. */
async function seedLedger(): Promise<void> {
	const previous = new FakeOmpDriver({ sessionDir: "sess/dead", store: sessions });
	await previous.start();
	await previous.openSession();
	const cursor = await previous.leafId();
	const final = Promise.withResolvers<void>();
	previous.onFinal(() => final.resolve());
	const opRef = await previous.prompt(`was-in-flight`);
	await final.promise;
	await previous.stop();
	const seed = openBotStore(join(home.dir, "jabbu.db"), clock, "Asia/Seoul");
	seed.ensureOrigin(DEAD, "sess/dead");
	seed.recordInbound({
		originKey: DEAD,
		platformMessageId: `${OWNER_DM}:${MSG(1)}`,
		textRef: "was-in-flight",
		threadRef: `${OWNER_DM}:${MSG(1)}`,
	});
	seed.markDispatched(`${OWNER_DM}:${MSG(1)}`, { opRef, entryCursor: cursor });
	seed.ensureOrigin(FRESH, "sess/fresh");
	seed.recordInbound({
		originKey: FRESH,
		platformMessageId: `${FRESH_DM}:${MSG(2)}`,
		textRef: "left-pending",
		threadRef: `${FRESH_DM}:${MSG(2)}`,
	});
	seed.close();
}

/** The Discord binding whose adapter notes, inside `start()` and `stop()`, what already exists. */
function observedBinding(
	transport: WaitingDiscordTransport,
	look: () => string,
	onStop: () => Promise<void> = async () => undefined,
): ChannelBinding {
	const inner = discordBinding(transport);
	return {
		port: inner.port,
		createAdapter(deps) {
			const adapter = inner.createAdapter(deps);
			const start = adapter.start.bind(adapter);
			const stop = adapter.stop.bind(adapter);
			adapter.start = async () => {
				events.push(`adapter.start ${look()}`);
				await start();
			};
			adapter.stop = async () => {
				events.push(`adapter.stop ${look()}`);
				await onStop();
				await stop();
			};
			return adapter;
		},
	};
}

function build(opts: {
	binding: ChannelBinding;
	driver?: (sessionDir: string) => FakeOmpDriver;
	stopDrainMs?: number;
}): Daemon {
	const built: Daemon = new Daemon({
		...daemonTestOptions(),
		config: home.config,
		channels: [opts.binding],
		log: createLogger({
			sink: (line) => {
				for (const name of ["daemon_start", "recovery_done", "daemon_ready", "daemon_stop"])
					if (line.includes(`event=${name}`)) events.push(`log ${name}`);
			},
			clock,
			redact,
		}),
		ompVersion: "omp-test 0",
		bootId: "boot",
		...(opts.stopDrainMs === undefined ? {} : { stopDrainMs: opts.stopDrainMs }),
		driverFactory: (origin, sessionDir) => {
			events.push(`driver ${origin === DEAD ? "recovery" : "fresh"} socket=${existsSync(built.socketPath)}`);
			return opts.driver?.(sessionDir) ?? new FakeOmpDriver({ sessionDir, store: sessions });
		},
	});
	return built;
}

describe("daemon start and stop order (I17)", () => {
	test("start: recovery settles before the adapter starts, the IPC socket appears after it, new children come last", async () => {
		await seedLedger();
		const transport = new WaitingDiscordTransport();
		const look = () =>
			`socket=${existsSync(daemon?.socketPath ?? "")} dead=${daemon?.store.getInbound(`${OWNER_DM}:${MSG(1)}`)?.state}`;
		daemon = build({ binding: observedBinding(transport, look) });
		await daemon.start();
		await transport.waitForPosts((text) => text.includes("left-pending"));
		const at = (prefix: string) => events.findIndex((event) => event.startsWith(prefix));
		const adapterStart = events[at("adapter.start")] ?? "";
		// Recovery ran first: its child exists and the dead process's row is no longer dispatched when the adapter starts.
		expect(at("log recovery_done")).toBeGreaterThanOrEqual(0);
		expect(at("driver recovery")).toBeLessThan(at("adapter.start"));
		expect(at("log recovery_done")).toBeLessThan(at("adapter.start"));
		expect(adapterStart).toContain("dead=answered");
		// The IPC socket is not there while the adapter starts, and is there when the new child is made.
		expect(adapterStart).toContain("socket=false");
		expect(events[at("driver fresh")]).toBe("driver fresh socket=true");
		expect(at("adapter.start")).toBeLessThan(at("driver fresh"));
	});

	test("stop: the IPC socket goes first, then the adapter, then the running turn is waited for before the ledger closes", async () => {
		const transport = new WaitingDiscordTransport();
		let held: FakeOmpDriver | undefined;
		let hops = 0;
		const adapterStopping = Promise.withResolvers<void>();
		const look = () => `socket=${existsSync(daemon?.socketPath ?? "")}`;
		daemon = build({
			binding: observedBinding(transport, look, async () => adapterStopping.resolve()),
			driver: (sessionDir) => {
				held = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true });
				return held;
			},
			stopDrainMs: 10_000,
		});
		await daemon.start();
		await daemon.inject({ origin: DEAD, asOwner: true, text: "held turn" });
		await until(() => daemon?.drainCounts().turns === 1, "the injected turn is running");
		let stopped = false;
		const stopping = daemon.stop().then(() => {
			stopped = true;
		});
		await adapterStopping.promise;
		// The adapter stops with the socket already gone, and the daemon waits on the open turn instead of finishing.
		expect(events.find((event) => event.startsWith("adapter.stop"))).toBe("adapter.stop socket=false");
		expect(stopped).toBe(false);
		// The steps between the adapter stop and the drain only chain resolved promises, so a few loop turns reach the drain.
		await until(() => ++hops > 5, "the shutdown reaches the drain of the running turn");
		expect(stopped).toBe(false);
		events.push("release");
		held?.release();
		await stopping;
		const order = (name: string) => events.indexOf(name);
		expect(order("adapter.stop socket=false")).toBeLessThan(order("release"));
		expect(order("release")).toBeLessThan(order("log daemon_stop"));
		// The ledger was still open while the turn ended: its row is answered, not left dispatched.
		const check = openBotStore(join(home.dir, "jabbu.db"), clock, "Asia/Seoul");
		try {
			expect(check.listInbound({ state: "answered" }).map((row) => row.textRef)).toContain("held turn");
		} finally {
			check.close();
		}
	});
});
