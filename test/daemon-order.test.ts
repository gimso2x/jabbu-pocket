import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelBinding } from "../src/channel/adapter";
import { OriginRouter, openBotStore } from "../src/core/origin";
import type { Daemon } from "../src/daemon/daemon";
import {
	DEFAULT_GATE_SWEEP_MS,
	DRAIN_CONTROL_REFUSED_TEXT,
	DRAIN_DEFERRED_COMMAND_TEXT,
} from "../src/daemon/daemon-constants";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonReviewSweep } from "../src/daemon/daemon-review";
import { callDaemon } from "../src/daemon/ipc";
import { packageVersion } from "../src/daemon/package-version";
import { UNKNOWN_NOTICE } from "../src/daemon/recovery";
import {
	RESTART_NOTICE_FILE,
	RESTART_NOTICE_TEXT,
	takeRestartMarker,
	writeRestartMarker,
} from "../src/daemon/restart-notice";
import { fatalHandler } from "../src/daemon/run";
import { createShutdown, stopBounded } from "../src/daemon/shutdown";
import { renderStatusText } from "../src/daemon/status-render";
import { type PendingTeardown, TeardownTracker } from "../src/daemon/teardown";
import { createLogger } from "../src/log";
import { type BackupResult, runBackup } from "../src/ops/backup";
import { createAggregatingLogger } from "../src/ops/log-hygiene";
import type { StatusReport } from "../src/ops/status";
import { redact } from "../src/redact";
import {
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER_DM,
	ownerMessage,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { killSpawned, runMain, spawnDaemon } from "./helpers/daemon-process";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";
import { isRoot } from "./helpers/privileges";
import { until } from "./helpers/process-wait";
import { echoes } from "./helpers/turn-prompt";
import { within } from "./helpers/within";

// I17: start is recovery → adapter → IPC → new children; stop is IPC → adapter → drain of running turns → ledger close.
// Only the injected seams are used: the log sink, the wrapped channel binding, the driver factory and a driver's prompt().
describe("daemon-order", () => {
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
		const seed = openBotStore(join(home.dir, "jabbu.db"), clock);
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
		const built: Daemon = testDaemon({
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
			const check = openBotStore(join(home.dir, "jabbu.db"), clock);
			try {
				expect(check.listInbound({ state: "answered" }).map((row) => row.textRef)).toContain("held turn");
			} finally {
				check.close();
			}
		});

		test("OriginRouter.close() still stops remaining mailboxes when one rejects and rethrows the first error", async () => {
			const store = openBotStore(join(home.dir, "router.db"), clock);
			const log = createLogger({ sink: () => {}, clock, redact });
			const stopped: string[] = [];
			const router = new OriginRouter({
				store,
				clock,
				log,
				timezone: "Asia/Seoul",
				sessionsRoot: join(home.dir, "sessions"),
				statusProvider: async () => "ok",
				driverFactory: (origin, sessionDir) => {
					const driver = new FakeOmpDriver({ sessionDir, store: sessions });
					const stop = driver.stop.bind(driver);
					driver.stop = async () => {
						stopped.push(origin);
						await stop();
						if (origin === DEAD) throw new Error("mailbox 1 stop boom");
					};
					return driver;
				},
			});
			try {
				await router.route({
					originKey: DEAD,
					platformMessageId: `${OWNER_DM}:${MSG(3)}`,
					ownerVerified: true,
					text: "first",
					threadRef: `${OWNER_DM}:${MSG(3)}`,
				});
				await router.route({
					originKey: FRESH,
					platformMessageId: `${FRESH_DM}:${MSG(4)}`,
					ownerVerified: true,
					text: "second",
					threadRef: `${FRESH_DM}:${MSG(4)}`,
				});
				await until(() => router.busyTurns() === 0, "both mailboxes settled");
				await expect(router.close()).rejects.toThrow("mailbox 1 stop boom");
				expect(stopped).toContain(DEAD);
				expect(stopped).toContain(FRESH);
			} finally {
				store.close();
			}
		});

		test("stop: still closes router and store when an adapter rejects, without logging daemon_stop", async () => {
			const transport = new WaitingDiscordTransport();
			let driverStopped = false;
			daemon = build({
				binding: observedBinding(
					transport,
					() => `socket=${existsSync(daemon?.socketPath ?? "")}`,
					async () => {
						throw new Error("adapter stop boom");
					},
				),
				driver: (sessionDir) => {
					const driver = new FakeOmpDriver({ sessionDir, store: sessions });
					const stop = driver.stop.bind(driver);
					driver.stop = async () => {
						driverStopped = true;
						await stop();
					};
					return driver;
				},
			});
			await daemon.start();
			await daemon.inject({ origin: DEAD, asOwner: true, text: "open driver" });
			await until(() => daemon?.drainCounts().turns === 0, "turn finished");
			const stoppedDaemon = daemon;
			daemon = undefined;
			await expect(stoppedDaemon.stop()).rejects.toThrow("adapter stop boom");
			expect(driverStopped).toBe(true);
			expect(events).not.toContain("log daemon_stop");
			expect(() => stoppedDaemon.store.listInbound({})).toThrow();
		});
	});
});

describe("daemon-boot-phase", () => {
	let home: TestHome;
	let daemons: Daemon[];

	beforeEach(() => {
		home = makeHome("jabbu-boot-phase-");
		daemons = [];
	});

	afterEach(async () => {
		for (const daemon of daemons) await daemon.stop();
		home.remove();
	});

	function statusFromResponse(response: unknown): StatusReport {
		expect(response).toMatchObject({ ok: true });
		if (typeof response !== "object" || response === null || !("status" in response)) {
			throw new Error("missing status in IPC response");
		}
		return response.status as StatusReport;
	}

	describe("daemon boot phase", () => {
		test("exposes phase=boot_backup and status text during #bootBackup, then transitions to phase=ready", async () => {
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<BackupResult>();
			let capturedOptions: Parameters<typeof runBackup>[0] | undefined;

			const daemon = testDaemon({
				config: home.config,
				channels: [discordBinding(new WaitingDiscordTransport())],
				log: createLogger({ sink: () => undefined, clock: { now: () => Date.now() }, redact }),
				bootId: "boot-phase-test",
				driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: new FakeSessionStore() }),
				bootBackup: async (options) => {
					capturedOptions = options;
					started.resolve();
					return release.promise;
				},
			});
			daemons.push(daemon);

			const startPromise = daemon.start();
			await started.promise;

			const during = statusFromResponse(await callDaemon(daemon.socketPath, { op: "status" }));
			expect(during.phase).toBe("boot_backup");
			expect(renderStatusText(during)).toContain("초기 백업 중");

			if (capturedOptions === undefined) throw new Error("bootBackup options were not captured");
			release.resolve(runBackup(capturedOptions));
			await startPromise;

			const after = statusFromResponse(await callDaemon(daemon.socketPath, { op: "status" }));
			expect(after.phase).toBe("ready");
			expect(renderStatusText(after)).not.toContain("초기 백업 중");
		});
	});
});

describe("daemon-process", () => {
	/** Open gates of the home only: `host_pressure`·`disk_low` read the test machine's real load and disk. */
	const homeGates = <T extends { name: string }>(gates: T[]): T[] =>
		gates.filter((gate) => gate.name !== "host_pressure" && gate.name !== "disk_low");

	let home: TestHome;

	beforeEach(() => {
		home = makeHome("jabbu-proc-");
	});

	afterEach(() => {
		killSpawned();
		home.remove();
	});

	test("real daemon process: status --json schema, second instance refused, SIGTERM stops gracefully (exit 0, lock and socket gone)", async () => {
		const transportFile = join(home.dir, "transport.jsonl");
		const daemon = spawnDaemon(home.dir, transportFile);
		await daemon.waitLog(/event=daemon_ready/);

		const status = await runMain(home.dir, ["status", "--json"]);
		expect(status.code).toBe(0);
		const parsed = JSON.parse(status.stdout);
		parsed.openGates = homeGates(parsed.openGates);
		expect(parsed).toEqual({
			ompVersion: "omp/0.0.0-stub",
			version: packageVersion(),
			head: expect.stringMatching(/^[0-9a-f]{40}$|^unknown$/), // r34 F4: the daemon reports the HEAD it loaded
			slo: expect.objectContaining({ availabilityPct: 100, unplannedGaps: 0, restarts: 0 }),
			timezone: "Asia/Seoul",
			configDigest: expect.stringMatching(/^[0-9a-f]{64}$/), // 실데몬이 부팅 본문으로 남긴 digest
			daemonRunning: true,
			phase: "ready",
			origins: [],
			ledger: { pending: 0, inflight: 0, confirmed: 0, ambiguous: 0, expired: 0 },
			inbound: { pending: 0, dispatched: 0, answered: 0, failed_notified: 0, discarded: 0, uncertain: 0 },
			monitors: { count: 0, next: null },
			inboundFailures24h: {}, // no turn failed in this home
			ownerAttention: { approvals: 0, notDoneLanes: 0, mergeLanes: 0 },
			openGates: [], // makeHome writes no backup stamp; the boot backup writes the first one
			hostSessions: { count: expect.any(Number), ceiling: 8 },
			log: {
				path: join(home.dir, "logs", "jabbu.log"),
				sizeBytes: expect.any(Number),
				writable: true,
				rotated: 0,
			},
		});

		const second = spawnDaemon(home.dir, transportFile);
		expect(await second.exited).toBe(1);
		await second.waitLog(/already_running/);
		expect(daemon.logs()).not.toContain("daemon_stop");

		const badInject = await runMain(home.dir, ["inject", "--origin", "jabbu/work/x", "--as-owner", "--text", "hi"]);
		expect(badInject.code).toBe(1);
		expect(badInject.stderr).toContain("inject failed");
		const noOwner = await runMain(home.dir, ["inject", "--origin", "discord/dm/200000000000000001", "--text", "hi"]);
		expect(noOwner.code).toBe(2);

		daemon.signal("SIGTERM");
		expect(await daemon.exited).toBe(0);
		await daemon.waitLog(/event=daemon_stop/);
		expect(existsSync(join(home.dir, "jabbu.lock"))).toBe(false);
		expect(existsSync(join(home.dir, "jabbu.sock"))).toBe(false);

		const after = await runMain(home.dir, ["status", "--json"]);
		expect(after.code).toBe(0);
		expect(JSON.parse(after.stdout)).toMatchObject({ daemonRunning: false });
		// Six bun children start one after another: on a saturated host that alone outlasts bun's 5 s default.
	}, 30_000);
});

describe("daemon-shutdown", () => {
	const clock = { now: () => Date.now() };

	/** A handler over a fake log and a fake process exit, so the signal paths are proven without a child process. */
	function harness(
		stop: () => Promise<void>,
		env: Record<string, string | undefined> = {},
		pending?: () => readonly PendingTeardown[],
	): {
		handle: (signal: string) => void;
		stopping: () => boolean;
		signal: () => string | undefined;
		lines: string[];
		exits: number[];
		/** Resolves with the first exit code (never when the handler never force-exits). */
		onExit: Promise<number>;
		exited: Promise<number>;
	} {
		const lines: string[] = [];
		const log = createLogger({ sink: (line) => lines.push(line), clock, redact });
		const exits: number[] = [];
		const exitDeferred = Promise.withResolvers<number>();
		const exited = Promise.withResolvers<number>();
		const shutdown = createShutdown({
			stop,
			log,
			env,
			exited,
			...(pending === undefined ? {} : { pending }),
			exit: (code) => {
				exits.push(code);
				exitDeferred.resolve(code);
			},
		});
		return {
			handle: shutdown.handle,
			stopping: () => shutdown.stopping,
			signal: () => shutdown.signal,
			lines,
			exits,
			onExit: exitDeferred.promise,
			exited: exited.promise,
		};
	}

	/** A stop that never settles: a pump hung on a dead network. */
	const neverStop = (): Promise<void> => new Promise<void>(() => {});

	test("a second signal while the stop runs force-exits 1 at once (stop_forced, no exit 0)", async () => {
		const h = harness(neverStop);
		expect(h.stopping()).toBe(false);
		expect(h.signal()).toBe(undefined);

		h.handle("SIGTERM");
		expect(h.stopping()).toBe(true);
		expect(h.signal()).toBe("SIGTERM");
		expect(h.lines.some((line) => line.includes("event=signal signal=SIGTERM"))).toBe(true);

		h.handle("SIGTERM");
		expect(h.exits).toEqual([1]);
		expect(await h.onExit).toBe(1);
		expect(h.lines.some((line) => line.includes("event=stop_forced signal=SIGTERM"))).toBe(true);
		expect(h.lines.filter((line) => line.includes("event=signal"))).toHaveLength(2);
		let exitedCode: number | undefined;
		void h.exited.then((code) => {
			exitedCode = code;
		});
		await Bun.sleep(0);
		expect(exitedCode).toBe(undefined);
	});

	test("a stop that outlives the bound force-exits 1 with stop_timeout", async () => {
		const h = harness(neverStop, { JABBU_TEST_HOOKS: "1", JABBU_TEST_SHUTDOWN_TIMEOUT_MS: "50" });
		h.handle("SIGTERM");
		// The exit event resolves the race; the sleep is only the failure bound, never the wait itself.
		const boundMs = 5_000;
		const code = await Promise.race([h.onExit, Bun.sleep(boundMs).then(() => -1)]);
		expect(code).toBe(1);
		expect(h.lines.some((line) => line.includes("event=stop_timeout boundMs=50"))).toBe(true);
		let exitedCode: number | undefined;
		void h.exited.then((c) => {
			exitedCode = c;
		});
		await Bun.sleep(0);
		expect(exitedCode).toBe(undefined);
	});

	test("a clean stop resolves exited 0 and never logs stop_timeout", async () => {
		const h = harness(async () => {}, { JABBU_TEST_HOOKS: "1", JABBU_TEST_SHUTDOWN_TIMEOUT_MS: "50" });
		h.handle("SIGTERM");
		expect(await h.exited).toBe(0);
		expect(h.exits).toEqual([]);
		// sleep-ok: the bound was cleared on settle; only waiting past it proves no late stop_timeout fires.
		await Bun.sleep(120);
		expect(h.lines.some((line) => line.includes("event=stop_timeout"))).toBe(false);
	});

	test("a stop that rejects resolves exited 1 with stop_failed", async () => {
		const h = harness(async () => {
			throw new Error("close failed");
		});
		h.handle("SIGINT");
		expect(await h.exited).toBe(1);
		expect(h.lines.some((line) => line.includes("event=stop_failed"))).toBe(true);
		expect(h.exits).toEqual([]);
	});

	test("a second signal after the stop settled is ignored, never force-exits 1", async () => {
		const h = harness(async () => {});
		h.handle("SIGTERM");
		expect(await h.exited).toBe(0);
		h.handle("SIGTERM");
		expect(h.exits).toEqual([]);
		expect(h.lines.some((line) => line.includes("event=signal_after_stop signal=SIGTERM"))).toBe(true);
		// sleep-ok: the handler force-exits synchronously; waiting past a tick proves no late exit comes.
		await Bun.sleep(50);
		expect(h.exits).toEqual([]);
	});

	test("a second signal after a failed stop settled is ignored too, the exited 1 stands", async () => {
		const h = harness(async () => {
			throw new Error("close failed");
		});
		h.handle("SIGTERM");
		expect(await h.exited).toBe(1);
		h.handle("SIGTERM");
		expect(h.exits).toEqual([]);
		expect(h.lines.some((line) => line.includes("event=signal_after_stop signal=SIGTERM"))).toBe(true);
	});

	describe("stopBounded (runDaemon start-failure cleanup)", () => {
		/** A fake log over a lines array, like the harness's. */
		function fakeLog(lines: string[]) {
			return createLogger({ sink: (line) => lines.push(line), clock, redact });
		}

		test("a stop that never settles warns stop_timeout and returns within the bound", async () => {
			const lines: string[] = [];
			const startedAt = Date.now();
			await stopBounded(neverStop, 50, fakeLog(lines));
			const elapsed = Date.now() - startedAt;
			expect(elapsed).toBeGreaterThanOrEqual(40);
			expect(elapsed).toBeLessThan(2_000);
			expect(lines.some((line) => line.includes("event=stop_timeout boundMs=50"))).toBe(true);
		});

		test("a settling stop is awaited and logs nothing", async () => {
			const lines: string[] = [];
			let stopped = false;
			await stopBounded(
				async () => {
					stopped = true;
				},
				50,
				fakeLog(lines),
			);
			expect(stopped).toBe(true);
			expect(lines).toHaveLength(0);
		});

		test("a rejecting stop is treated as settled, not as a hang", async () => {
			const lines: string[] = [];
			await stopBounded(
				async () => {
					throw new Error("close failed");
				},
				50,
				fakeLog(lines),
			);
			expect(lines).toHaveLength(0);
		});

		test("stop_timeout includes pending steps when provided", async () => {
			const lines: string[] = [];
			await stopBounded(neverStop, 50, fakeLog(lines), () => [{ label: "adapter.discord.stop", ms: 42 }]);
			const line = lines.find((entry) => entry.includes("event=stop_timeout boundMs=50"));
			expect(line).toBeDefined();
			expect(line).toContain("adapter.discord.stop");
			expect(line).toContain("42");
		});
	});

	describe("TeardownTracker", () => {
		test("reports pending steps oldest first with clamped monotonic elapsed ms and idempotent disposers", () => {
			let now = 100;
			const tracker = new TeardownTracker(() => now);
			const doneFirst = tracker.track("ipc.stop");
			now = 125.4;
			const doneSecond = tracker.track("adapter.discord.stop");
			now = 210.7;
			expect(tracker.pending()).toEqual([
				{ label: "ipc.stop", ms: 111 },
				{ label: "adapter.discord.stop", ms: 85 },
			]);
			// Clamps to 0 if the supplied clock ever moves backward.
			now = 50;
			expect(tracker.pending()).toEqual([
				{ label: "ipc.stop", ms: 0 },
				{ label: "adapter.discord.stop", ms: 0 },
			]);
			now = 300;
			doneFirst();
			doneFirst();
			expect(tracker.pending()).toEqual([{ label: "adapter.discord.stop", ms: 175 }]);
			doneSecond();
			expect(tracker.pending()).toEqual([]);
		});

		test("stop_forced and stop_timeout log pending when non-empty and omit it when empty", async () => {
			const forced = harness(neverStop, {}, () => [{ label: "drainRunningTurns", ms: 1200 }]);
			forced.handle("SIGTERM");
			forced.handle("SIGTERM");
			expect(await forced.onExit).toBe(1);
			const forcedLine = forced.lines.find((line) => line.includes("event=stop_forced signal=SIGTERM"));
			expect(forcedLine).toBeDefined();
			expect(forcedLine).toContain("drainRunningTurns");
			expect(forcedLine).toContain("1200");

			const empty = harness(neverStop, {}, () => []);
			empty.handle("SIGTERM");
			empty.handle("SIGTERM");
			expect(await empty.onExit).toBe(1);
			const emptyLine = empty.lines.find((line) => line.includes("event=stop_forced signal=SIGTERM"));
			expect(emptyLine).toBeDefined();
			expect(emptyLine).not.toContain("pending=");

			const timedOut = harness(neverStop, { JABBU_TEST_HOOKS: "1", JABBU_TEST_SHUTDOWN_TIMEOUT_MS: "50" }, () => [
				{ label: "store.close", ms: 55 },
			]);
			timedOut.handle("SIGTERM");
			expect(await within(timedOut.onExit, 5_000, "stop_timeout exit")).toBe(1);
			const timeoutLine = timedOut.lines.find((line) => line.includes("event=stop_timeout boundMs=50"));
			expect(timeoutLine).toBeDefined();
			expect(timeoutLine).toContain("store.close");
			expect(timeoutLine).toContain("55");

			const throwing = harness(neverStop, {}, () => {
				throw new Error("tracker boom");
			});
			throwing.handle("SIGTERM");
			throwing.handle("SIGTERM");
			expect(await throwing.onExit).toBe(1);
			expect(throwing.lines.some((line) => line.includes("event=stop_forced signal=SIGTERM"))).toBe(true);
		});

		test("Daemon.pendingShutdown tracks a hung adapter stop and clears once it settles", async () => {
			const h = makeHome("jabbu-teardown-");
			let mono = 1_000;
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const transport = new WaitingDiscordTransport();
			const baseBinding = discordBinding(transport);
			const binding: ChannelBinding = {
				port: baseBinding.port,
				createAdapter(deps) {
					const adapter = baseBinding.createAdapter(deps);
					const origStop = adapter.stop.bind(adapter);
					adapter.stop = async () => {
						entered.resolve();
						await release.promise;
						await origStop();
					};
					return adapter;
				},
			};
			const daemon = testDaemon({
				config: h.config,
				channels: [binding],
				log: createLogger({ sink: () => undefined, clock, redact }),
				clock,
				monoNow: () => mono,
				ompVersion: "omp-test 0",
				bootId: "teardown-boot",
				driverFactory: (_o, sessionDir) => new FakeOmpDriver({ sessionDir, store: new FakeSessionStore() }),
			});
			try {
				await daemon.start();
				expect(daemon.pendingShutdown()).toEqual([]);
				const stopping = daemon.stop();
				await entered.promise;
				mono = 1_450;
				expect(daemon.pendingShutdown()).toEqual([{ label: "adapter.discord.stop", ms: 450 }]);
				release.resolve();
				await stopping;
				expect(daemon.pendingShutdown()).toEqual([]);
			} finally {
				release.resolve();
				rmSync(h.dir, { recursive: true, force: true });
			}
		});
	});
});

// Muse-style double-fault drills around lane settle and boot recovery: when BOTH the settle write and its
// compensating discard throw (a locked DB), the row must survive dispatched for the next boot, and when the
// recovery settle write itself throws, no notice may go out before the write succeeds. Complements the
// single-fault "lane settle failure" describe in daemon.test.ts.
describe("daemon-double-fault", () => {
	const BOOT_ID = "kernel-boot-id";
	const clock = { now: () => Date.now() };
	const MSG = (n: number): string => `70000000000000000${n}`;

	let home: TestHome;
	let sessions: FakeSessionStore;
	let daemons: Daemon[];

	beforeEach(() => {
		home = makeHome("jabbu-double-fault-");
		sessions = new FakeSessionStore();
		daemons = [];
	});

	afterEach(async () => {
		for (const daemon of daemons) await daemon.stop();
		home.remove();
	});

	function logTap(): { lines: string[]; sink: (line: string) => void; until(needle: string): Promise<void> } {
		const lines: string[] = [];
		const waiters = new Set<() => void>();
		return {
			lines,
			sink: (line) => {
				lines.push(line);
				for (const wake of [...waiters]) wake();
			},
			until(needle) {
				const { promise, resolve, reject } = Promise.withResolvers<void>();
				const check = (): void => {
					if (!lines.some((line) => line.includes(needle))) return;
					clearTimeout(timer);
					waiters.delete(check);
					resolve();
				};
				const timer = setTimeout(() => {
					waiters.delete(check);
					reject(new Error(`log line never appeared: ${needle}`));
				}, 5_000); // sleep-ok: reject deadline for the log-line waiter, not a wait
				waiters.add(check);
				check();
				return promise;
			},
		};
	}

	function newDaemon(transport: WaitingDiscordTransport, tap: ReturnType<typeof logTap>): Daemon {
		const daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			log: createLogger({ sink: tap.sink, clock, redact }),
			bootId: BOOT_ID,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		daemons.push(daemon);
		return daemon;
	}

	/** Boot 1: a lane trigger whose recordAnswer AND discard both throw leaves the row dispatched. */
	async function stickLaneRow(transport: WaitingDiscordTransport, tap: ReturnType<typeof logTap>): Promise<Daemon> {
		const daemon = newDaemon(transport, tap);
		await daemon.start();
		const store = daemon.store;
		const recordAnswer = store.recordAnswer.bind(store);
		store.recordAnswer = (input) => {
			if (input.opRef.startsWith("lane:")) throw new Error("database is locked");
			return recordAnswer(input);
		};
		const discard = store.discard.bind(store);
		store.discard = (id) => {
			if (id === `${OWNER_DM}:${MSG(6)}`) throw new Error("database is locked");
			return discard(id);
		};
		await transport.emitMessage(ownerMessage(MSG(6), "작업: 고착 확인 @/nonexistent/repo"));
		await tap.until("event=lane_settle_failed");
		await tap.until("event=lane_settle_discard_failed");
		return daemon;
	}

	describe("on-call double-fault drill: lane settle fails AND its discard fails", () => {
		test("the row stays dispatched, the process lives, and the next boot settles it with one unknown notice (r66 F5: the stuck first-turn lane row has no cursor and no filed answer)", async () => {
			const rejections: unknown[] = [];
			const onRejection = (reason: unknown): void => {
				rejections.push(reason);
			};
			process.on("unhandledRejection", onRejection);
			try {
				const transport = new WaitingDiscordTransport();
				const tap = logTap();
				const daemon = await stickLaneRow(transport, tap);
				expect(daemon.store.getInbound(`${OWNER_DM}:${MSG(6)}`)?.state).toBe("dispatched");
				expect(rejections).toEqual([]);
				await daemon.stop();

				const transport2 = new WaitingDiscordTransport();
				const tap2 = logTap();
				const daemon2 = newDaemon(transport2, tap2);
				await daemon2.start();
				await transport2.waitForPosts((text) => text.includes(UNKNOWN_NOTICE));
				expect(tap2.lines.some((line) => line.includes("event=recovery_unknown") && line.includes("lane:"))).toBe(true);
				expect(daemon2.store.getInbound(`${OWNER_DM}:${MSG(6)}`)?.state).toBe("failed_notified");
				expect(transport2.posts((text) => text.includes(UNKNOWN_NOTICE))).toHaveLength(1);
				await daemon2.stop();

				const transport3 = new WaitingDiscordTransport();
				const tap3 = logTap();
				const daemon3 = newDaemon(transport3, tap3);
				await daemon3.start();
				// sleep-ok: give a wrongful repeat notice a beat to appear before asserting silence
				await new Promise((resolve) => setTimeout(resolve, 300));
				expect(transport3.posts((text) => text.includes(UNKNOWN_NOTICE))).toHaveLength(0);
				expect(rejections).toEqual([]);
			} finally {
				process.off("unhandledRejection", onRejection);
			}
		});
	});

	describe("on-call drill: the recovery settle write itself throws", () => {
		test("a recordTurnFailure that throws during boot recovery sends no notice; the NEXT boot settles it once", async () => {
			const transport = new WaitingDiscordTransport();
			const tap = logTap();
			const daemon = await stickLaneRow(transport, tap);
			await daemon.stop();

			// Boot 2 with the settle write itself failing: no notice may go out, the row stays dispatched.
			const proto = Object.getPrototypeOf(daemon.store) as { recordTurnFailure: (...args: unknown[]) => unknown };
			const real = proto.recordTurnFailure;
			let armed = true;
			proto.recordTurnFailure = function (...args: unknown[]) {
				if (armed) {
					armed = false;
					throw new Error("database is locked");
				}
				return real.apply(this, args);
			};
			const transport2 = new WaitingDiscordTransport();
			const tap2 = logTap();
			try {
				const daemon2 = newDaemon(transport2, tap2);
				await daemon2.start();
				await tap2.until("event=recovery_origin_failed");
				expect(
					tap2.lines.some(
						(line) => line.includes("event=recovery_origin_failed") && line.includes("database is locked"),
					),
				).toBe(true);
				expect(transport2.posts((text) => text.includes(UNKNOWN_NOTICE))).toHaveLength(0);
				expect(daemon2.store.getInbound(`${OWNER_DM}:${MSG(6)}`)?.state).toBe("dispatched");
				await daemon2.stop();
			} finally {
				proto.recordTurnFailure = real;
			}

			// Boot 3 with the write healthy again: exactly one notice, row terminally settled.
			const transport3 = new WaitingDiscordTransport();
			const tap3 = logTap();
			const daemon3 = newDaemon(transport3, tap3);
			await daemon3.start();
			await transport3.waitForPosts((text) => text.includes(UNKNOWN_NOTICE));
			expect(daemon3.store.getInbound(`${OWNER_DM}:${MSG(6)}`)?.state).toBe("failed_notified");
			expect(transport3.posts((text) => text.includes(UNKNOWN_NOTICE))).toHaveLength(1);
		});
	});
});

// The sweep step that keeps the improvement-candidate ledger small: it folds the file and refreshes the skill map, no cards.
describe("daemon-review-sweep", () => {
	const NOW = Date.parse("2026-11-12T00:00:00Z");
	let dir: string;
	let ledger: string;
	let now: number;
	let lines: string[];
	let frozen: boolean;
	let draining: boolean;
	let cards: number;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-review-sweep-"));
		mkdirSync(join(dir, "workspace"));
		ledger = join(dir, "workspace", "candidates.jsonl");
		now = NOW;
		lines = [];
		frozen = false;
		draining = false;
		cards = 0;
	});

	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function makeReview(): DaemonReviewSweep {
		const ctx = {
			options: { config: { homeDir: dir, workspaceDir: join(dir, "workspace"), timezone: "UTC", channels: {} } },
			clock: { now: () => now },
			log: createLogger({ sink: (line) => lines.push(line), clock: { now: () => now }, redact }),
			adapters: new Map([["discord", {}]]),
			frozen: () => (frozen ? { since: "now", reason: "점검", by: "cli" } : undefined),
			store: {
				ownerHome: () => ({ platform: "discord", conversationId: OWNER_DM }),
				ownerDmOrigin: () => `discord/dm/${OWNER_DM}`,
			},
			get router() {
				return { draining };
			},
			broker: {
				request: () => {
					cards += 1;
					return Promise.resolve("timeout");
				},
			},
		} as unknown as DaemonContext;
		return new DaemonReviewSweep(ctx);
	}

	const seen = (key: string, day: string): string =>
		JSON.stringify({
			v: 1,
			ts: `${day}T14:30:00Z`,
			key,
			event: "seen",
			day,
			kind: "fix",
			evidence: `reflections/${day}.md#문제1`,
			summary: `${key} 반복`,
		});
	/** Three old days (only the first and the latest line of a key matter to a fold) and three days inside the window. */
	const OLD = ["2026-09-01", "2026-09-02", "2026-09-03"].map((day) => seen("fix-old", day));
	const RECENT = ["2026-11-09", "2026-11-10", "2026-11-11"].map((day) => seen("fix-a", day));
	const FOLDED = `${[OLD[0], OLD[2], ...RECENT].join("\n")}\n`;
	const writeLedger = (): void => writeFileSync(ledger, `${[...OLD, ...RECENT].join("\n")}\n`);
	const has = (event: string): boolean => lines.some((line) => line.includes(`event=${event}`));

	test("a sweep folds candidates.jsonl and refreshes the skill map, and raises no card for a repeated problem", async () => {
		writeLedger();
		makeReview().maybeSweep();
		await Bun.sleep(0);
		expect(readFileSync(ledger, "utf8")).toBe(FOLDED);
		expect(has("candidate_ledger_compacted")).toBe(true);
		expect(existsSync(join(dir, "workspace", "skill-map.md")) || has("skill_map_refresh_failed")).toBe(true);
		expect(cards).toBe(0);
		expect(has("candidate_proposed")).toBe(false);
		expect(existsSync(join(dir, "workspace", "experiments.md"))).toBe(false);
	});

	test("the ledger is folded at most once per gate-sweep interval, and a missing ledger is not an error", () => {
		const review = makeReview();
		review.maybeSweep();
		expect(has("candidate_pass_failed")).toBe(false);
		writeLedger();
		const raw = readFileSync(ledger, "utf8");
		now += DEFAULT_GATE_SWEEP_MS - 1;
		review.maybeSweep();
		expect(readFileSync(ledger, "utf8")).toBe(raw);
		now += 1;
		review.maybeSweep();
		expect(readFileSync(ledger, "utf8")).toBe(FOLDED);
	});

	test("a frozen, draining or stopped daemon leaves the ledger alone", () => {
		writeLedger();
		const raw = readFileSync(ledger, "utf8");
		const review = makeReview();
		frozen = true;
		review.maybeSweep();
		frozen = false;
		draining = true;
		review.maybeSweep();
		draining = false;
		expect(readFileSync(ledger, "utf8")).toBe(raw);
		const stopped = makeReview();
		stopped.stop();
		stopped.maybeSweep();
		expect(readFileSync(ledger, "utf8")).toBe(raw);
		review.maybeSweep();
		expect(readFileSync(ledger, "utf8")).toBe(FOLDED);
	});

	test("an unreadable ledger is a warning, not a failed sweep", () => {
		mkdirSync(ledger);
		makeReview().maybeSweep();
		expect(has("candidate_pass_failed")).toBe(true);
	});
});

// qa50b lane I: daemon items driven through the real daemon with fake transports.
describe("daemon-qa50b", () => {
	let home: TestHome;
	let repos: string[];
	let daemon: Daemon | undefined;
	let transport: WaitingDiscordTransport;
	let logLines: string[];
	const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
	/** Lanes open from a server channel (a DM has no threads). */
	const CH_ORIGIN = `discord/ch/${CHANNEL}`;

	beforeEach(() => {
		home = makeHome("jabbu-qa50b-i-");
		repos = [];
		transport = new WaitingDiscordTransport();
		logLines = [];
		logWaiters.clear();
		daemon = undefined;
	});

	afterEach(async () => {
		await daemon?.stop();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	async function startDaemon(): Promise<Daemon> {
		const sessions = new FakeSessionStore();
		const clock = { now: () => Date.now() };
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		const started: Daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			log: createLogger({ sink: writeLogLine, clock, redact }),
			// The real omp runtime starts the child in `cwdFor`'s directory (`omp-runtime.ts`); the fake asks for it too, so a
			// lane worktree deleted by hand fails this dispatch exactly as it does in production.
			driverFactory: (originKey, sessionDir) => {
				started.cwdFor(originKey);
				return new FakeOmpDriver({ sessionDir, store: sessions });
			},
		});
		daemon = started;
		await started.start();
		return started;
	}

	/** Every line the test loggers wrote, and the waiters a matching line resolves (see `waitForLogLine`). */
	const logWaiters = new Set<(line: string) => void>();

	/** The sink of every test logger: keeps the lines and wakes whoever subscribed to this line. */
	function writeLogLine(line: string): void {
		logLines.push(line);
		for (const waiter of [...logWaiters]) waiter(line);
	}

	/** Resolves once the log gets a line matching `match`; subscribe before triggering the work that writes it. */
	function waitForLogLine(match: (line: string) => boolean): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const waiter = (line: string) => {
			if (!match(line)) return;
			logWaiters.delete(waiter);
			resolve();
		};
		logWaiters.add(waiter);
		return promise;
	}

	describe("qa-r #16: the restart notice waits for the IPC server", () => {
		const backPosts = () => transport.posts((text) => text === RESTART_NOTICE_TEXT.back);

		test("a start that fails before the IPC server is up sends no 'back' notice and keeps the marker", async () => {
			writeRestartMarker(home.dir, { at: Date.now(), threads: [`${OWNER_DM}:700000000000000005`] });
			mkdirSync(join(home.dir, "jabbu.sock")); // the socket path is a directory: the IPC server cannot start
			await expect(startDaemon()).rejects.toThrow();
			expect(backPosts()).toHaveLength(0);
			expect(existsSync(join(home.dir, RESTART_NOTICE_FILE))).toBe(true);
		});

		test("a normal start sends one notice, consumes the marker, and says it before a recovered turn's answer", async () => {
			const seed = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() });
			seed.ensureOrigin(DM_ORIGIN, "sess/e1");
			seed.recordInbound({
				originKey: DM_ORIGIN,
				platformMessageId: `${OWNER_DM}:700000000000000005`,
				textRef: "left-pending",
				threadRef: `${OWNER_DM}:700000000000000005`,
			});
			seed.close();
			writeRestartMarker(home.dir, { at: Date.now(), threads: [`${OWNER_DM}:700000000000000005`] });
			await startDaemon();
			await transport.waitForPosts((text) => echoes("left-pending")(text));
			await transport.waitForPosts((text) => text === RESTART_NOTICE_TEXT.back);
			expect(backPosts()).toHaveLength(1);
			expect(existsSync(join(home.dir, RESTART_NOTICE_FILE))).toBe(false);
			const texts = transport.posts().map((call) => call.content ?? "");
			expect(texts.indexOf(RESTART_NOTICE_TEXT.back)).toBeLessThan(
				texts.findIndex((text) => echoes("left-pending")(text)),
			);
		});
	});

	describe("I-8: a lane trigger during a restart drain", () => {
		test("starts no lane (no worktree, no lane row) and says to ask again after the restart", async () => {
			const repo = makeRepo(repos);
			const d = await startDaemon();
			d.setDraining(true);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: `작업: ask @${repo}` });
			await transport.waitForPosts((text) => text === DRAIN_CONTROL_REFUSED_TEXT);
			expect(d.store.getLane("ask")).toBeUndefined();
			expect(d.store.listInbound({ state: "pending" })).toHaveLength(0);
			expect(transport.posts((text) => text.includes("시작했습니다"))).toHaveLength(0);
		});
	});

	const logged = (event: string): number => logLines.filter((line) => line.includes(`event=${event}`)).length;
	const notices = (text: string) => transport.posts((posted) => posted === text);

	/** Starts lane `ask` from the channel and returns its thread id. */
	async function startLane(d: Daemon): Promise<string> {
		const repo = makeRepo(repos);
		await d.inject({ origin: CH_ORIGIN, asOwner: true, text: `작업: ask @${repo}` });
		await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
		const lane = d.store.getLane("ask");
		expect(lane?.status).toBe("working");
		return (lane?.threadRef ?? "").split(":")[1] ?? "";
	}

	const stateOf = (d: Daemon, text: string): string | undefined =>
		d.store
			.listInbound({})
			.reverse()
			.find((row) => row.textRef === text)?.state;

	describe("lane and [TASK] controls during a drain (#28)", () => {
		test("a working lane's 멈춰 and !prwatch are discarded at once, say so once, and never reach omp after the release", async () => {
			const d = await startDaemon();
			const thread = await startLane(d);
			d.setDraining(true);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "멈춰", thread });
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "!prwatch off ask", thread });
			await until(() => logged("drain_control_refused") === 2, "both controls refused");
			expect(d.store.getLane("ask")?.status).toBe("working");
			expect([stateOf(d, "멈춰"), stateOf(d, "!prwatch off ask")]).toEqual(["discarded", "discarded"]);
			expect(d.store.listInbound({ state: "pending" })).toHaveLength(0);
			await transport.waitForPosts((text) => text === DRAIN_CONTROL_REFUSED_TEXT);
			// Release: an ordinary message after them is the barrier proving nothing earlier was delivered.
			d.setDraining(false);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "마커 메시지", thread });
			await transport.waitForPosts((text) => text.includes("ECHO 마커 메시지"));
			expect(
				transport.posts((text) => text.includes("ECHO 멈춰") || text.includes("ECHO !prwatch off ask")),
			).toHaveLength(0);
			expect(notices(DRAIN_CONTROL_REFUSED_TEXT)).toHaveLength(1);
			expect(d.store.getLane("ask")?.status).toBe("working");
		});

		test("a paused lane's 계속 is discarded and the lane stays paused", async () => {
			const d = await startDaemon();
			const thread = await startLane(d);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "멈춰", thread });
			await until(() => d.store.getLane("ask")?.status === "paused", "the lane pauses");
			d.setDraining(true);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "계속", thread });
			await until(() => logged("drain_control_refused") === 1, "계속 refused");
			expect(d.store.getLane("ask")?.status).toBe("paused");
			expect(stateOf(d, "계속")).toBe("discarded");
			expect(d.store.listInbound({ state: "pending" })).toHaveLength(0);
		});

		test("control: outside a drain 계속 resumes the paused lane", async () => {
			const d = await startDaemon();
			const thread = await startLane(d);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "멈춰", thread });
			await until(() => d.store.getLane("ask")?.status === "paused", "the lane pauses");
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "계속", thread });
			await until(() => d.store.getLane("ask")?.status === "working", "the lane resumes");
			expect(logged("drain_control_refused")).toBe(0);
		});

		test("a closed lane's !reopen is discarded and the lane stays closed", async () => {
			const d = await startDaemon();
			const thread = await startLane(d);
			d.store.transitionLane("ask", "done-claimed", { event: "claim" });
			d.store.transitionLane("ask", "closed", { event: "closed" });
			d.setDraining(true);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "!reopen", thread });
			await until(() => logged("drain_control_refused") === 1, "!reopen refused");
			expect(d.store.getLane("ask")?.status).toBe("closed");
			expect(stateOf(d, "!reopen")).toBe("discarded");
			expect(d.store.listInbound({ state: "pending" })).toHaveLength(0);
		});
	});

	describe("ordinary conversation during a drain", () => {
		test("an ordinary message stays pending with one deferral notice and is processed after the release", async () => {
			const d = await startDaemon();
			const { threadRef } = await d.inject({ origin: DM_ORIGIN, asOwner: true, text: "첫 메시지" });
			await transport.waitForPosts(echoes("첫 메시지"));
			const thread = threadRef.split(":")[1] ?? "";
			d.setDraining(true);
			await d.inject({ origin: DM_ORIGIN, asOwner: true, text: "보류될 메시지", thread });
			await transport.waitForPosts((text) => text === DRAIN_DEFERRED_COMMAND_TEXT);
			expect(stateOf(d, "보류될 메시지")).toBe("pending");
			expect(notices(DRAIN_CONTROL_REFUSED_TEXT)).toHaveLength(0);
			d.setDraining(false);
			await transport.waitForPosts(echoes("보류될 메시지"));
			expect(stateOf(d, "보류될 메시지")).toBe("answered");
		});

		test("!new during a drain closes no follow-up wait and stays pending; outside a drain it closes them", async () => {
			const d = await startDaemon();
			const thread = "900000000000000002";
			const threadRef = `${CHANNEL}:${thread}`;
			transport.setChannel({ id: thread, type: 11, parentId: CHANNEL, guildId: GUILD });
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "첫 메시지", thread });
			await transport.waitForPosts(echoes("첫 메시지"));
			d.store.followups.arm({
				origin: `${CH_ORIGIN}/t/${thread}`,
				threadRef,
				label: "대기",
				now: Date.now(),
				ttlMs: 3_600_000,
			});
			d.setDraining(true);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "!new", thread });
			await transport.waitForPosts((text) => text === DRAIN_DEFERRED_COMMAND_TEXT);
			expect(d.store.followups.openCount(threadRef)).toBe(1);
			expect(stateOf(d, "!new")).toBe("pending");
			// Control: the same command with no drain ends the thread's waiting.
			d.store.discard(d.store.listInbound({ state: "pending" })[0]?.platformMessageId ?? "");
			d.setDraining(false);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "!new", thread });
			await until(() => d.store.followups.openCount(threadRef) === 0, "the wait closes without a drain");
		});
	});

	describe("a lane started by the 작업: message", () => {
		test("records the starting conversation as meta.parentOrigin", async () => {
			const repo = makeRepo(repos);
			const d = await startDaemon();
			const { threadRef } = await d.inject({ origin: CH_ORIGIN, asOwner: true, text: `작업: ask @${repo}` });
			await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
			// The injected marker's thread is the starting conversation.
			expect(d.store.getLane("ask")?.meta.parentOrigin).toBe(`${CH_ORIGIN}/t/${threadRef.split(":")[1]}`);
		});
	});

	describe("I-14/I-15: inject arguments", () => {
		test("a --thread that is not a message id is refused before anything is posted", async () => {
			const d = await startDaemon();
			for (const thread of ["not-a-ts", "a:b", "1800000000"]) {
				await expect(d.inject({ origin: DM_ORIGIN, asOwner: true, text: "x", thread })).rejects.toThrow(
					"inject thread is not a message id",
				);
			}
			expect(transport.posts()).toHaveLength(0);
		});
	});

	describe("I-19: a lane whose worktree was deleted by hand", () => {
		test("is refused as the child's cwd instead of falling back to the live checkout", async () => {
			const repo = makeRepo(repos);
			const d = await startDaemon();
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: `작업: ask @${repo}` });
			await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
			const lane = d.store.getLane("ask");
			expect(lane?.status).toBe("working");
			expect(d.cwdFor("jabbu/work/ask")).toBe(lane?.cwd ?? "");
			rmSync(lane?.cwd ?? "", { recursive: true, force: true });
			expect(() => d.cwdFor("jabbu/work/ask")).toThrow("lane_worktree_missing");
		});

		test("a closed lane still answers from the repository it was merged into", async () => {
			const repo = makeRepo(repos);
			const d = await startDaemon();
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: `작업: ask @${repo}` });
			await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
			const lane = d.store.getLane("ask");
			expect(lane?.status).toBe("working");
			d.store.transitionLane("ask", "done-claimed", { event: "claim" });
			d.store.transitionLane("ask", "closed", { event: "closed" });
			rmSync(lane?.cwd ?? "", { recursive: true, force: true });
			expect(d.cwdFor("jabbu/work/ask")).toBe(repo);
		});

		test("the first failed message turns the lane not-done and tells the owner once; a later one stays quiet and 폐기해 works", async () => {
			const repo = makeRepo(repos);
			const booted = await startDaemon();
			await booted.inject({ origin: CH_ORIGIN, asOwner: true, text: `작업: ask @${repo}` });
			await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
			const started = booted.store.getLane("ask");
			expect(started?.status).toBe("working");
			const thread = (started?.threadRef ?? "").split(":")[1] ?? "";
			rmSync(started?.cwd ?? "", { recursive: true, force: true });
			// Fixing the folder is not the core's call: the child is gone (a restart, an idle stop) and the next message has to start a new one.
			await booted.stop();
			const d = await startDaemon();
			const syncedAt = d.store.getLane("ask")?.meta.lastProgressAt ?? 0;
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "계획을 마저 세워 줘", thread });
			await transport.waitForPosts((text) => text.includes("작업 폴더가 없습니다"));
			const failed = d.store.getLane("ask");
			expect(failed?.status).toBe("not-done");
			expect(failed?.history.filter((entry) => entry.event === "not-done")).toHaveLength(1);
			expect(failed?.history.at(-1)?.detail).toBe("lane_worktree_missing");
			const notices = transport.posts((text) => text.includes("작업 폴더가 없습니다"));
			expect(notices).toHaveLength(1);
			expect(notices[0]?.content).not.toContain("dispatch_error");
			expect(notices[0]?.content).toContain(started?.cwd ?? "");
			// The transition is drawn into the lane thread too (syncLane), not only written to the registry.
			expect(d.store.getLane("ask")?.meta.lastProgressAt ?? 0).toBeGreaterThan(syncedAt);
			// 같은 스레드의 다음 메시지: 다시 옮기거나 알리지 않고 working으로 되살리지도 않는다.
			const suppressed = waitForLogLine((line) => line.includes("lane_worktree_missing_suppressed"));
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "그래서 어떻게 하지?", thread });
			await within(suppressed, 10_000, "the suppressed second notice");
			const quiet = d.store.getLane("ask");
			expect(quiet?.status).toBe("not-done");
			expect(quiet?.history.filter((entry) => entry.event === "not-done")).toHaveLength(1);
			expect(transport.posts((text) => text.includes("작업 폴더가 없습니다"))).toHaveLength(1);
			expect(d.store.listInbound({ originKey: "jabbu/work/ask", state: "pending" })).toHaveLength(0);
			// 폐기해: worktree가 없어도 명령은 그대로 받아 closed로 끝난다.
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "폐기해", thread });
			await transport.waitForPosts((text) => text.includes("폐기했습니다"));
			expect(d.store.getLane("ask")?.status).toBe("closed");
		}, 30_000);
	});

	describe("I-22: an unreadable restart marker", () => {
		// skipIf(isRoot): root reads a 0o000 marker, so no EACCES arises
		// biome-ignore format: keeps the reason link on the skip line
		test.skipIf(isRoot)("is removed and the drop has a reason", () => { // root ignores permission bits, so this setup cannot fail
		const path = join(home.dir, RESTART_NOTICE_FILE);
		writeFileSync(path, '{"at":1,"threads":[]}\n', { mode: 0o600 });
		chmodSync(path, 0o000);
		const reasons: string[] = [];
		expect(takeRestartMarker(home.dir, (reason) => reasons.push(reason))).toBeUndefined();
		expect(existsSync(path)).toBe(false);
		expect(reasons).toEqual(["EACCES"]);
	});

		test("the daemon logs restart_notice_dropped with the reason at start", async () => {
			const path = join(home.dir, RESTART_NOTICE_FILE);
			writeFileSync(path, "{torn", { mode: 0o600 });
			await startDaemon();
			expect(
				logLines.some((line) => line.includes("event=restart_notice_dropped") && line.includes("unparsable")),
			).toBe(true);
			expect(existsSync(path)).toBe(false);
		});
	});

	describe("I-12: the crash exit path", () => {
		test("writes the folded counts (log_summary) before it exits", () => {
			const clock = { now: () => 0 };
			const lines: string[] = [];
			const sink = (line: string) => lines.push(line);
			const log = createAggregatingLogger(createLogger({ sink, clock, redact }), { clock, schedule: () => () => {} });
			log.info("inbound_dropped", { reason: "bot_message" });
			const exits: number[] = [];
			const fatal = fatalHandler(createLogger({ sink, clock, redact }), log, (code) => {
				exits.push(code);
			});
			fatal("uncaughtException", new Error("boom"));
			expect(exits).toEqual([1]);
			expect(
				lines.some((line) => line.includes("event=log_summary") && line.includes("inbound_dropped_bot_message=1")),
			).toBe(true);
			expect(lines.findIndex((line) => line.includes("daemon_fatal"))).toBeGreaterThanOrEqual(0);
		});

		test("daemon_fatal carries the cause chain", () => {
			const clock = { now: () => 0 };
			const lines: string[] = [];
			const sink = (line: string) => lines.push(line);
			const log = createAggregatingLogger(createLogger({ sink, clock, redact }), { clock, schedule: () => () => {} });
			const fatal = fatalHandler(createLogger({ sink, clock, redact }), log, () => {});
			fatal(
				"uncaughtException",
				new Error("omp did not become ready", { cause: new Error("connect ECONNREFUSED 127.0.0.1:11434") }),
			);
			const line = lines.find((l) => l.includes("daemon_fatal")) ?? "";
			expect(line).toContain("cause=");
			expect(line).toContain("ECONNREFUSED");
		});
	});
});
