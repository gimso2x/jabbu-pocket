import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	symlinkSync,
	watch,
	writeFileSync,
	writeSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { OriginRouter, sessionDirFor } from "../src/core/origin";
import { monitorOrigin } from "../src/core/origin-prefixes";
import { createLogger } from "../src/log";
import {
	describeMonitorTrigger,
	type EventStage,
	MONITOR_INCIDENT_REPEAT_MS,
	type MonitorEventRow,
	nextFireOf,
	openMonitorLedger,
	RETRY_BACKOFF_MS,
	specOfRow,
} from "../src/monitors/ledger";
import { MONITOR_RESET_BACKOFF_CAP_MS } from "../src/monitors/retry-policy";
import { CATCHUP_MAX_SLOTS, MAX_SKIPPED_RECORDED_PER_TICK, MonitorScheduler } from "../src/monitors/scheduler";
import { MAX_SCRIPT_STDERR_TAIL_CHARS, runScript } from "../src/monitors/script";
import {
	MONITOR_BACKLOG_MAX,
	MonitorSpecError,
	mergeMonitorSpec,
	parseMonitorSpec,
	SCRIPT_TIMEOUT_MS,
} from "../src/monitors/spec";
import { OmpDriverError } from "../src/omp/driver";
import { gcSessions, LEDGER_RETENTION_DAYS } from "../src/ops/gc";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { ManualTimers } from "./helpers/approval-timers";
import { OWNER, OWNER_DM } from "./helpers/bot-home";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { type MonitorRig, makeMonitorRig } from "./helpers/monitor-rig";
import { within } from "./helpers/within";
import { writeExecScript } from "./helpers/write-exec-script";

describe("monitors", () => {
	const OWNER_DM_ORIGIN = `discord/dm/${OWNER_DM}`;
	const CHANNEL_A = "300000000000000002";
	const COPY_CHANNEL = "300000000000000003";
	const COPY_CHANNEL_2 = "300000000000000004";
	const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
	const MINUTE = 60_000;
	const HOUR = 60 * MINUTE;
	// The spec's retry delays, written out independently of the implementation's table.
	const BACKOFF_1 = 10 * MINUTE;
	const BACKOFF_2 = HOUR;
	const BACKOFF_3 = 4 * HOUR;

	interface Behavior {
		holdTurns?: boolean;
		respond?: (prompt: string) => string;
		startFails?: boolean;
	}

	let dir: string;
	let clock: FakeClock;
	let store: Store;
	let router: OriginRouter;
	let scheduler: MonitorScheduler;
	let drivers: FakeOmpDriver[];
	let behavior: Behavior;
	let logLines: string[];
	let frozenState: { since: string; reason: string; by: string } | undefined;

	const scriptsRoot = () => join(dir, "scripts");
	const openShared = () => openStore({ path: join(dir, "jabbu.db"), clock, redact });
	/** A scheduler over this test's dirs and clock: the shared store and router and a `logLines` logger unless overridden. */
	const newScheduler = (extra: Partial<ConstructorParameters<typeof MonitorScheduler>[0]> = {}) =>
		new MonitorScheduler({
			store,
			router,
			clock,
			log: createLogger({ sink: (line) => logLines.push(line), clock, redact }),
			scriptsRoot: scriptsRoot(),
			workspaceDir: join(dir, "workspace"),
			homeDir: dir,
			...extra,
		});
	/** A second process's scheduler over `on`: its router drops every record and its log every line. */
	const restartedOn = (on: Store) =>
		newScheduler({
			store: on,
			router: { mailbox: () => ({ resumePending: async () => {} }), newEpochIfIdle: async () => false },
			log: createLogger({ sink: () => {}, clock, redact }),
		});
	/** Runs one statement straight on the database file, behind the store's back. */
	const rawRun = (sql: string, ...params: string[]) => {
		const db = new Database(join(dir, "jabbu.db"), { strict: true });
		db.run(sql, params);
		db.close();
	};
	/** Closes the store, runs `sql` on its database file, and reopens the store over it. */
	const reopenAfter = (...sql: string[]) => {
		store.close();
		for (const statement of sql) rawRun(statement);
		store = openShared();
	};

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-monitors-"));
		mkdirSync(scriptsRoot());
		mkdirSync(join(dir, "workspace"));
		clock = new FakeClock(T0, 0);
		logLines = [];
		drivers = [];
		behavior = {};
		frozenState = undefined;
		const sessions = new FakeSessionStore();
		const log = createLogger({ sink: (line) => logLines.push(line), clock, redact });
		store = openShared();
		store.ensureOrigin(OWNER_DM_ORIGIN, "sess/owner-dm");
		router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			log,
			sessionsRoot: join(dir, "sessions"),
			statusProvider: () => "status: ok",
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({
					sessionDir,
					store: sessions,
					...(behavior.holdTurns ? { holdTurns: true } : {}),
					...(behavior.respond ? { respond: behavior.respond } : {}),
					...(behavior.startFails ? { startError: new OmpDriverError("omp_executable_missing", "no omp") } : {}),
				});
				drivers.push(driver);
				return driver;
			},
		});
		scheduler = newScheduler({ log, frozen: () => frozenState });
		scheduler.start();
	});

	afterEach(async () => {
		await scheduler.idle();
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const cronMonitor = (
		schedule: string,
		extra: { overlap?: "skip" | "queue"; name?: string; channel?: string; copyChannel?: string } = {},
	) =>
		store.monitors.addMonitor({
			name: extra.name ?? "watch",
			trigger: { kind: "cron", schedule, timezone: "UTC" },
			instruction: "check the thing",
			overlap: extra.overlap ?? "queue",
			enabled: true,
			...(extra.channel === undefined ? {} : { channel: extra.channel }),
			...(extra.copyChannel === undefined ? {} : { copyChannel: extra.copyChannel }),
		});

	/** A one-shot `at` monitor due one minute after T0. */
	const atMonitor = (name: string, extra: { instruction?: string; overlap?: "skip" | "queue" } = {}) =>
		store.monitors.addMonitor({
			name,
			trigger: { kind: "at", at: new Date(T0 + MINUTE).toISOString() },
			instruction: extra.instruction ?? "do it",
			overlap: extra.overlap ?? "queue",
			enabled: true,
		});

	/** A queueing script-check monitor run every minute. */
	const scriptMonitor = (
		name: string,
		command: string[],
		extra: { instruction?: string; fire?: "every"; deliver?: "verbatim"; copyChannel?: string } = {},
	) =>
		store.monitors.addMonitor({
			name,
			trigger: {
				kind: "script",
				command,
				intervalMs: MINUTE,
				...(extra.fire === undefined ? {} : { fire: extra.fire }),
			},
			instruction: extra.instruction ?? "x",
			overlap: "queue",
			enabled: true,
			...(extra.deliver === undefined ? {} : { deliver: extra.deliver }),
			...(extra.copyChannel === undefined ? {} : { copyChannel: extra.copyChannel }),
		});

	/** One pass of `on` plus every script check and prompt hand-off it started. */
	async function run(on = scheduler) {
		const summary = await on.tick();
		await on.idle();
		return summary;
	}

	/** One minute later, one pass of `on`. */
	async function nextMinute(on = scheduler) {
		clock.advance(MINUTE);
		return run(on);
	}

	/** Runs `on` once, then once past each retry backoff: a fire that keeps failing ends failed_no_retry. */
	async function runThroughRetries(on = scheduler) {
		await run(on);
		for (const backoff of [BACKOFF_1, BACKOFF_2, BACKOFF_3]) {
			clock.advance(backoff);
			await run(on);
		}
	}

	/** Resolves once `predicate` holds, re-checked on every change under `path` (the test timeout bounds the wait). */
	function watchUntil(path: string, predicate: () => boolean): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const watcher = watch(path, () => {
			if (!predicate()) return;
			watcher.close();
			resolve();
		});
		if (predicate()) {
			watcher.close();
			resolve();
		}
		return promise;
	}

	/** Makes a FIFO `name` under the test dir and returns its path. */
	const fifo = (name = "release.fifo") => {
		const path = join(dir, name);
		expect(spawnSync("mkfifo", [path]).status).toBe(0);
		return path;
	};
	/** Writes one line into the FIFO at `path`, releasing the script blocked reading it. */
	const release = (path: string) => {
		const fd = openSync(path, "w");
		writeSync(fd, "go\n");
		closeSync(fd);
	};
	/** How many lines the script appended to `file` (0 before its first run). */
	const runsIn = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0);
	const deliveriesOf = (monitorId: string) => store.listDeliveries({ originKey: monitorOrigin(monitorId) });
	const bodies = (monitorId: string) => deliveriesOf(monitorId).map((row) => row.body);
	const logged = (name: string) => logLines.filter((line) => line.includes(`event=${name} `));

	/** Resolves once `predicate` holds, re-evaluated on every ledger event change (the test timeout bounds the wait). */
	function until(predicate: () => boolean): Promise<void> {
		if (predicate()) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		const off = store.monitors.subscribe(() => {
			if (!predicate()) return;
			off();
			resolve();
		});
		return promise;
	}

	const stages = (): EventStage[] => store.monitors.listEvents().map((event) => event.stage);
	const answered = (event: MonitorEventRow) => event.stage === "authored" || event.stage === "delivered";
	const prompts = () => drivers.flatMap((driver) => driver.calls).filter((call) => call.startsWith("prompt:"));

	describe("monitors: cursor compare-and-set", () => {
		test("setCursor with a stale ifStillAt leaves the cursor alone; with the current one it advances", () => {
			const monitor = cronMonitor("* * * * *");
			const before = store.monitors.getMonitor(monitor.id)?.cursorAt as number;
			store.monitors.setCursor(monitor.id, before + 60_000, before + 1);
			expect(store.monitors.getMonitor(monitor.id)?.cursorAt).toBe(before);
			store.monitors.setCursor(monitor.id, before + 60_000, before);
			expect(store.monitors.getMonitor(monitor.id)?.cursorAt).toBe(before + 60_000);
		});
	});

	describe("monitors: claim against a disabled row", () => {
		test("a claim after the monitor was disabled answers disabled and records nothing; a manual claim still goes through", () => {
			const monitor = cronMonitor("* * * * *");
			store.monitors.setEnabled(monitor.id, false);
			expect(store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 }).status).toBe("disabled");
			expect(store.monitors.listEvents()).toHaveLength(0);
			expect(store.monitors.listSlots(monitor.id)).toHaveLength(0);
			expect(store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0, manual: true }).status).toBe("admitted");
		});
	});

	describe("monitors: tick after stop", () => {
		test("a tick after stop() still claims the due slot but dispatches nothing", async () => {
			cronMonitor("* * * * *");
			clock.advance(MINUTE);
			scheduler.stop();
			const summary = await scheduler.tick();
			// The claim is kept (the event stays admitted for the next boot, as the verbatim-command test pins);
			// what must not happen is a dispatch whose turn never runs.
			expect(summary.claimed).toBe(1);
			expect(summary.dispatched).toBe(0);
			expect(stages()).toEqual(["admitted"]);
			expect(prompts()).toHaveLength(0);
		});
	});

	describe("monitors: corrupt row", () => {
		test("a corrupt trigger_json row is logged and skipped; the healthy monitor still ticks", async () => {
			cronMonitor("* * * * *");
			const broken = cronMonitor("*/5 * * * *", { name: "broken" });
			rawRun("UPDATE monitors SET trigger_json = '{broken' WHERE id = ?", broken.id);
			clock.advance(MINUTE);
			const summary = await scheduler.tick();
			expect(summary.claimed).toBe(1);
			expect(summary.dispatched).toBe(1);
			expect(stages()).toEqual(["dispatched"]);
			const failed = logLines.filter((line) => line.includes("event=monitor_tick_failed"));
			expect(failed).toHaveLength(1);
			expect(failed[0]).toContain(`monitor=${broken.id}`);
		});
	});

	describe("monitors: exactly once", () => {
		test("a slot claimed twice, or replayed from a rewound cursor, produces one event and one prompt", async () => {
			const monitor = cronMonitor("* * * * *");
			clock.advance(MINUTE);
			const slot = T0 + MINUTE;

			const first = await run();
			expect(first.claimed).toBe(1);
			await until(() => store.monitors.listEvents().every(answered));

			expect(store.monitors.claimSlot({ monitorId: monitor.id, slotAt: slot }).status).toBe("duplicate");
			store.monitors.setCursor(monitor.id, T0);
			const replay = await run();
			expect(replay.claimed).toBe(0);

			expect(store.monitors.listEvents()).toHaveLength(1);
			expect(store.monitors.listSlots(monitor.id)).toEqual([{ slotAt: slot, state: "claimed", reason: null }]);
			expect(prompts()).toHaveLength(1);
		});
	});

	describe("monitors: dispatch failure", () => {
		test("a dispatch that throws is logged with its monitor and event, and the next monitor still dispatches", async () => {
			const first = cronMonitor("* * * * *", { name: "first" });
			const second = cronMonitor("* * * * *", { name: "second" });
			clock.advance(MINUTE);
			const mark = store.monitors.markDispatched.bind(store.monitors);
			let threw = false;
			store.monitors.markDispatched = (eventId, inboundId) => {
				if (!threw) {
					threw = true;
					throw new Error("ledger boom");
				}
				return mark(eventId, inboundId);
			};
			const summary = await run();
			expect(summary.dispatched).toBe(1);
			const failed = logged("monitor_dispatch_failed");
			expect(failed).toHaveLength(1);
			// The dispatch order is not the creation order (ids are random): whichever went first is the one that threw.
			const [broken, healthy] = failed[0]?.includes(`monitor=${first.id}`) ? [first, second] : [second, first];
			expect(failed[0]).toContain(`monitor=${broken.id}`);
			expect(failed[0]).toContain(`event=${store.monitors.listEvents({ monitorId: broken.id })[0]?.eventId}`);
			expect(logged("monitor_dispatch")).toHaveLength(1);
			expect(logged("monitor_dispatch")[0]).toContain(`monitor=${healthy.id}`);
			// The failed event was never marked, so it stays admitted for the next tick.
			expect(store.monitors.listEvents({ monitorId: broken.id })[0]?.stage).toBe("admitted");
		});
	});

	describe("monitors: route failure cause", () => {
		test("a route failure names its cause in the terminal notice, and different causes notify separately", async () => {
			// The shared scheduler would route through the real router; this one throws the monitor's current error.
			let currentError = "driver refused alpha";
			const failing = newScheduler({
				router: {
					mailbox: () => ({ resumePending: () => Promise.reject(new Error(currentError)) }),
					newEpochIfIdle: async () => false,
				},
			});
			failing.start();
			const monitor = cronMonitor("0 0 1 1 *", { name: "flaky" });
			const failTerminally = async () => {
				store.monitors.admitManual(monitor.id);
				await runThroughRetries(failing);
			};
			await failTerminally();
			// The same monitor fails again for a different reason: a distinct incident, so it must notify again.
			currentError = "driver refused beta";
			await failTerminally();
			failing.stop();
			const rows = store.listDeliveries();
			expect(rows).toHaveLength(2);
			for (const row of rows) expect(row.body).toContain("failed_no_retry");
			const bodies = rows.map((row) => row.body);
			expect(bodies.some((body) => body.includes("route_error: driver refused alpha"))).toBe(true);
			expect(bodies.some((body) => body.includes("route_error: driver refused beta"))).toBe(true);
		});

		test("a failed epoch bump logs at error level and the fire still runs with a staleness note", async () => {
			// The shared scheduler would route through the real router; this one throws on the epoch bump.
			const prompts: string[] = [];
			const stale = newScheduler({
				router: {
					mailbox: (originKey) => ({
						resumePending: async () => {
							prompts.push(...store.listInbound({ originKey, state: "pending" }).map((row) => row.textRef));
						},
					}),
					newEpochIfIdle: async () => {
						throw new Error("child will not stop");
					},
				},
			});
			stale.start();
			cronMonitor("* * * * *", { name: "stale" });
			clock.advance(MINUTE);
			await run(stale);
			stale.stop();
			expect(prompts).toHaveLength(1);
			expect(prompts[0]).toContain("[참고: 새 세션을 열지 못해 이전 세션에서 실행 중입니다");
			const failures = logLines.filter((line) => line.includes("event=monitor_epoch_failed "));
			expect(failures).toHaveLength(1);
			expect(failures[0]).toContain("level=error");
		});
	});

	describe("monitors: answer with no owner home", () => {
		test("a home lost mid-turn fails the event onto the retry path instead of wedging it authored", async () => {
			behavior.holdTurns = true;
			cronMonitor("* * * * *");
			await nextMinute();
			expect(stages()).toEqual(["dispatched"]);
			// The owner home disappears while the turn runs: drop the DM origin it fell back to.
			rawRun("DELETE FROM origins WHERE origin_key LIKE '%/dm/%'");
			expect(store.ownerHome()).toBeUndefined();
			drivers[0]?.release();
			await until(() => stages()[0] === "failed");
			const event = store.monitors.listEvents()[0];
			expect(event?.attempts).toBe(1);
			expect(event?.error).toBe("[report failed] no owner home");
			expect(event?.deliveryId).toBeNull();
			expect(store.listDeliveries()).toEqual([]);
			// The monitor is not wedged: the failed head waits (no destination, so no turn is started), and past the
			// backoff, once a home exists again, it dispatches.
			clock.advance(BACKOFF_1);
			await run();
			expect(stages()[0]).toBe("failed");
			expect(
				logLines.some((line) => line.includes("event=owner_notice_unroutable") && line.includes("action=deferred")),
			).toBe(true);
			store.ensureOrigin(OWNER_DM_ORIGIN, "sess/owner-dm");
			await run();
			expect(stages()[0]).toBe("dispatched");
			expect(store.monitors.listEvents()).toHaveLength(1);
		});
	});

	describe("monitors: cron cursor", () => {
		test("a tick with no slot due leaves the cursor and the next fire alone; a due slot moves the cursor to now", async () => {
			const monitor = cronMonitor("* * * * *");
			const cursorOf = () => store.monitors.getMonitor(monitor.id)?.cursorAt;
			expect((await nextMinute()).claimed).toBe(1);
			expect(cursorOf()).toBe(T0 + MINUTE);

			for (let i = 0; i < 3; i++) {
				clock.advance(15_000);
				expect((await run()).claimed).toBe(0);
			}
			expect(cursorOf()).toBe(T0 + MINUTE);
			const row = store.monitors.getMonitor(monitor.id);
			expect(row === undefined ? null : nextFireOf(row)).toBe(T0 + 2 * MINUTE);

			clock.advance(15_000);
			expect((await run()).claimed).toBe(1);
			expect(cursorOf()).toBe(clock.now());
			expect(store.monitors.listSlots(monitor.id)).toHaveLength(2);
		});
	});

	describe("monitors: freeze switch", () => {
		const FREEZE = { since: "2026-06-01T00:00:00.000Z", reason: "점검", by: "cli" };

		test("frozen minutes become skipped `frozen` events, nothing is prompted, and unfreezing does not replay them", async () => {
			const monitor = cronMonitor("* * * * *");
			frozenState = FREEZE;
			clock.advance(3 * MINUTE);
			const held = await run();
			expect(held).toMatchObject({ claimed: 0, skippedFrozen: 3, dispatched: 0 });
			expect(stages()).toEqual(["skipped", "skipped", "skipped"]);
			expect(store.monitors.listEvents().every((event) => event.payload?.startsWith("frozen"))).toBe(true);
			expect(prompts()).toHaveLength(0);

			frozenState = undefined;
			const resumed = await nextMinute();
			expect(resumed.claimed).toBe(1);
			await until(() => store.monitors.listEvents().filter(answered).length === 1);
			expect(prompts()).toHaveLength(1);
			expect(store.monitors.listEvents()).toHaveLength(4);
			expect(store.monitors.getMonitor(monitor.id)?.cursorAt).toBe(clock.now());
		});

		test("an event admitted before the freeze is skipped instead of queued for a burst after unfreeze", async () => {
			const monitor = cronMonitor("0 0 1 1 *");
			const claim = store.monitors.claimSlot({ monitorId: monitor.id, slotAt: clock.now(), manual: true });
			if (claim.status !== "admitted") throw new Error("expected an admitted event");
			frozenState = FREEZE;
			await run();
			const event = store.monitors.getEvent(claim.event.eventId);
			expect(event?.stage).toBe("skipped");
			expect(event?.error).toBe("frozen");
			frozenState = undefined;
			await run();
			expect(prompts()).toHaveLength(0);
		});

		test("a one-shot `at` monitor that comes due while frozen stays enabled and unclaimed, then fires once after unfreeze", async () => {
			const monitor = atMonitor("once");
			frozenState = FREEZE;
			clock.advance(2 * MINUTE);
			expect(await run()).toMatchObject({ claimed: 0, skippedFrozen: 1 });
			expect(await run()).toMatchObject({ claimed: 0, skippedFrozen: 1 });
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(true);
			expect(store.monitors.listSlots(monitor.id)).toEqual([]);
			expect(logLines.filter((line) => line.includes("event=monitor_at_held_frozen"))).toHaveLength(1);
			expect(prompts()).toHaveLength(0);

			frozenState = undefined;
			expect((await nextMinute()).claimed).toBe(1);
			await until(() => store.monitors.listEvents().filter(answered).length === 1);
			expect(prompts()).toHaveLength(1);
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(false);
		});

		test("a one-shot held by a freeze longer than the catch-up age still fires once after unfreeze", async () => {
			const monitor = atMonitor("once-long-freeze");
			frozenState = FREEZE;
			clock.advance(25 * HOUR);
			expect(await run()).toMatchObject({ claimed: 0, skippedFrozen: 1, skippedCatchUp: 0 });
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(true);
			expect(store.monitors.listSlots(monitor.id)).toEqual([]);

			frozenState = undefined;
			expect((await run()).claimed).toBe(1);
			await until(() => store.monitors.listEvents().filter(answered).length === 1);
			expect(prompts()).toHaveLength(1);
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(false);
		});
	});

	describe("monitors: at re-enable (r70 F5)", () => {
		test("re-enabling a spent one-shot `at` monitor logs monitor_at_already_fired, fires nothing, and disables it again", async () => {
			const monitor = atMonitor("once");
			clock.advance(2 * MINUTE);
			expect((await run()).claimed).toBe(1);
			await until(() => store.monitors.listEvents().filter(answered).length === 1);
			expect(prompts()).toHaveLength(1);
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(false);

			// The owner re-enables it; the trigger is unchanged, so the slot is the one it already fired.
			store.monitors.updateMonitor(monitor.id, { ...specOfRow(monitor), enabled: true });
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(true);
			expect(await nextMinute()).toMatchObject({ claimed: 0, dispatched: 0 });
			expect(prompts()).toHaveLength(1);
			expect(store.monitors.listEvents()).toHaveLength(1);
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(false);
			expect(logLines.filter((line) => line.includes("event=monitor_at_already_fired"))).toHaveLength(1);
		});
	});

	describe("monitors: restart catch-up", () => {
		test("hourly monitor down for 30h: newest 24 slots run, the 6 older ones are recorded as skipped", async () => {
			behavior.holdTurns = true;
			const monitor = cronMonitor("0 * * * *");
			clock.advance(30 * HOUR);
			const summary = await run();
			const slots = store.monitors.listSlots(monitor.id);
			expect(summary.claimed).toBe(CATCHUP_MAX_SLOTS);
			expect(summary.skippedCatchUp).toBe(6);
			expect(slots.filter((s) => s.state === "claimed")).toHaveLength(24);
			expect(slots.filter((s) => s.state === "skipped")).toHaveLength(6);
			const skippedAts = slots.filter((s) => s.state === "skipped").map((s) => s.slotAt);
			const claimedAts = slots.filter((s) => s.state === "claimed").map((s) => s.slotAt);
			expect(Math.max(...skippedAts)).toBeLessThan(Math.min(...claimedAts));
			expect(claimedAts.every((at) => clock.now() - at <= 24 * HOUR)).toBe(true);
			expect(store.monitors.getMonitor(monitor.id)?.cursorAt).toBe(clock.now());
		});

		/**
		 * A minutely monitor with held turns down for `downtime`: its catch-up tick claims the newest 24 fires and counts
		 * `skipped` older ones, but records only the per-tick cap of skip rows; the rest carries over to the following ticks.
		 */
		const outage = async (downtime: number, skipped: number) => {
			behavior.holdTurns = true;
			const monitor = cronMonitor("* * * * *");
			clock.advance(downtime);
			const summary = await run();
			const slots = () => store.monitors.listSlots(monitor.id);
			const age = () => slots().filter((s) => s.reason === "catchup_age").length;
			const over = () => slots().filter((s) => s.reason === "catchup_limit").length;
			expect(summary.claimed).toBe(24);
			expect(summary.skippedCatchUp).toBe(skipped);
			expect(age()).toBe(0);
			expect(over()).toBe(MAX_SKIPPED_RECORDED_PER_TICK);
			/** Drain ticks record the carried rows, never new skips, until every skipped slot has its row. */
			const drain = async (beforeTick = () => {}) => {
				for (let tick = 0; tick < 12 && (age() !== 1000 || over() !== 1417); tick += 1) {
					beforeTick();
					expect((await run()).skippedCatchUp).toBe(0);
				}
				expect(age()).toBe(1000);
				expect(over()).toBe(1417);
				expect(store.monitors.getMonitor(monitor.id)?.cursorAt).toBe(clock.now());
			};
			return { monitor, slots, drain };
		};

		test("minutely monitor down for 48h: the 439 too-old fires past the 1000-row cap are still counted as skipped", async () => {
			// 1439 too-old fires (first 24h, 1000 rowed) + 1417 over-limit fires (last 24h past the 24 replays).
			const { slots, drain } = await outage(48 * HOUR, 1439 + 1417);
			expect(slots().filter((s) => s.state === "claimed")).toHaveLength(24);
			await drain();
		});

		test("minutely monitor down for 48h: a restart mid-drain still records every skipped slot", async () => {
			// 1439 too-old fires (first 24h, 1000 rowed) + 1417 over-limit fires (last 24h past the 24 replays).
			const { monitor, slots, drain } = await outage(48 * HOUR, 1439 + 1417);
			expect(slots().filter((s) => s.state === "claimed")).toHaveLength(24);
			// The cursor stays at the outage's start, not `now`: the drain resumes from the rows already recorded.
			expect(store.monitors.getMonitor(monitor.id)?.cursorAt).toBe(T0);
			// Restart mid-drain: a new scheduler on the same store, same clock — the in-memory carry is gone.
			scheduler.stop();
			scheduler = newScheduler({ frozen: () => frozenState });
			scheduler.start();
			await drain();
		});

		test("r72 F2: a clock that advances between drain ticks loses over-limit slots", async () => {
			const { drain } = await outage(48 * HOUR, 1439 + 1417);
			// Production sweeps run every 15 s, so the clock moves between drain ticks: the over-limit list
			// rotates as `windowStart` slides, and each section resumes from its own recorded watermark (r72 F2).
			await drain(() => clock.advance(MINUTE));
		});

		test("minutely monitor down for 366 days: the tail count is capped instead of walking ~527k fires", async () => {
			// 1000 too-old rows + a tail count capped at 10_000, plus the 1417 over-limit fires of the last day.
			const { drain } = await outage(366 * 24 * HOUR, 11_000 + 1417);
			await drain();
		});

		test("recordSkippedSlots records a batch in one call and leaves already-claimed slots alone", () => {
			const monitor = cronMonitor("0 * * * *");
			const batch = Array.from({ length: 300 }, (_, i) => ({ slotAt: T0 + i * MINUTE, reason: "catchup_age" }));
			expect(store.monitors.recordSkippedSlots(monitor.id, batch)).toBe(300);
			expect(store.monitors.listSlots(monitor.id)).toHaveLength(300);
			expect(store.monitors.recordSkippedSlots(monitor.id, batch)).toBe(0);
			expect(store.monitors.recordSkippedSlot(monitor.id, T0, "catchup_age")).toBe(false);
			expect(store.monitors.recordSkippedSlot(monitor.id, T0 + 300 * MINUTE, "catchup_age")).toBe(true);
		});
	});

	describe("monitors: overlap", () => {
		/** Claims `slotAt` (it must be admitted) and marks its event dispatched; returns the event id. */
		const dispatchSlot = (monitorId: string, slotAt: number) => {
			const claim = store.monitors.claimSlot({ monitorId, slotAt });
			expect(claim.status).toBe("admitted");
			if (claim.status !== "admitted") throw new Error("expected an admitted event");
			expect(store.monitors.markDispatched(claim.event.eventId, "monitor:probe:1")).toBe(true);
			return claim.event.eventId;
		};
		/** Dispatches the T0 fire and fails its turn: a failed head waiting out its backoff. */
		const failHead = (monitorId: string) => {
			const eventId = dispatchSlot(monitorId, T0);
			store.failMonitorEvent(eventId, "[turn failed] route_error: boom");
			expect(store.monitors.getEvent(eventId)?.stage).toBe("failed");
		};

		test("skip: a fire while the previous one is still running is recorded as skipped", async () => {
			behavior.holdTurns = true;
			cronMonitor("* * * * *", { overlap: "skip" });
			await nextMinute();
			const second = await nextMinute();
			expect(second.claimed).toBe(0);
			expect(second.skippedOverlap).toBe(1);
			const events = store.monitors.listEvents();
			expect(events.map((e) => e.stage)).toEqual(["dispatched", "skipped"]);
			expect(events[1]?.skippedBy).toBe(events[0]?.eventId ?? -1);
			expect(prompts()).toHaveLength(1);
		});

		test("queue: the second fire waits for the first turn, then runs", async () => {
			behavior.holdTurns = true;
			const monitor = cronMonitor("* * * * *", { overlap: "queue" });
			await nextMinute();
			const second = await nextMinute();
			expect(second.claimed).toBe(1);
			expect(second.dispatched).toBe(0);
			expect(stages()).toEqual(["dispatched", "admitted"]);
			expect(prompts()).toHaveLength(1);

			drivers[0]?.release();
			await until(
				() =>
					store.monitors.listEvents()[0] !== undefined && answered(store.monitors.listEvents()[0] as MonitorEventRow),
			);
			const third = await run();
			expect(third.dispatched).toBe(1);
			expect(prompts()).toHaveLength(2);
			// The idle fire ran in a fresh session, so the held turn lives on the replacement driver now.
			expect(store.getOrigin(monitorOrigin(monitor.id))?.epoch).toBe(2);
			drivers.at(-1)?.release();
			await until(() => store.monitors.listEvents().every(answered));
			expect(stages().every((stage) => stage === "authored")).toBe(true);
		});

		test("queue: past the backlog cap a fire is skipped, not queued; a manual claim still goes through", () => {
			const monitor = cronMonitor("* * * * *", { overlap: "queue" });
			const statuses: string[] = [];
			for (let i = 0; i < MONITOR_BACKLOG_MAX; i++)
				statuses.push(store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 + i * MINUTE }).status);
			expect(statuses.every((status) => status === "admitted")).toBe(true);
			expect(store.monitors.pendingEventCount(monitor.id)).toBe(MONITOR_BACKLOG_MAX);
			const over = store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 + MONITOR_BACKLOG_MAX * MINUTE });
			expect(over.status).toBe("skipped_overlap");
			expect(store.monitors.listEvents()).toHaveLength(MONITOR_BACKLOG_MAX + 1);
			expect(store.monitors.listEvents().at(-1)?.stage).toBe("skipped");
			const manual = { monitorId: monitor.id, slotAt: T0 + (MONITOR_BACKLOG_MAX + 1) * MINUTE, manual: true };
			expect(store.monitors.claimSlot(manual).status).toBe("admitted");
		});

		test("skip: a fire after the previous turn failed is admitted behind the failed head, not skipped", async () => {
			behavior.holdTurns = true;
			cronMonitor("* * * * *", { overlap: "skip" });
			await nextMinute();
			const [first] = store.monitors.listEvents();
			expect(first?.stage).toBe("dispatched");
			// The turn failed (route error, empty answer, delivery expiry): it waits out its 10m backoff.
			store.failMonitorEvent(first?.eventId ?? -1, "[turn failed] route_error: boom");
			expect(stages()).toEqual(["failed"]);

			const second = await nextMinute();
			expect(second.claimed).toBe(1);
			expect(second.skippedOverlap).toBe(0);
			expect(second.dispatched).toBe(0);
			expect(stages()).toEqual(["failed", "admitted"]);
		});

		test("skip: at most the backlog cap queues behind a failed head; a manual claim still goes through", () => {
			const monitor = cronMonitor("* * * * *", { overlap: "skip" });
			failHead(monitor.id);

			const statuses: string[] = [];
			for (let i = 0; i < MONITOR_BACKLOG_MAX; i++)
				statuses.push(store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 + (i + 1) * MINUTE }).status);
			// One failed head plus 23 admitted fires reach the cap of 24 pending events; the 24th new fire is skipped.
			expect(statuses.slice(0, MONITOR_BACKLOG_MAX - 1).every((status) => status === "admitted")).toBe(true);
			expect(statuses.at(-1)).toBe("skipped_overlap");
			const manual = { monitorId: monitor.id, slotAt: T0 + (MONITOR_BACKLOG_MAX + 1) * MINUTE, manual: true };
			expect(store.monitors.claimSlot(manual).status).toBe("admitted");
		});

		test("authored events do not consume the turn backlog", () => {
			const monitor = cronMonitor("* * * * *", { overlap: "queue" });
			for (let i = 0; i < MONITOR_BACKLOG_MAX; i++) {
				const eventId = dispatchSlot(monitor.id, T0 + i * MINUTE);
				expect(store.monitors.settleAnswered(eventId, "report")).toBeDefined();
			}
			expect(store.monitors.pendingEventCount(monitor.id)).toBe(0);
			const over = store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 + MONITOR_BACKLOG_MAX * MINUTE });
			expect(over.status).toBe("admitted");
		});

		test("skip: a failed head plus authored events still admits behind the head", () => {
			const monitor = cronMonitor("* * * * *", { overlap: "skip" });
			failHead(monitor.id);
			for (let i = 0; i < MONITOR_BACKLOG_MAX; i++) {
				const eventId = dispatchSlot(monitor.id, T0 + (i + 1) * MINUTE);
				expect(store.monitors.settleAnswered(eventId, "report")).toBeDefined();
			}
			expect(store.monitors.pendingEventCount(monitor.id)).toBe(1);
			const next = store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 + (MONITOR_BACKLOG_MAX + 1) * MINUTE });
			expect(next.status).toBe("admitted");
		});
	});

	describe("monitors: dispatch concurrency", () => {
		test("at most four monitor turns run at once; the fifth head waits for the next tick", async () => {
			behavior.holdTurns = true;
			for (let i = 0; i < 5; i++) cronMonitor("* * * * *", { name: `cap-${i}` });
			const first = await nextMinute();
			expect(first.claimed).toBe(5);
			expect(first.dispatched).toBe(4);
			expect(prompts()).toHaveLength(4);
			expect(stages()).toEqual(["dispatched", "dispatched", "dispatched", "dispatched", "admitted"]);

			drivers[0]?.release();
			await until(
				() =>
					store.monitors.listEvents()[0] !== undefined && answered(store.monitors.listEvents()[0] as MonitorEventRow),
			);
			const second = await run();
			expect(second.dispatched).toBe(1);
			expect(prompts()).toHaveLength(5);
		});

		test("at most four script checks run at once; the fifth due check waits for the next tick", async () => {
			const script = writeScript("blocking.sh", '#!/bin/sh\necho $$ > "$1"\nread line < "$2"\necho done\n');
			const pidFiles: string[] = [];
			const gates: string[] = [];
			const ids: string[] = [];
			for (let i = 0; i < 5; i++) {
				const pidFile = join(dir, `script-cap-${i}.pid`);
				const gate = fifo(`script-cap-${i}.fifo`);
				pidFiles.push(pidFile);
				gates.push(gate);
				ids.push(scriptMonitor(`script-cap-${i}`, [script, pidFile, gate]).id);
			}
			const startedCount = () => pidFiles.filter((pidFile) => existsSync(pidFile)).length;
			const waitStarted = (count: number) => watchUntil(dir, () => startedCount() >= count);
			clock.advance(MINUTE);
			await scheduler.tick();
			await waitStarted(4);
			expect(startedCount()).toBe(4);
			const heldIndex = pidFiles.findIndex((pidFile) => !existsSync(pidFile));
			expect(heldIndex).toBeGreaterThanOrEqual(0);
			// The deferred check never started, so its cursor never moved: it is still due.
			for (let i = 0; i < 5; i++)
				expect(store.monitors.getMonitor(ids[i] as string)?.cursorAt).toBe(i === heldIndex ? T0 : T0 + MINUTE);
			// Freeing one slot does not start the held check on its own; the next tick does.
			const runningIndex = pidFiles.findIndex((pidFile) => existsSync(pidFile));
			release(gates[runningIndex] as string);
			await until(() => store.monitors.listEvents().length === 1);
			expect(startedCount()).toBe(4);
			await scheduler.tick();
			await waitStarted(5);
			expect(startedCount()).toBe(5);
			for (let i = 0; i < gates.length; i++) if (i !== runningIndex) release(gates[i] as string);
			await scheduler.idle();
		});
	});

	describe("monitors: per-fire session", () => {
		test("an idle fire starts a fresh session: the epoch bumps and the retired child is replaced", async () => {
			behavior.respond = () => "ok";
			const monitor = cronMonitor("* * * * *");
			await nextMinute();
			await until(() => store.monitors.listEvents().every(answered));
			expect(store.getOrigin(monitorOrigin(monitor.id))?.epoch).toBe(1);
			expect(drivers).toHaveLength(1);
			const firstSession = await drivers[0]?.state();

			await nextMinute();
			await until(() => store.monitors.listEvents().every(answered));
			const origin = store.getOrigin(monitorOrigin(monitor.id));
			expect(origin?.epoch).toBe(2);
			expect(origin?.sessionDir).toBe(sessionDirFor(join(dir, "sessions"), monitorOrigin(monitor.id), 2));
			// The idle child of epoch 1 was stopped; the fire's prompt went to a child in epoch 2's empty session.
			expect(drivers).toHaveLength(2);
			expect(drivers[0]?.calls.filter((call) => call.startsWith("prompt:"))).toHaveLength(1);
			expect(drivers[1]?.calls.filter((call) => call.startsWith("prompt:"))).toHaveLength(1);
			expect((await drivers[1]?.state())?.sessionId).not.toBe(firstSession?.sessionId);
		});

		test("a busy origin keeps its session: the gate refuses the bump while a turn runs", async () => {
			behavior.holdTurns = true;
			const monitor = cronMonitor("* * * * *");
			await nextMinute();
			expect(store.getOrigin(monitorOrigin(monitor.id))?.epoch).toBe(1);
			expect(await router.newEpochIfIdle(monitorOrigin(monitor.id))).toBe(false);
			expect(store.getOrigin(monitorOrigin(monitor.id))?.epoch).toBe(1);
			expect(drivers).toHaveLength(1);

			// Once the turn settles, the same gate bumps; the next dispatch then opens the fresh session.
			drivers[0]?.release();
			await until(() => store.monitors.listEvents().every(answered));
			expect(await router.newEpochIfIdle(monitorOrigin(monitor.id))).toBe(true);
			expect(store.getOrigin(monitorOrigin(monitor.id))?.epoch).toBe(2);
		});
	});

	describe("monitors: at", () => {
		test("fires once, then the monitor is disabled", async () => {
			const monitor = atMonitor("once", { instruction: "say hi" });
			expect((await run()).claimed).toBe(0);
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(true);

			expect((await nextMinute()).claimed).toBe(1);
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(false);

			expect((await nextMinute()).claimed).toBe(0);
			await until(() => store.monitors.listEvents().every(answered));
			expect(store.monitors.listEvents()).toHaveLength(1);
			expect(prompts()).toHaveLength(1);
		});

		test("an at fire is held, not lost, while a manual event is still owed; it fires once the manual turn settles", async () => {
			behavior.holdTurns = true;
			const monitor = atMonitor("once", { instruction: "say hi", overlap: "skip" });
			// A manual fire still owing: the due one-shot must hold, not claim-and-skip.
			const manual = store.monitors.admitManual(monitor.id);
			expect(manual.stage).toBe("admitted");

			const held = await nextMinute();
			expect(held.claimed).toBe(0);
			expect(held.skippedOverlap).toBe(1);
			expect(store.monitors.listEvents()).toHaveLength(1);
			expect(stages()).toEqual(["dispatched"]);
			expect(store.monitors.listSlots(monitor.id)).toEqual([{ slotAt: T0, state: "claimed", reason: null }]);
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(true);

			// Settle the manual turn; the next tick claims the one-shot and disables.
			drivers[0]?.release();
			await until(() => store.monitors.listEvents().every(answered));
			const fired = await run();
			expect(fired.claimed).toBe(1);
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(false);
			expect(stages()).toEqual(["authored", "dispatched"]);
			expect(prompts()).toHaveLength(2);
		});

		test("an at time more than 24h in the past is skipped, never run", async () => {
			const monitor = atMonitor("late", { instruction: "say hi" });
			clock.advance(25 * HOUR);
			const summary = await run();
			expect(summary.claimed).toBe(0);
			expect(summary.skippedCatchUp).toBe(1);
			expect(store.monitors.listEvents()).toHaveLength(0);
			expect(store.monitors.listSlots(monitor.id)).toEqual([
				{ slotAt: T0 + MINUTE, state: "skipped", reason: "catchup_age" },
			]);
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(false);
			expect(prompts()).toHaveLength(0);
		});
	});

	describe("monitors: answers and delivery", () => {
		test("NO_REPORT is recorded and nothing is delivered", async () => {
			behavior.respond = () => "NO_REPORT";
			const monitor = cronMonitor("* * * * *");
			await nextMinute();
			await until(() => stages().includes("no_report"));
			expect(store.listDeliveries()).toHaveLength(0);
			expect(
				store.listInbound({ state: "answered" }).filter((row) => row.originKey === monitorOrigin(monitor.id)),
			).toHaveLength(1);
		});

		test("a report is delivered as one top-level `⏰ <name>` message, then the event becomes delivered", async () => {
			behavior.respond = () => "disk 91%";
			const monitor = cronMonitor("* * * * *", { name: "disk" });
			await nextMinute();
			await until(() => stages().includes("authored"));
			const rows = deliveriesOf(monitor.id);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.body).toBe("⏰ disk\ndisk 91%");
			expect(rows[0]?.threadRef).toBe(`${OWNER_DM}:-`);

			for (const row of store.claimDue()) store.confirmDelivery(row.deliveryId);
			await run();
			expect(stages()).toEqual(["delivered"]);
		});

		test("output goes to the owner's known DM channel when there is one", async () => {
			behavior.respond = () => "hello";
			clock.advance(MINUTE);
			const otherDm = "discord/dm/200000000000000009";
			store.ensureOrigin(otherDm, sessionDirFor(join(dir, "sessions"), otherDm, 1));
			cronMonitor("* * * * *");
			await nextMinute();
			await until(() => stages().includes("authored"));
			expect(store.listDeliveries()[0]?.threadRef).toBe("200000000000000009:-");
		});

		test("a channel monitor delivers to `<channel>:-` while a DM monitor keeps the owner DM ref", async () => {
			behavior.respond = () => "report";
			const withChannel = cronMonitor("* * * * *", { name: "brief", channel: CHANNEL_A });
			const dmMonitor = cronMonitor("* * * * *", { name: "plain" });
			expect(store.monitors.getMonitor(withChannel.id)?.channel).toBe(CHANNEL_A);
			expect(dmMonitor.channel).toBeNull();
			await nextMinute();
			await until(() => stages().filter((s) => s === "authored").length === 2);
			expect(store.listDeliveries({ originKey: monitorOrigin(withChannel.id) })[0]?.threadRef).toBe(`${CHANNEL_A}:-`);
			expect(store.listDeliveries({ originKey: monitorOrigin(dmMonitor.id) })[0]?.threadRef).toBe(`${OWNER_DM}:-`);
		});

		test("copyChannel: a delivered answer is copied top-level with the same body; the primary delivery is unchanged", async () => {
			behavior.respond = () => "disk 91%";
			const monitor = cronMonitor("* * * * *", { name: "disk", copyChannel: COPY_CHANNEL });
			expect(store.monitors.getMonitor(monitor.id)?.copyChannel).toBe(COPY_CHANNEL);
			await nextMinute();
			await until(() => stages().includes("authored"));
			const rows = deliveriesOf(monitor.id);
			expect(rows.map((row) => [row.threadRef, row.body])).toEqual([
				[`${OWNER_DM}:-`, "⏰ disk\ndisk 91%"],
				[`${COPY_CHANNEL}:-`, "⏰ disk\ndisk 91%"],
			]);
			// Settling the same answer again is idempotent: still exactly one copy.
			expect(rows.filter((row) => row.threadRef === `${COPY_CHANNEL}:-`)).toHaveLength(1);
		});

		test("copyChannel: a silent answer is copied without its marker line, or as `알릴 내용 없음` when nothing remains", async () => {
			const answers = ["NO_REPORT", "[SILENT]\n디스크 정상, 변화 없음", "점검 결과 이상 없음\n[SILENT]"];
			let next = 0;
			behavior.respond = () => answers[next++ % answers.length] ?? "NO_REPORT";
			const monitor = cronMonitor("* * * * *", { name: "disk", copyChannel: COPY_CHANNEL });
			for (let i = 0; i < answers.length; i++) {
				await nextMinute();
				await until(() => stages().filter((s) => s === "no_report").length === i + 1);
			}
			expect(deliveriesOf(monitor.id).map((row) => [row.threadRef, row.body])).toEqual([
				[`${COPY_CHANNEL}:-`, "⏰ disk\n알릴 내용 없음"],
				[`${COPY_CHANNEL}:-`, "⏰ disk\n디스크 정상, 변화 없음"],
				[`${COPY_CHANNEL}:-`, "⏰ disk\n점검 결과 이상 없음"],
			]);
		});

		test("copyChannel: a monitor without one never copies, and a failure notice is not copied", async () => {
			behavior.respond = () => "NO_REPORT";
			cronMonitor("* * * * *");
			await nextMinute();
			await until(() => stages().includes("no_report"));
			expect(store.listDeliveries()).toHaveLength(0);

			behavior.startFails = true;
			const failing = cronMonitor("0 0 1 1 *", { name: "failing", copyChannel: COPY_CHANNEL });
			store.monitors.admitManual(failing.id);
			await runThroughRetries();
			const rows = deliveriesOf(failing.id);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.body).toContain("failed_no_retry");
			expect(rows[0]?.threadRef).toBe(`${OWNER_DM}:-`);
		});

		test("script payload reaches the prompt as fenced data", async () => {
			const script = writeScript("fire.sh", "#!/bin/sh\necho 'disk 91%'\nexit 0\n");
			scriptMonitor("disk", [script], { instruction: "judge the disk" });
			await nextMinute();
			await until(() => stages().includes("authored"));
			const prompt = prompts()[0] ?? "";
			expect(prompt).toContain("judge the disk");
			expect(prompt).toContain("disk 91%");
			expect(prompt).toContain("[payload]");
			expect(store.monitors.listEvents()[0]?.payload).toBe("disk 91%");
		});

		test("a forward wall jump does not fire a script check early (r50 F3a)", async () => {
			const runsFile = join(dir, "runs.txt");
			const script = writeScript("tick.sh", '#!/bin/sh\necho run >> "$1"\necho ok\n');
			scriptMonitor("tick", [script, runsFile], { instruction: "judge the tick" });
			await nextMinute();
			expect(runsIn(runsFile)).toBe(1);
			// A +2h wall step with no monotonic time passing: the interval has not elapsed in guarded time.
			clock.advanceWall(2 * HOUR);
			await run();
			expect(runsIn(runsFile)).toBe(1);
			// Genuine monotonic time passing fires the check again.
			await nextMinute();
			expect(runsIn(runsFile)).toBe(2);
		});
	});

	describe("monitors: verbatim delivery", () => {
		/** A scheduler over the shared store whose router only records what it was handed (and never finishes when `hang`). */
		const withRouter = (hang = false) => {
			const routed: string[] = [];
			const verbatimScheduler = newScheduler({
				router: {
					mailbox: (originKey) => ({
						resumePending() {
							routed.push(originKey);
							return hang ? new Promise<void>(() => undefined) : Promise.resolve();
						},
					}),
					newEpochIfIdle: async () => false,
				},
			});
			return { routed, verbatim: verbatimScheduler };
		};
		/** A `fire: every` script monitor whose payload is the content of `payload.txt`. */
		const verbatimMonitor = (payload: string, extra: { copyChannel?: string } = {}) => {
			const payloadFile = join(dir, "payload.txt");
			writeFileSync(payloadFile, payload);
			const script = writeScript("relay.sh", '#!/bin/sh\ncat "$1"\n');
			return scriptMonitor("relay", [script, payloadFile], {
				instruction: "copy the payload",
				fire: "every",
				deliver: "verbatim",
				...extra,
			});
		};
		const PAYLOAD = `*네이버 세션 만료*\n<@${OWNER}> 재로그인 필요\n- \`run:all\` 대기 중 _2건_`;

		test("a fired verbatim monitor posts `⏰ <name>\\n<payload>` without a turn, then the event becomes delivered", async () => {
			const { routed, verbatim } = withRouter();
			const monitor = verbatimMonitor(PAYLOAD);
			await nextMinute(verbatim);
			expect(routed).toEqual([]);
			expect(store.listInbound().filter((row) => row.originKey === monitorOrigin(monitor.id))).toHaveLength(0);
			const rows = deliveriesOf(monitor.id);
			expect(rows.map((row) => [row.threadRef, row.body])).toEqual([[`${OWNER_DM}:-`, `⏰ relay\n${PAYLOAD}`]]);
			const [event] = store.monitors.listEvents({ monitorId: monitor.id });
			expect([event?.stage, event?.answer, event?.deliveryId]).toEqual(["authored", PAYLOAD, rows[0]?.deliveryId]);

			for (const row of store.claimDue()) store.confirmDelivery(row.deliveryId);
			await run(verbatim);
			expect(stages()).toEqual(["delivered"]);
		});

		test("queued events of a verbatim monitor all go out in order even when the router never finishes", async () => {
			const { routed, verbatim } = withRouter(true);
			const monitor = verbatimMonitor("first");
			store.monitors.admitManual(monitor.id, "queued one");
			store.monitors.admitManual(monitor.id, "queued two");
			await run(verbatim);
			expect(routed).toEqual([]);
			expect(bodies(monitor.id)).toEqual(["⏰ relay\nqueued one", "⏰ relay\nqueued two"]);
			await nextMinute(verbatim);
			expect(bodies(monitor.id)).toEqual(["⏰ relay\nqueued one", "⏰ relay\nqueued two", "⏰ relay\nfirst"]);
			expect(stages()).toEqual(["authored", "authored", "authored"]);
		});

		test("a verbatim backlog settles at most four per tick; the rest stay admitted for the next tick", async () => {
			const { routed, verbatim } = withRouter(true);
			const monitor = verbatimMonitor("first");
			for (let i = 0; i < 6; i++) store.monitors.admitManual(monitor.id, `queued ${i}`);
			await run(verbatim);
			expect(routed).toEqual([]);
			expect(bodies(monitor.id)).toEqual(Array.from({ length: 4 }, (_, i) => `⏰ relay\nqueued ${i}`));
			expect(stages()).toEqual(["authored", "authored", "authored", "authored", "admitted", "admitted"]);
			await run(verbatim);
			expect(bodies(monitor.id)).toEqual(Array.from({ length: 6 }, (_, i) => `⏰ relay\nqueued ${i}`));
			expect(stages()).toEqual(["authored", "authored", "authored", "authored", "authored", "authored"]);
		});

		test("copyChannel gets one `monitor-copy:<eventId>` of the post", async () => {
			const { verbatim } = withRouter();
			const monitor = verbatimMonitor(PAYLOAD, { copyChannel: COPY_CHANNEL });
			await nextMinute(verbatim);
			const rows = deliveriesOf(monitor.id);
			const [event] = store.monitors.listEvents({ monitorId: monitor.id });
			const opRef = `monitor:${monitor.id}:${event?.eventId}:1:verbatim`;
			expect(rows.map((row) => [row.opRef, row.threadRef, row.body])).toEqual([
				[opRef, `${OWNER_DM}:-`, `⏰ relay\n${PAYLOAD}`],
				[`monitor-copy:${event?.eventId}`, `${COPY_CHANNEL}:-`, `⏰ relay\n${PAYLOAD}`],
			]);
			expect(event?.deliveryId).toBe(rows[0]?.deliveryId);
		});

		test("an empty payload ends as no_report with no post and no copy", async () => {
			const { routed, verbatim } = withRouter();
			const monitor = verbatimMonitor("", { copyChannel: COPY_CHANNEL });
			await nextMinute(verbatim);
			expect(routed).toEqual([]);
			expect(stages()).toEqual(["no_report"]);
			expect(deliveriesOf(monitor.id)).toHaveLength(0);
		});

		test("a monitor without deliver is a turn monitor and still runs a turn", async () => {
			const { routed, verbatim } = withRouter();
			const script = writeScript("plain.sh", "#!/bin/sh\necho 'disk 91%'\n");
			const monitor = scriptMonitor("plain", [script], { instruction: "judge the disk" });
			expect(monitor.deliver).toBe("turn");
			await nextMinute(verbatim);
			expect(routed).toEqual([monitorOrigin(monitor.id)]);
			expect(stages()).toEqual(["dispatched"]);
			expect(store.listDeliveries()).toHaveLength(0);
		});

		test("a database without the deliver column gains it and its monitors become turn monitors", () => {
			const added = cronMonitor("* * * * *", { name: "old" });
			reopenAfter("ALTER TABLE monitors DROP COLUMN deliver");
			expect(store.monitors.getMonitor(added.id)?.deliver).toBe("turn");
			const script = writeScript("relay.sh", "#!/bin/sh\nexit 0\n");
			expect(scriptMonitor("relay", [script], { deliver: "verbatim" }).deliver).toBe("verbatim");
		});

		test("spec: deliver defaults to turn, takes only turn|verbatim, and verbatim needs a script trigger", () => {
			const ctx = { scriptsRoot: scriptsRoot(), defaultTimezone: "Asia/Seoul" };
			const script = writeScript("relay.sh", "#!/bin/sh\nexit 0\n");
			const base = { name: "n", trigger: { kind: "script", command: [script], intervalMs: MINUTE }, instruction: "x" };
			expect(parseMonitorSpec(base, ctx).deliver ?? "turn").toBe("turn");
			const verbatim = parseMonitorSpec({ ...base, deliver: "verbatim" }, ctx);
			expect(verbatim.deliver).toBe("verbatim");
			expect(mergeMonitorSpec(verbatim, { overlap: "skip" }, ctx).deliver).toBe("verbatim");
			expect(() => parseMonitorSpec({ ...base, deliver: "copy" }, ctx)).toThrow(MonitorSpecError);
			expect(() =>
				parseMonitorSpec({ ...base, trigger: { kind: "cron", schedule: "0 9 * * *" }, deliver: "verbatim" }, ctx),
			).toThrow(MonitorSpecError);
			expect(() => mergeMonitorSpec(verbatim, { trigger: { kind: "cron", schedule: "0 9 * * *" } }, ctx)).toThrow(
				MonitorSpecError,
			);
			const cron = mergeMonitorSpec(
				verbatim,
				{ trigger: { kind: "cron", schedule: "0 9 * * *" }, deliver: "turn" },
				ctx,
			);
			expect([cron.trigger.kind, cron.deliver ?? "turn"]).toEqual(["cron", "turn"]);
		});

		test("spec: a cron schedule that never fires is refused (r55 operator F1)", () => {
			const ctx = { scriptsRoot: scriptsRoot(), defaultTimezone: "Asia/Seoul" };
			expect(() =>
				parseMonitorSpec(
					{ name: "n", trigger: { kind: "cron", schedule: "0 0 31 2 *", timezone: "Asia/Seoul" }, instruction: "x" },
					ctx,
				),
			).toThrow(/never fires/);
			// A schedule that does fire still parses: Feb 29 fires in a leap year, inside the horizon.
			expect(
				parseMonitorSpec(
					{ name: "n", trigger: { kind: "cron", schedule: "0 0 29 2 *", timezone: "Asia/Seoul" }, instruction: "x" },
					ctx,
				).trigger,
			).toEqual({ kind: "cron", schedule: "0 0 29 2 *", timezone: "Asia/Seoul" });
		});

		test("spec: an ungated cron past 4 fires a day is refused, gated forms and non-trigger edits are not", () => {
			const ctx = () => ({ scriptsRoot: scriptsRoot(), defaultTimezone: "UTC" });
			const cron = (schedule: string, timezone = "UTC", extra: Record<string, unknown> = {}) => ({
				name: "n",
				trigger: { kind: "cron", schedule, timezone, ...extra },
				instruction: "x",
			});
			for (const schedule of ["0 */4 * * *", "0 9,10,11,12,13 * * 1"]) {
				const refused = (): unknown => parseMonitorSpec(cron(schedule), ctx());
				expect(refused).toThrow(MonitorSpecError);
				expect(refused).toThrow(/script/);
				expect(refused).toThrow(/command/);
			}
			// Hours × minutes is clock- and DST-independent, so a 4-a-day schedule passes in any zone.
			for (const timezone of ["UTC", "America/New_York"])
				expect(parseMonitorSpec(cron("0 */6 * * *", timezone), ctx()).trigger).toEqual({
					kind: "cron",
					schedule: "0 */6 * * *",
					timezone,
				});
			const script = writeScript("gate.sh", "#!/bin/sh\necho hi\n");
			const gated = parseMonitorSpec(
				{ ...cron("*/15 * * * *", "UTC", { command: [script] }), deliver: "verbatim" },
				ctx(),
			);
			expect(gated.trigger.kind).toBe("cron");
			expect(
				parseMonitorSpec(
					{
						name: "n",
						trigger: { kind: "script", command: [script], intervalMs: 60000 },
						instruction: "x",
					},
					ctx(),
				).trigger.kind,
			).toBe("script");
			// A stored row may predate the cap: a non-trigger edit keeps it, a trigger edit is re-validated.
			const current = parseMonitorSpec(cron("0 8 * * *"), ctx());
			const legacy = { ...current, trigger: { kind: "cron" as const, schedule: "*/15 * * * *", timezone: "UTC" } };
			expect(mergeMonitorSpec(legacy, { enabled: false }, ctx()).enabled).toBe(false);
			expect(() =>
				mergeMonitorSpec(legacy, { trigger: { kind: "cron", schedule: "*/15 * * * *", timezone: "UTC" } }, ctx()),
			).toThrow(/script|command/);
			// Dropping the command turns a gated cron into an ungated one, which the cap covers too.
			const daily = parseMonitorSpec(
				{ ...cron("0 8 * * *", "UTC", { command: [script] }), deliver: "verbatim" },
				ctx(),
			);
			expect(() => mergeMonitorSpec(daily, { trigger: { command: null }, deliver: "turn" }, ctx())).not.toThrow();
			const frequent = parseMonitorSpec(
				{ ...cron("*/15 * * * *", "UTC", { command: [script] }), deliver: "verbatim" },
				ctx(),
			);
			expect(() => mergeMonitorSpec(frequent, { trigger: { command: null }, deliver: "turn" }, ctx())).toThrow(
				/script|command/,
			);
		});
	});

	describe("monitors: cron command (verbatim, no turn)", () => {
		const ctx = () => ({ scriptsRoot: scriptsRoot(), defaultTimezone: "UTC" });
		/** A minutely cron monitor whose command is `body`, built through the spec parser like `monitors add`. */
		const commandMonitor = (
			body: string,
			extra: {
				args?: string[];
				copyChannel?: string;
				name?: string;
				overlap?: "skip" | "queue";
				timeoutMs?: number;
			} = {},
		) => {
			const script = writeScript("cmd.sh", body);
			const spec = parseMonitorSpec(
				{
					name: extra.name ?? "brief",
					trigger: {
						kind: "cron",
						schedule: "* * * * *",
						command: [script, ...(extra.args ?? [])],
						...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
					},
					instruction: "run the script and answer its stdout verbatim",
					deliver: "verbatim",
					...(extra.overlap === undefined ? {} : { overlap: extra.overlap }),
					...(extra.copyChannel === undefined ? {} : { copyChannel: extra.copyChannel }),
				},
				ctx(),
			);
			return store.monitors.addMonitor(spec);
		};
		const PAYLOAD = `*아침 브리핑*\n<@${OWNER}> 확인 필요\n- \`run:all\` _2건_ [링크](https://example.com)`;
		/** Resolves once `path` exists, woken by a watch on its directory. */
		const fileAppears = (path: string) => watchUntil(dirname(path), () => existsSync(path));
		/** Resolves once `pid` is reaped (kill → ESRCH). A zombie still answers kill(pid, 0), so this also waits out the
		 * node's own SIGCHLD handling: once the leader is reaped its exit code is captured, and a stop() landing after
		 * cannot turn the run into an abort. The caller's test timeout bounds the wait. */
		const processGone = (pid: number): Promise<void> => {
			// pid 0 would make kill(pid, 0) probe the whole process group, which never reports ESRCH: the poll below
			// would hang to the test timeout instead of waiting out one process.
			if (!Number.isInteger(pid) || pid <= 0) throw new Error(`processGone: not a real pid: ${pid}`);
			const { promise, resolve } = Promise.withResolvers<void>();
			const check = () => {
				try {
					process.kill(pid, 0);
					// sleep-ok: poll for the child's death; no file/watch event covers it
					setTimeout(check, 5);
				} catch {
					resolve();
				}
			};
			check();
			return promise;
		};
		/** Reads the pid the script wrote. `echo $$ > f` creates f empty and writes it a moment later, and the watch
		 * fires on creation: reading at first sight can return "" (and Number("") === 0). Poll until the content
		 * parses to a real pid. The caller's test timeout bounds the wait. */
		const readScriptPid = async (pidFile: string): Promise<number> => {
			for (;;) {
				const pid = Number(readFileSync(pidFile, "utf8").trim());
				if (Number.isInteger(pid) && pid > 0) return pid;
				// sleep-ok: the content lands after the creating watch event; no second event covers it
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
		};
		/** Exits 0 at once from its second run on; the first run writes its pid to $1 and blocks until $2 (a FIFO) is written. */
		const BLOCKING =
			'#!/bin/sh\nif [ -f "$1" ]; then echo second; exit 0; fi\necho $$ > "$1.tmp"\nmv "$1.tmp" "$1"\n: > "$1.ready"\nread line < "$2"\necho "done $line"\n';

		test("a due slot runs the command once without a turn; stdout is posted word for word, with its copy", async () => {
			const out = join(dir, "out.txt");
			const runs = join(dir, "runs");
			writeFileSync(out, PAYLOAD);
			const monitor = commandMonitor('#!/bin/sh\necho run >> "$2"\ncat "$1"\n', {
				args: [out, runs],
				copyChannel: COPY_CHANNEL,
			});
			const seen: EventStage[] = [];
			const off = store.monitors.subscribe((event) => {
				if (seen.at(-1) !== event.stage) seen.push(event.stage);
			});
			await nextMinute();
			expect(runsIn(runs)).toBe(1);
			expect(prompts()).toEqual([]);
			expect(drivers).toHaveLength(0);
			expect(store.listInbound().filter((row) => row.originKey === monitorOrigin(monitor.id))).toHaveLength(0);
			const [event] = store.monitors.listEvents({ monitorId: monitor.id });
			const opRef = `monitor:${monitor.id}:${event?.eventId}:1:verbatim`;
			const rows = deliveriesOf(monitor.id);
			expect(rows.map((row) => [row.opRef, row.threadRef, row.body])).toEqual([
				[opRef, `${OWNER_DM}:-`, `⏰ brief\n${PAYLOAD}`],
				[`monitor-copy:${event?.eventId}`, `${COPY_CHANNEL}:-`, `⏰ brief\n${PAYLOAD}`],
			]);
			expect([event?.stage, event?.payload, event?.answer, event?.deliveryId]).toEqual([
				"authored",
				PAYLOAD,
				PAYLOAD,
				rows[0]?.deliveryId,
			]);

			for (const row of store.claimDue()) store.confirmDelivery(row.deliveryId);
			await run();
			off();
			expect(seen).toEqual(["admitted", "dispatched", "authored", "delivered"]);
			expect(runsIn(runs)).toBe(1);
			expect(logged("monitor_command")).toHaveLength(1);
			expect(logged("monitor_verbatim")).toHaveLength(1);
			expect(logged("monitor_dispatch")).toHaveLength(0);
		});

		test("spec: command lives under the scripts dir, needs verbatim, bounds timeoutMs, is kept by updates and cleared by null", () => {
			const outsideDir = join(dir, "outside");
			mkdirSync(outsideDir);
			const outside = writeScript("evil.sh", "#!/bin/sh\nexit 0\n", outsideDir);
			const plain = join(scriptsRoot(), "plain.sh");
			writeFileSync(plain, "#!/bin/sh\nexit 0\n");
			const script = writeScript("cmd.sh", "#!/bin/sh\necho hi\n");
			const spec = (trigger: Record<string, unknown>, deliver?: string) => ({
				name: "n",
				trigger: { kind: "cron", schedule: "0 8 * * *", ...trigger },
				instruction: "x",
				...(deliver === undefined ? {} : { deliver }),
			});
			const rejects = (input: unknown, message: string) =>
				expect(() => parseMonitorSpec(input, ctx())).toThrow(new RegExp(message));
			rejects(spec({ command: [outside] }, "verbatim"), "must live under");
			rejects(spec({ command: [plain] }, "verbatim"), "not an executable");
			rejects(spec({ command: [script] }), 'needs deliver "verbatim"');
			rejects(spec({ command: [script] }, "turn"), 'needs deliver "verbatim"');
			rejects(spec({}, "verbatim"), "cron trigger with a command");
			rejects(spec({ command: [script], timeoutMs: 999 }, "verbatim"), "timeoutMs must be");
			rejects(spec({ command: [script], timeoutMs: 1_800_001 }, "verbatim"), "timeoutMs must be");
			rejects(spec({ command: [script], timeoutMs: 1500.5 }, "verbatim"), "timeoutMs must be");
			rejects(spec({ timeoutMs: 60_000 }), "timeoutMs needs trigger.command");

			expect(parseMonitorSpec(spec({ command: script }, "verbatim"), ctx()).trigger).toEqual({
				kind: "cron",
				schedule: "0 8 * * *",
				timezone: "UTC",
				command: [script],
			});
			const current = parseMonitorSpec(
				spec({ command: [script, "--days", "7"], timeoutMs: 1_800_000 }, "verbatim"),
				ctx(),
			);
			const moved = mergeMonitorSpec(current, { trigger: { schedule: "30 7 * * *" } }, ctx());
			expect(moved.trigger).toEqual({
				kind: "cron",
				schedule: "30 7 * * *",
				timezone: "UTC",
				command: [script, "--days", "7"],
				timeoutMs: 1_800_000,
			});
			expect(mergeMonitorSpec(current, { overlap: "skip" }, ctx()).trigger).toEqual(current.trigger);
			expect(() => mergeMonitorSpec(current, { trigger: { command: null } }, ctx())).toThrow(MonitorSpecError);
			const back = mergeMonitorSpec(current, { trigger: { command: null }, deliver: "turn" }, ctx());
			expect([back.trigger, back.deliver ?? "turn"]).toEqual([
				{ kind: "cron", schedule: "0 8 * * *", timezone: "UTC" },
				"turn",
			]);
		});

		test("a failing command ends failed_no_retry at once with one owner notice carrying its first stdout line; a repeat stays quiet", async () => {
			const monitor = commandMonitor('#!/bin/sh\necho "agy quota exhausted"\necho detail\nexit 3\n');
			await nextMinute();
			const [event] = store.monitors.listEvents({ monitorId: monitor.id });
			expect([event?.stage, event?.attempts, event?.nextAttemptAt]).toEqual(["failed_no_retry", 1, null]);
			expect(event?.error).toBe("[command failed] agy quota exhausted");
			const rows = deliveriesOf(monitor.id);
			expect(rows.map((row) => row.threadRef)).toEqual([`${OWNER_DM}:-`]);
			expect(rows[0]?.body).toBe(
				"⏰ brief\n⚠️ 모니터 실행이 1번 실패해 재시도를 멈췄습니다 (failed_no_retry): agy quota exhausted",
			);
			expect(logged("monitor_command_failed")).toHaveLength(1);

			await nextMinute();
			expect(stages()).toEqual(["failed_no_retry", "failed_no_retry"]);
			expect(bodies(monitor.id)).toHaveLength(1);
			clock.advance(BACKOFF_1);
			await run();
			expect(bodies(monitor.id)).toHaveLength(1);
			expect(stages().every((stage) => stage === "failed_no_retry")).toBe(true);
		});

		test("with a Discord alert channel the failure notice goes there instead of the owner DM", async () => {
			const ALERT = "300000000000000077";
			store.setAlertChannel({ discord: ALERT });
			const monitor = commandMonitor('#!/bin/sh\necho "agy quota exhausted"\nexit 3\n');
			await nextMinute();
			const rows = deliveriesOf(monitor.id);
			expect(rows.map((row) => row.threadRef)).toEqual([`${ALERT}:-`]);
		});

		test("a command past its timeoutMs is killed and fails with `timed out after <n>s`", async () => {
			const pidFifo = join(dir, "pid");
			spawnSync("mkfifo", [pidFifo]);
			// The smallest timeoutMs (1 s) reaches the runner's own time-limit timer, which the test fires once the
			// script runs: the runner's kill path and a real SIGKILL of the group, without the wall-clock second.
			const monitor = commandMonitor('#!/bin/sh\necho $$ > "$1"\necho started\nexec sleep 30\n', {
				args: [pidFifo],
				timeoutMs: 1000,
			});
			const timers = new ManualTimers();
			const ran = nextMinute(newScheduler({ scriptTimers: timers }));
			const pid = Number((await within(readFile(pidFifo, "utf8"), 5_000, "the command's pid")).trim());
			// Still running, so the only timer is the time limit (the close grace is armed on exit).
			expect(timers.delays).toEqual([1000]);
			timers.fire(await timers.armed(1000));
			await within(ran, 5_000, "the timed-out run");
			const [event] = store.monitors.listEvents({ monitorId: monitor.id });
			expect([event?.stage, event?.attempts, event?.nextAttemptAt]).toEqual(["failed_no_retry", 1, null]);
			expect(event?.error?.startsWith("[command failed] timed out after 1s")).toBe(true);
			const notices = bodies(monitor.id);
			expect(notices).toHaveLength(1);
			expect(notices[0]).toContain("(failed_no_retry): timed out after 1s");
			expect(() => process.kill(-pid, 0)).toThrow();
		});

		test("an exception inside the run is caught: monitor_command_failed and failed_no_retry, the scheduler keeps going", async () => {
			const monitor = commandMonitor("#!/bin/sh\necho ok\n");
			store.deliverMonitorVerbatim = () => {
				throw new Error("ledger exploded");
			};
			await nextMinute();
			const [event] = store.monitors.listEvents({ monitorId: monitor.id });
			expect([event?.stage, event?.attempts]).toEqual(["failed_no_retry", 1]);
			expect(event?.error).toBe("[command failed] Error: ledger exploded");
			expect(logged("monitor_command_failed").some((line) => line.includes("ledger exploded"))).toBe(true);
			expect(bodies(monitor.id)).toHaveLength(1);
			expect((await nextMinute()).claimed).toBe(1);
		});

		test('exit 0 with empty output or a closing `{"wakeAgent": false}` is no_report with no post and no copy; [SILENT] is posted as is', async () => {
			const out = join(dir, "out.txt");
			const monitor = commandMonitor('#!/bin/sh\ncat "$1"\n', { args: [out], copyChannel: COPY_CHANNEL });
			writeFileSync(out, "");
			await nextMinute();
			writeFileSync(out, 'checked 3 feeds\n{"wakeAgent": false}\n');
			await nextMinute();
			expect(stages()).toEqual(["no_report", "no_report"]);
			expect(bodies(monitor.id)).toEqual([]);

			writeFileSync(out, "[SILENT]\n");
			await nextMinute();
			expect(stages()).toEqual(["no_report", "no_report", "authored"]);
			expect(bodies(monitor.id)).toEqual(["⏰ brief\n[SILENT]", "⏰ brief\n[SILENT]"]);
		});

		test("environment: HOME, JABBU_HOME, JABBU_MONITOR_ID, PATH and LANG reach the command and a script check, nothing else of the daemon's", async () => {
			const allowed = ["HOME", "JABBU_HOME", "JABBU_MONITOR_ID", "PATH", "LANG", "PWD", "SHLVL", "_"];
			const keysOf = (text: string | null | undefined) =>
				new Map(
					(text ?? "")
						.split("\n")
						.filter((line) => line.includes("="))
						.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
				);
			process.env.JABBU_TEST_DAEMON_ONLY = "leak";
			try {
				const command = commandMonitor("#!/bin/sh\nenv\n");
				const check = scriptMonitor("check", [writeScript("check.sh", "#!/bin/sh\nenv\n")], {
					fire: "every",
					deliver: "verbatim",
				});
				await nextMinute();
				for (const monitor of [command, check]) {
					const [event] = store.monitors.listEvents({ monitorId: monitor.id });
					const env = keysOf(event?.answer);
					expect([...env.keys()].filter((key) => !allowed.includes(key))).toEqual([]);
					// The event answer is redacted, and redact() masks the user's home directory path as `~`.
					expect([env.get("HOME"), env.get("JABBU_HOME"), env.get("JABBU_MONITOR_ID")]).toEqual(["~", dir, monitor.id]);
					expect(env.has("PATH") && env.has("LANG")).toBe(true);
				}
			} finally {
				delete process.env.JABBU_TEST_DAEMON_ONLY;
			}
		});

		test("after stop() a due event starts no command and stays admitted", async () => {
			const runs = join(dir, "runs");
			commandMonitor('#!/bin/sh\necho run >> "$1"\necho hi\n', { args: [runs] });
			scheduler.stop();
			await nextMinute();
			expect(stages()).toEqual(["admitted"]);
			expect(runsIn(runs)).toBe(0);
			expect(logged("monitor_command")).toHaveLength(0);
		});

		test("stop() mid-command: idle() does not wait for timeoutMs, the group dies, the event stays dispatched and a restart posts it once", async () => {
			const pidFile = join(dir, "pid");
			const monitor = commandMonitor(BLOCKING, { args: [pidFile, fifo()], timeoutMs: 1_800_000 });
			clock.advance(MINUTE);
			await scheduler.tick();
			// The script's own `.ready` stamp: when it exists the shell has finished the `mv`, so killing the group now
			// cannot leave a lagging `mv` alive past `idle()` (a SIGKILL can outrun the shell itself, the stamp cannot).
			await fileAppears(`${pidFile}.ready`);
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			expect(stages()).toEqual(["dispatched"]);

			scheduler.stop();
			await scheduler.idle();
			expect(() => process.kill(-pid, 0)).toThrow();
			expect(stages()).toEqual(["dispatched"]);
			expect(logged("monitor_command_aborted")).toHaveLength(1);
			expect(bodies(monitor.id)).toEqual([]);

			const reopened = openShared();
			const restarted = restartedOn(reopened);
			try {
				expect(restarted.start()).toBe(1);
				expect(reopened.monitors.listEvents().map((event) => event.stage)).toEqual(["admitted"]);
				await run(restarted);
				await run(restarted);
				expect(reopened.monitors.listEvents().map((event) => event.stage)).toEqual(["authored"]);
				expect(reopened.listDeliveries({ originKey: monitorOrigin(monitor.id) }).map((row) => row.body)).toEqual([
					"⏰ brief\nsecond",
				]);
			} finally {
				reopened.close();
			}
		});

		test("queue: the next event waits while the command runs, then runs; skip records skipped_overlap", async () => {
			const pidFile = join(dir, "pid");
			const gate = fifo();
			const monitor = commandMonitor(BLOCKING, { args: [pidFile, gate] });
			clock.advance(MINUTE);
			await scheduler.tick();
			await fileAppears(pidFile);
			clock.advance(MINUTE);
			await scheduler.tick();
			expect(stages()).toEqual(["dispatched", "admitted"]);
			expect(logged("monitor_command")).toHaveLength(1);
			release(gate);
			await scheduler.idle();
			expect(stages()).toEqual(["authored", "authored"]);
			expect(bodies(monitor.id)).toEqual(["⏰ brief\ndone go", "⏰ brief\nsecond"]);

			store.monitors.removeMonitor(monitor.id);
			rmSync(pidFile);
			const skipping = commandMonitor(BLOCKING, { args: [pidFile, gate], overlap: "skip" });
			clock.advance(MINUTE);
			await scheduler.tick();
			await fileAppears(pidFile);
			clock.advance(MINUTE);
			const second = await scheduler.tick();
			expect(second.skippedOverlap).toBe(1);
			const events = () => store.monitors.listEvents({ monitorId: skipping.id }).map((event) => event.stage);
			expect(events()).toEqual(["dispatched", "skipped"]);
			release(gate);
			await scheduler.idle();
			expect(events()).toEqual(["authored", "skipped"]);
		});

		test("a command that fails on its own while stop() lands is a failure, not an abort: no re-run on restart", async () => {
			// Exits 1 at once but leaves a background sleeper holding stdout open, so `runScript` is still
			// awaiting its stream-drain grace when `stop()` lands — the race the abort check must get right.
			// The script reports its own pid: syncing on the pid file alone races the `exit 1` twice over — the
			// file is visible (even non-empty) before the process dies, and the creating watch event can beat the
			// write — so read a real pid out of it, then wait for the process itself to be gone.
			const prefix = join(dir, "fail");
			const monitor = commandMonitor('#!/bin/sh\necho $$ > "$1.pid"\n(sleep 5 &)\necho boom >&2\nexit 1\n', {
				args: [prefix],
			});
			clock.advance(MINUTE);
			await scheduler.tick();
			await fileAppears(`${prefix}.pid`);
			await processGone(await readScriptPid(`${prefix}.pid`));
			// The reap and the `exit`/`close` handlers are queued together; let them run so the drain grace — not
			// the abort's kill — is what the stop() below races.
			await new Promise((resolve) => setImmediate(resolve));
			await new Promise((resolve) => setImmediate(resolve));
			scheduler.stop();
			await scheduler.idle();
			const [event] = store.monitors.listEvents({ monitorId: monitor.id });
			expect([event?.stage, event?.attempts, event?.error]).toEqual(["failed_no_retry", 1, "[command failed] boom"]);
			expect(logged("monitor_command_failed")).toHaveLength(1);
			expect(logged("monitor_command_aborted")).toHaveLength(0);
			expect(bodies(monitor.id)).toHaveLength(1);

			// A restart does not run it again: the failure is terminal, not a cut-off run.
			expect(restartedOn(store).start()).toBe(0);
		});

		test("at most four verbatim cron commands run at once; the fifth head waits for a free slot", async () => {
			const pidFiles: string[] = [];
			const gates: string[] = [];
			for (let i = 0; i < 5; i++) {
				const pidFile = join(dir, `cap-${i}.pid`);
				const gate = fifo(`cap-${i}.fifo`);
				pidFiles.push(pidFile);
				gates.push(gate);
				commandMonitor(BLOCKING, { args: [pidFile, gate], name: `cap-${i}` });
			}
			clock.advance(MINUTE);
			const first = await scheduler.tick();
			expect(first.claimed).toBe(5);
			expect(first.dispatched).toBe(4);
			expect(stages()).toEqual(["dispatched", "dispatched", "dispatched", "dispatched", "admitted"]);
			// The four started commands are really running; the fifth never started. (Which monitor is held is
			// claim order, not creation order, so find it by the pid file that never appears.)
			await watchUntil(dir, () => pidFiles.filter((pidFile) => existsSync(pidFile)).length >= 4);
			const started = pidFiles.filter((pidFile) => existsSync(pidFile));
			expect(started).toHaveLength(4);
			const held = pidFiles.find((pidFile) => !existsSync(pidFile)) as string;
			// Freeing one slot starts the held command without another tick (the settle kicks a dispatch).
			const running = pidFiles.findIndex((pidFile) => existsSync(pidFile));
			release(gates[running] as string);
			await until(() => stages()[4] === "dispatched");
			await fileAppears(held);
			expect(stages().filter((stage) => stage === "authored")).toHaveLength(1);
			expect(stages().filter((stage) => stage === "dispatched")).toHaveLength(4);
			for (const gate of gates) if (gate !== gates[running]) release(gate);
			await scheduler.idle();
			expect(stages().every((stage) => stage === "authored")).toBe(true);
		});

		test("four running verbatim commands do not consume the turn cap; a turn still dispatches", async () => {
			behavior.holdTurns = true;
			const gates: string[] = [];
			// Four commands: as many as MAX_MONITOR_TURNS (4) in the scheduler.
			for (let i = 0; i < 4; i++) {
				const gate = fifo(`gate-${i}.fifo`);
				gates.push(gate);
				commandMonitor(BLOCKING, { args: [join(dir, `pid-${i}`), gate], name: `cmd-${i}`, timeoutMs: 1_800_000 });
			}
			clock.advance(MINUTE);
			await scheduler.tick();
			for (let i = 0; i < 4; i++) await fileAppears(join(dir, `pid-${i}`));
			expect(store.monitors.listEvents().filter((event) => event.stage === "dispatched")).toHaveLength(4);

			// The turn fires only after the four commands already hold their slots.
			const turn = cronMonitor("* * * * *", { name: "turn" });
			clock.advance(MINUTE);
			await scheduler.tick();
			expect(store.monitors.listEvents({ monitorId: turn.id }).map((event) => event.stage)).toEqual(["dispatched"]);
			for (const gate of gates) release(gate);
			await scheduler.idle();
			expect(prompts()).toHaveLength(1);
			drivers[0]?.release();
			await until(() => store.monitors.listEvents({ monitorId: turn.id }).every(answered));
			expect(store.monitors.listEvents({ monitorId: turn.id }).map((event) => event.stage)).toEqual(["authored"]);
		});

		test("frozen: the command does not run and the event is skipped `frozen`", async () => {
			const runs = join(dir, "runs");
			const monitor = commandMonitor('#!/bin/sh\necho run >> "$1"\necho hi\n', { args: [runs] });
			frozenState = { since: "2026-06-01T00:00:00Z", reason: "test", by: "owner" };
			await nextMinute();
			const [event] = store.monitors.listEvents({ monitorId: monitor.id });
			expect(event?.stage).toBe("skipped");
			expect(event?.payload?.startsWith("frozen")).toBe(true);
			expect(runsIn(runs)).toBe(0);
			expect(bodies(monitor.id)).toEqual([]);
		});
	});

	describe("monitors: failure backoff", () => {
		/** A manual fire of a never-due monitor whose omp cannot start: its first run fails it onto the 10m backoff. */
		const failingFire = async () => {
			behavior.startFails = true;
			const monitor = cronMonitor("0 0 1 1 *");
			const event = store.monitors.admitManual(monitor.id);
			const current = () => store.monitors.getEvent(event.eventId) as MonitorEventRow;
			const retry = () => [current().stage, current().attempts, current().nextAttemptAt];
			expect((await run()).dispatched).toBe(1);
			expect(retry()).toEqual(["failed", 1, clock.now() + BACKOFF_1]);
			return { monitor, current, retry };
		};

		test("retries after 10m, 1h and 4h, then failed_no_retry with exactly one notice", async () => {
			const { monitor, current, retry } = await failingFire();

			expect((await run()).dispatched).toBe(0);
			clock.advance(BACKOFF_1 - 1);
			expect((await run()).dispatched).toBe(0);
			expect(current().attempts).toBe(1);

			clock.advance(1);
			expect((await run()).dispatched).toBe(1);
			expect(retry()).toEqual(["failed", 2, clock.now() + BACKOFF_2]);

			clock.advance(BACKOFF_2);
			expect((await run()).dispatched).toBe(1);
			expect(retry()).toEqual(["failed", 3, clock.now() + BACKOFF_3]);
			expect(deliveriesOf(monitor.id)).toHaveLength(0);

			clock.advance(BACKOFF_3);
			expect((await run()).dispatched).toBe(1);
			expect(retry()).toEqual(["failed_no_retry", 4, null]);

			clock.advance(24 * HOUR);
			expect((await run()).dispatched).toBe(0);
			const notices = deliveriesOf(monitor.id);
			expect(notices).toHaveLength(1);
			expect(notices[0]?.body).toContain("failed_no_retry");
			expect(notices[0]?.body.startsWith("⏰ watch\n")).toBe(true);
			expect(notices[0]?.threadRef).toBe(`${OWNER_DM}:-`);
		});

		test("a forward wall jump does not end the retry backoff early (r50 F3b)", async () => {
			const { current } = await failingFire();

			// A +2h wall step with no monotonic time passing: the backoff is still running in guarded time.
			clock.advanceWall(2 * HOUR);
			expect((await run()).dispatched).toBe(0);
			expect(current().attempts).toBe(1);

			// Genuine monotonic time passing ends the backoff and the retry fires.
			clock.advance(BACKOFF_1);
			expect((await run()).dispatched).toBe(1);
			expect(current().attempts).toBe(2);
		});

		test("an empty answer counts as a failed attempt, not a delivered report", async () => {
			behavior.respond = () => "";
			const monitor = cronMonitor("0 0 1 1 *");
			store.monitors.admitManual(monitor.id);
			await run();
			await until(() => stages().includes("failed"));
			expect(store.listDeliveries()).toHaveLength(0);
		});

		test("the same monitor failing with the same error re-alerts once per window, not per fire", async () => {
			const driveToTerminal = async (eventId: number) => {
				await runThroughRetries();
				await until(() => store.monitors.getEvent(eventId)?.stage === "failed_no_retry");
			};
			behavior.startFails = true;
			const monitor = cronMonitor("0 0 1 1 *");
			const first = store.monitors.admitManual(monitor.id);
			await driveToTerminal(first.eventId);
			expect(deliveriesOf(monitor.id)).toHaveLength(1);

			// A second failing cycle with the same normalized error stays quiet.
			const second = store.monitors.admitManual(monitor.id);
			await driveToTerminal(second.eventId);
			expect(deliveriesOf(monitor.id)).toHaveLength(1);
		});

		test("disabling a monitor resolves its open incidents, by setEnabled and by an update (qa50b M-15)", () => {
			const ledger = store.monitors;
			const monitor = cronMonitor("* * * * *");
			expect(ledger.recordMonitorIncident(monitor.id, "boom", 1_000).notify).toBe(true);
			ledger.setEnabled(monitor.id, false);
			ledger.setEnabled(monitor.id, true);
			expect(ledger.recordMonitorIncident(monitor.id, "boom", 2_000).notify).toBe(true);
			const row = ledger.getMonitor(monitor.id);
			if (row === undefined) throw new Error("monitor gone");
			ledger.updateMonitor(monitor.id, { ...specOfRow(row), enabled: false });
			ledger.updateMonitor(monitor.id, { ...specOfRow(row), enabled: true });
			expect(ledger.recordMonitorIncident(monitor.id, "boom", 3_000).notify).toBe(true);
		});

		test("disabling a monitor by an update skips its queued fires instead of running them (qa-i 66)", async () => {
			const monitor = cronMonitor("* * * * *", { channel: "C0CHAN" });
			const claim = store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 });
			if (claim.status !== "admitted") throw new Error("expected an admitted fire");
			const row = store.monitors.getMonitor(monitor.id);
			if (row === undefined) throw new Error("monitor gone");
			store.monitors.updateMonitor(monitor.id, { ...specOfRow(row), enabled: false });
			await run();
			expect(prompts()).toHaveLength(0);
			expect(stages()).toEqual(["skipped"]);
		});

		test("incidents suppress repeats, reopen after a healthy run, and re-alert after the window", () => {
			const ledger = store.monitors;
			const signature = "timeout after 603s";
			expect(ledger.recordMonitorIncident("m-ledger", signature, 1_000).notify).toBe(true);
			expect(ledger.recordMonitorIncident("m-ledger", signature, 2_000).notify).toBe(false);
			// Durations are masked: a different number is the same incident.
			expect(ledger.recordMonitorIncident("m-ledger", "timeout after 611s", 3_000).notify).toBe(false);
			// A healthy run resolves it; the same error afterwards alerts again.
			ledger.resolveMonitorIncidents("m-ledger");
			expect(ledger.recordMonitorIncident("m-ledger", signature, 4_000).notify).toBe(true);
			// Inside the repeat window it stays quiet, and past the window it alerts again.
			expect(ledger.recordMonitorIncident("m-ledger", signature, 5_000).notify).toBe(false);
			expect(ledger.recordMonitorIncident("m-ledger", signature, 4_000 + MONITOR_INCIDENT_REPEAT_MS + 1).notify).toBe(
				true,
			);
		});
	});

	describe("monitors: delivery expiry", () => {
		test("an expired delivery fails the event onto the retry path, and the terminal one posts one notice", async () => {
			const monitor = cronMonitor("0 0 1 1 *");
			const event = store.monitors.admitManual(monitor.id);
			const current = () => store.monitors.getEvent(event.eventId) as MonitorEventRow;

			await run();
			await until(() => current().stage === "authored");
			expect(deliveriesOf(monitor.id)).toHaveLength(1);

			const backoffs = [BACKOFF_1, BACKOFF_2, BACKOFF_3];
			for (let attempt = 1; attempt <= 4; attempt++) {
				// The report sits pending for over a day: the delivery expires.
				clock.advance(25 * HOUR);
				expect(store.sweepExpired()).toBe(1);
				await run();
				if (attempt < 4) {
					expect([current().stage, current().attempts, current().error]).toEqual([
						"failed",
						attempt,
						"delivery_expired",
					]);
					// Past the backoff the failed head runs again and answers anew.
					clock.advance(backoffs[attempt - 1] as number);
					await run();
					await until(() => current().stage === "authored");
				}
			}
			expect([current().stage, current().attempts, current().error]).toEqual([
				"failed_no_retry",
				4,
				"delivery_expired",
			]);
			const notices = deliveriesOf(monitor.id).filter((row) => row.body.includes("재시도를 멈췄습니다"));
			expect(notices).toHaveLength(1);
			expect(notices[0]?.body).toContain("delivery_expired");
			expect(notices[0]?.threadRef).toBe(`${OWNER_DM}:-`);
		});

		test("a retried event posts its copy-channel copy only once", async () => {
			behavior.respond = () => "disk 91%";
			const monitor = cronMonitor("0 0 1 1 *", { name: "disk", copyChannel: COPY_CHANNEL });
			const event = store.monitors.admitManual(monitor.id);
			const current = () => store.monitors.getEvent(event.eventId) as MonitorEventRow;

			await run();
			await until(() => current().stage === "authored");
			const copies = () => deliveriesOf(monitor.id).filter((row) => row.threadRef === `${COPY_CHANNEL}:-`);
			expect(copies()).toHaveLength(1);

			// Both deliveries sit pending for over a day: both expire, and the event fails onto the retry path.
			clock.advance(25 * HOUR);
			expect(store.sweepExpired()).toBe(2);
			await run();
			expect([current().stage, current().attempts, current().error]).toEqual(["failed", 1, "delivery_expired"]);
			// Past the backoff the failed head runs again and answers anew: a second primary posts, the copy must not.
			clock.advance(BACKOFF_1);
			await run();
			await until(() => current().stage === "authored");
			expect(copies()).toHaveLength(1);
			expect(deliveriesOf(monitor.id)).toHaveLength(3);
		});
	});

	describe("monitors: schema migration", () => {
		const cronSpec = (name: string) => ({
			name,
			trigger: { kind: "cron" as const, schedule: "* * * * *", timezone: "UTC" },
			instruction: "x",
			overlap: "queue" as const,
			enabled: true,
		});

		test("opening a database that predates monitors keeps its data and adds the tables", () => {
			store.ensureOrigin(OWNER_DM_ORIGIN, "sess/e1");
			store.recordInbound({
				originKey: OWNER_DM_ORIGIN,
				platformMessageId: `${OWNER_DM}:1001`,
				textRef: "old",
				threadRef: `${OWNER_DM}:1001`,
			});
			store.recordAnswer({
				originKey: OWNER_DM_ORIGIN,
				opRef: "x",
				threadRef: `${OWNER_DM}:1001`,
				parts: ["old answer"],
			});
			cronMonitor("* * * * *");
			reopenAfter("DROP TABLE monitor_events", "DROP TABLE monitor_slots", "DROP TABLE monitors");
			expect(store.listDeliveries().map((row) => row.body)).toEqual(["old answer"]);
			expect(store.getInbound(`${OWNER_DM}:1001`)?.textRef).toBe("old");
			expect(store.monitors.listMonitors()).toEqual([]);
			store.monitors.addMonitor(cronSpec("fresh"));
		});

		test("model/thinking pins round-trip through add/update/list and a pre-pin table gains the columns", () => {
			const spec = cronSpec("pinned");
			const added = store.monitors.addMonitor({ ...spec, model: "fake/beta", thinking: "high" });
			expect([added.model, added.thinking]).toEqual(["fake/beta", "high"]);
			const plain = store.monitors.addMonitor({ ...spec, name: "plain" });
			expect([plain.model, plain.thinking]).toEqual([null, null]);
			const updated = store.monitors.updateMonitor(added.id, { ...spec, model: "fake/alpha" });
			expect([updated?.model, updated?.thinking]).toEqual(["fake/alpha", null]);
			expect(
				store.monitors
					.listMonitors()
					.map((m) => [m.name, m.model, m.thinking])
					.sort(),
			).toEqual([
				["pinned", "fake/alpha", null],
				["plain", null, null],
			]);
			store.monitors.updateMonitor(added.id, { ...spec, model: "fake/beta", thinking: "low" });
			reopenAfter("ALTER TABLE monitors DROP COLUMN model", "ALTER TABLE monitors DROP COLUMN thinking");
			const migrated = store.monitors.listMonitors();
			expect(migrated.map((m) => [m.name, m.model, m.thinking]).sort()).toEqual([
				["pinned", null, null],
				["plain", null, null],
			]);
			expect(store.monitors.addMonitor({ ...spec, name: "after", model: "fake/alpha", thinking: "off" }).thinking).toBe(
				"off",
			);
		});

		test("copyChannel round-trips through add/update/list and a pre-copy table gains the column", () => {
			const spec = cronSpec("copied");
			const added = store.monitors.addMonitor({ ...spec, copyChannel: COPY_CHANNEL });
			expect(added.copyChannel).toBe(COPY_CHANNEL);
			expect(store.monitors.addMonitor({ ...spec, name: "plain" }).copyChannel).toBeNull();
			expect(store.monitors.updateMonitor(added.id, { ...spec, copyChannel: COPY_CHANNEL_2 })?.copyChannel).toBe(
				COPY_CHANNEL_2,
			);
			expect(store.monitors.updateMonitor(added.id, spec)?.copyChannel).toBeNull();
			store.monitors.updateMonitor(added.id, { ...spec, copyChannel: COPY_CHANNEL });
			reopenAfter("ALTER TABLE monitors DROP COLUMN copy_channel");
			expect(
				store.monitors
					.listMonitors()
					.map((m) => [m.name, m.copyChannel])
					.sort(),
			).toEqual([
				["copied", null],
				["plain", null],
			]);
			expect(store.monitors.addMonitor({ ...spec, name: "after", copyChannel: COPY_CHANNEL }).copyChannel).toBe(
				COPY_CHANNEL,
			);
		});

		test("monitor rows survive a reopen", () => {
			cronMonitor("* * * * *");
			reopenAfter();
			expect(store.monitors.listMonitors().map((m) => m.name)).toEqual(["watch"]);
		});
	});

	const writeScript = (name: string, body: string, root = scriptsRoot()): string => writeExecScript(root, name, body);

	describe("monitors: script runner", () => {
		/** Runs `command` under the test's scripts dir with the test dir as its cwd. */
		const runHere = (command: string[], options: { timeoutMs?: number; streamCloseGraceMs?: number } = {}) =>
			runScript(command, { scriptsRoot: scriptsRoot(), cwd: dir, ...options });

		test("exit 0 fires and stdout is the payload", async () => {
			const script = writeScript("ok.sh", "#!/bin/sh\necho payload-text\nexit 0\n");
			const result = await runHere([script]);
			expect(result).toMatchObject({ fired: true, exitCode: 0, timedOut: false, stdout: "payload-text" });
		});

		test("a long whitespace run in the output hashes in linear time: no false timeout, hash of the trimmed text (qa-l 90)", async () => {
			const spaces = "head -c 12000000 /dev/zero | tr '\\0' ' '";
			const script = writeScript("ws.sh", `#!/bin/sh\nprintf a\n${spaces}\nprintf b\n${spaces}\n`);
			const result = await runHere([script], { timeoutMs: 4000 });
			expect(result).toMatchObject({ fired: true, exitCode: 0, timedOut: false });
			expect(result.outputHash).toBe(
				createHash("sha256")
					.update(`a${" ".repeat(12_000_000)}b`)
					.digest("hex"),
			);
		});

		test("a NUL byte in a command argument is rejected by the spec and reported, not thrown, by the runner (qa-i 131)", async () => {
			const script = writeScript("nul.sh", "#!/bin/sh\nexit 0\n");
			const ctx = { scriptsRoot: scriptsRoot(), defaultTimezone: "Asia/Seoul" };
			expect(() =>
				parseMonitorSpec(
					{
						name: "n",
						trigger: { kind: "script", command: [script, "a\u0000b"], intervalMs: MINUTE },
						instruction: "x",
					},
					ctx,
				),
			).toThrow(MonitorSpecError);
			const result = await runHere([script, "a\u0000b"]);
			expect(result).toMatchObject({ fired: false, exitCode: null });
			expect(result.error).toBeString();
		});

		test("exit 1 does not fire", async () => {
			const script = writeScript("no.sh", "#!/bin/sh\necho nope\nexit 1\n");
			const result = await runHere([script]);
			expect(result).toMatchObject({ fired: false, exitCode: 1, timedOut: false });
		});

		test("stderr is collected for the log tail while stdout still drives the gate", async () => {
			const script = writeScript("reason.sh", "#!/bin/sh\necho 'disk 92%' >&2\nexit 1\n");
			const result = await runHere([script]);
			expect(result).toMatchObject({ fired: false, exitCode: 1, stdout: "", stderr: "disk 92%" });
		});

		test("a stderr past the cap keeps only its last chars", async () => {
			const script = writeScript(
				"noisy.sh",
				"#!/bin/sh\n{ head -c 3000 /dev/zero | tr '\\0' A; echo END-MARK; } >&2\nexit 1\n",
			);
			const result = await runHere([script]);
			expect(result.stderr).toBe(`${"A".repeat(MAX_SCRIPT_STDERR_TAIL_CHARS - 8)}END-MARK`);
		});

		test("output past the collect bound keeps its tail: wake gate, hash and stderr reason see the whole stream (qa50b M-13)", async () => {
			const script = writeScript(
				"huge.sh",
				"#!/bin/sh\nhead -c 5000000 /dev/zero | tr '\\0' A\necho\necho '{\"wakeAgent\": false}'\n{ head -c 5000000 /dev/zero | tr '\\0' B; echo; echo REASON-END; } >&2\nexit 0\n",
			);
			const result = await runHere([script]);
			expect(result).toMatchObject({ fired: true, wakeOff: true });
			const whole = `${"A".repeat(5_000_000)}\n{"wakeAgent": false}`;
			expect(result.outputHash).toBe(createHash("sha256").update(whole).digest("hex"));
			expect(result.stdout.endsWith('{"wakeAgent": false}')).toBe(true);
			expect(result.stderr.endsWith("REASON-END")).toBe(true);
		});

		test("a head that ends exactly at a line end at the collect bound keeps the whole last line: the wake gate still reads", async () => {
			// 4 MiB of output = 4_194_303 chars and the newline; the gate line is the next one, the first of the tail.
			const script = writeScript(
				"exact.sh",
				"#!/bin/sh\nhead -c 4194303 /dev/zero | tr '\\0' A\necho\necho '{\"wakeAgent\": false}'\nexit 0\n",
			);
			const result = await runHere([script]);
			expect(result).toMatchObject({ fired: true, wakeOff: true });
			expect(result.stdout.endsWith('{"wakeAgent": false}')).toBe(true);
		});

		test("a background child holding the stderr pipe does not push the run to the timeout", async () => {
			const script = writeScript("holder.sh", "#!/bin/sh\n( sleep 30 >&2 ) &\nsleep 0.2\nexit 0\n");
			// Elapsed time is read from the monotonic clock: a wall-clock step (WSL time sync) once made 311 ms read as 1488.
			const started = performance.now();
			const result = await runHere([script], { streamCloseGraceMs: 100 });
			expect(result).toMatchObject({ fired: true, exitCode: 0, timedOut: false });
			// 0.2 s of script + the 100 ms grace; the default 1 s grace would take 1.2 s.
			expect(performance.now() - started).toBeLessThan(1_000);
		});

		test("a setsid daemon holding the stderr pipe cannot stall the runner", async () => {
			const script = writeScript("daemon.sh", "#!/bin/sh\nsetsid sleep 30 >&2 &\nexit 0\n");
			const started = performance.now();
			const result = await runHere([script], { streamCloseGraceMs: 100 });
			expect(result).toMatchObject({ fired: true, exitCode: 0, timedOut: false });
			expect(performance.now() - started).toBeLessThan(500);
		});

		test("a held pipe still draining when the time limit passes keeps the finished run's code (qa-ai 31)", async () => {
			const script = writeScript("heldpast.sh", "#!/bin/sh\n( sleep 30 >&2 ) &\nexit 0\n");
			const started = performance.now();
			// exit 0 arrives at once; the 500 ms stream drain outlives the 300 ms limit, which must not flip the run.
			const result = await runHere([script], { timeoutMs: 300, streamCloseGraceMs: 500 });
			expect(result).toMatchObject({ fired: true, exitCode: 0, timedOut: false });
			expect(performance.now() - started).toBeLessThan(4_000);
		});

		test("without the option a held pipe gets the default 1 s close grace", async () => {
			const script = writeScript("holder.sh", "#!/bin/sh\n( sleep 30 >&2 ) &\nexit 0\n");
			const timers = new ManualTimers();
			let settled = false;
			const running = runScript([script], { scriptsRoot: scriptsRoot(), cwd: dir, timers }).finally(() => {
				settled = true;
			});
			// The grace is armed on exit with the default 1 s; the held pipe keeps "close" away, so only it can end the run.
			const grace = await within(timers.armed(1_000), 5_000, "the close grace armed on exit");
			expect(timers.delays).toEqual([SCRIPT_TIMEOUT_MS, 1_000]);
			expect(settled).toBe(false);
			timers.fire(grace);
			const result = await within(running, 5_000, "the run settled by the grace");
			expect(result).toMatchObject({ fired: true, exitCode: 0, timedOut: false });
		});

		test("the monitor_script log event carries the stderr tail; a silent failure carries none", async () => {
			const loudMonitor = scriptMonitor("loud", [
				writeScript("loud.sh", "#!/bin/sh\necho 'disk missing' >&2\nexit 1\n"),
			]);
			const quietMonitor = scriptMonitor("quiet", [writeScript("quiet.sh", "#!/bin/sh\necho met\nexit 1\n")]);
			await nextMinute();
			const lineOf = (id: string) =>
				logLines.find((line) => line.includes("event=monitor_script") && line.includes(`monitor=${id} `)) ?? "";
			const loudLine = lineOf(loudMonitor.id);
			expect(loudLine).toContain("exit=1");
			expect(loudLine).toContain('tail="disk missing"');
			const quietLine = lineOf(quietMonitor.id);
			expect(quietLine).toContain("exit=1");
			expect(quietLine).not.toContain("tail=");
		});

		test("an unchanged quiet unmet check logs once; a later met check logs again", async () => {
			const flag = join(dir, "flag");
			const script = writeScript("gate.sh", '#!/bin/sh\n[ -f "$1" ]\n');
			const monitor = scriptMonitor("quietgate", [script, flag]);
			const scriptLines = () =>
				logLines.filter((line) => line.includes("event=monitor_script") && line.includes(`monitor=${monitor.id} `));
			for (let i = 0; i < 3; i++) await nextMinute();
			expect(scriptLines()).toHaveLength(1);
			expect(scriptLines()[0]).toContain("fired=false");
			writeFileSync(flag, "");
			await nextMinute();
			expect(scriptLines()).toHaveLength(2);
			expect(scriptLines()[1]).toContain("fired=true");
		});

		test("a script over its time limit is killed and does not fire", async () => {
			const pidFile = join(dir, "pid");
			const script = writeScript("slow.sh", '#!/bin/sh\necho $$ > "$1"\nexec sleep 30\n');
			const started = Date.now();
			// Real 300 ms: this exercises the runner's own platform timer and a real SIGKILL of a child process.
			const result = await runHere([script, pidFile], { timeoutMs: 300 });
			expect(result.timedOut).toBe(true);
			expect(result.fired).toBe(false);
			expect(Date.now() - started).toBeLessThan(10_000);
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			expect(pid).toBeGreaterThan(1);
			expect(() => process.kill(pid, 0)).toThrow();
		});

		test("the scheduler runs a script at most once per interval", async () => {
			const marker = join(dir, "runs");
			const script = writeScript("count.sh", '#!/bin/sh\necho run >> "$1"\nexit 1\n');
			scriptMonitor("gate", [script, marker]);
			clock.advance(30_000);
			await run();
			expect(runsIn(marker)).toBe(0);
			clock.advance(30_000);
			await run();
			expect(runsIn(marker)).toBe(1);
			await run();
			expect(runsIn(marker)).toBe(1);
			clock.advance(59_000);
			await run();
			expect(runsIn(marker)).toBe(1);
			clock.advance(1_000);
			await run();
			expect(runsIn(marker)).toBe(2);
			expect(store.monitors.listEvents()).toHaveLength(0);
		});

		test("a script outside the scripts directory is refused and never runs", async () => {
			const outsideDir = join(dir, "outside");
			mkdirSync(outsideDir);
			const marker = join(dir, "ran");
			const outside = writeScript("evil.sh", '#!/bin/sh\necho x > "$1"\n', outsideDir);

			const direct = await runHere([outside, marker]);
			expect(direct.fired).toBe(false);
			expect(direct.error).toContain("must live under");

			symlinkSync(outside, join(scriptsRoot(), "link.sh"));
			const viaLink = await runHere([join(scriptsRoot(), "link.sh"), marker]);
			expect(viaLink.error).toContain("must live under");

			const traversal = await runHere([`${scriptsRoot()}/../outside/evil.sh`, marker]);
			expect(traversal.error).toContain("must live under");

			const relative = await runHere(["evil.sh"]);
			expect(relative.error).toContain("absolute");
			expect(existsSync(marker)).toBe(false);
		});
	});

	describe("monitors: script edge triggering", () => {
		/** Exit 0 while the flag file given as $1 exists. */
		const flagScript = () => writeScript("flag.sh", '#!/bin/sh\n[ -f "$1" ]\n');
		const flag = () => join(dir, "flag");
		const setFlag = (on: boolean) => (on ? writeFileSync(flag(), "x") : rmSync(flag(), { force: true }));
		const addWatch = (
			extra: { fire?: "edge" | "every"; once?: boolean; overlap?: "skip" | "queue" } = {},
			command = [flagScript(), flag()],
		) => {
			const { overlap, ...triggerExtra } = extra;
			return store.monitors.addMonitor(
				parseMonitorSpec(
					{
						name: "flagwatch",
						trigger: { kind: "script", command, intervalMs: MINUTE, ...triggerExtra },
						instruction: "report the flag",
						...(overlap === undefined ? {} : { overlap }),
					},
					{ scriptsRoot: scriptsRoot(), defaultTimezone: "Asia/Seoul" },
				),
			);
		};
		const events = () => store.monitors.listEvents().length;
		/** With a manual fire still owing, a met check claims skipped_overlap behind it, not admitted. */
		const metBehindManual = async (monitorId: string) => {
			expect(store.monitors.admitManual(monitorId).stage).toBe("admitted");
			setFlag(true);
			await nextMinute();
			expect(events()).toBe(2);
			expect(store.monitors.listEvents().map((event) => event.stage)).toEqual(["dispatched", "skipped"]);
		};
		/** Settles the manual turn at the head. */
		const settleManual = async () => {
			drivers[0]?.release();
			await until(() => store.monitors.listEvents().every((event) => answered(event) || event.stage === "skipped"));
		};

		beforeEach(() => {
			behavior.holdTurns = true;
		});

		test("edge fires once across several met intervals", async () => {
			const monitor = addWatch();
			setFlag(true);
			for (let i = 0; i < 4; i++) await nextMinute();
			expect(events()).toBe(1);
			expect(store.monitors.getMonitor(monitor.id)?.lastScriptState).toBe("met");
		});

		test("edge re-arms after an unmet check, and a first unmet check does not fire", async () => {
			const monitor = addWatch();
			await nextMinute();
			expect(events()).toBe(0);
			expect(store.monitors.getMonitor(monitor.id)?.lastScriptState).toBe("unmet");
			setFlag(true);
			await nextMinute();
			await nextMinute();
			expect(events()).toBe(1);
			setFlag(false);
			await nextMinute();
			expect(store.monitors.getMonitor(monitor.id)?.lastScriptState).toBe("unmet");
			setFlag(true);
			await nextMinute();
			await nextMinute();
			expect(events()).toBe(2);
		});

		test("a check that cannot run leaves the state alone", async () => {
			const monitor = addWatch();
			setFlag(true);
			await nextMinute();
			expect(events()).toBe(1);
			rmSync(join(scriptsRoot(), "flag.sh"));
			await nextMinute();
			expect(store.monitors.getMonitor(monitor.id)?.lastScriptState).toBe("met");
			flagScript();
			await nextMinute();
			expect(events()).toBe(1);
		});

		test("the edge state survives a restart: no refire while the condition stays met", async () => {
			const monitor = addWatch();
			setFlag(true);
			await nextMinute();
			expect(events()).toBe(1);
			await scheduler.idle();

			// A second process on the same database file: only the durable state carries over.
			const reopened = openShared();
			const restarted = restartedOn(reopened);
			try {
				restarted.start();
				expect(reopened.monitors.getMonitor(monitor.id)?.lastScriptState).toBe("met");
				for (let i = 0; i < 3; i++) await nextMinute(restarted);
				expect(reopened.monitors.listEvents()).toHaveLength(1);
				setFlag(false);
				await nextMinute(restarted);
				setFlag(true);
				await nextMinute(restarted);
				expect(reopened.monitors.listEvents()).toHaveLength(2);
			} finally {
				reopened.close();
			}
		});

		test("every keeps firing on each met interval", async () => {
			addWatch({ fire: "every" });
			setFlag(true);
			for (let i = 0; i < 3; i++) await nextMinute();
			expect(events()).toBe(3);
		});

		test("once disables the monitor after its first fire", async () => {
			const monitor = addWatch({ once: true });
			setFlag(true);
			await nextMinute();
			expect(events()).toBe(1);
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(false);
			setFlag(false);
			await nextMinute();
			setFlag(true);
			await nextMinute();
			expect(events()).toBe(1);
		});

		test("once stays enabled when its first met check is skipped by overlap; it fires once the head settles", async () => {
			const monitor = addWatch({ once: true, overlap: "skip" });
			await metBehindManual(monitor.id);
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(true);
			// Settle the manual turn, re-arm the edge, and the next met check fires normally and disables.
			await settleManual();
			setFlag(false);
			await nextMinute();
			setFlag(true);
			await nextMinute();
			expect(events()).toBe(3);
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(false);
		});

		test("edge stays armed when its first met check is skipped by overlap; it fires once the head settles", async () => {
			const monitor = addWatch({ overlap: "skip" });
			await metBehindManual(monitor.id);
			// The skipped check must not consume the edge: the state is restored to its pre-check value, not met.
			expect(store.monitors.getMonitor(monitor.id)?.lastScriptState).toBeNull();
			// Settle the manual turn; the next met check fires without an intervening unmet.
			await settleManual();
			await nextMinute();
			expect(events()).toBe(3);
		});

		test("once stays enabled when a suppressed met check is skipped by overlap; it fires once the head settles", async () => {
			// The script gates its own wake on a second flag file, so the same monitor can run a suppressed met
			// check (gate on) and a waking one (gate off).
			const gated = writeScript(
				"gated-flag.sh",
				'#!/bin/sh\n[ -f "$1" ] || exit 1\n[ -f "$2" ] && echo \'{"wakeAgent": false}\'\nexit 0\n',
			);
			const gate = () => join(dir, "gate");
			const setGate = (on: boolean) => (on ? writeFileSync(gate(), "x") : rmSync(gate(), { force: true }));
			const monitor = addWatch({ once: true, overlap: "skip" }, [gated, flag(), gate()]);
			setGate(true);
			await metBehindManual(monitor.id);
			// The overlap skip never reached the agent, so the suppression must not consume the edge or the once shot.
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(true);
			expect(store.monitors.getMonitor(monitor.id)?.lastScriptState).toBeNull();
			expect(store.monitors.getMonitor(monitor.id)?.lastOutputHash).toBeNull();
			// Settle the manual turn, re-arm the edge, and the next waking met check fires normally and disables.
			await settleManual();
			setFlag(false);
			setGate(false);
			await nextMinute();
			expect(store.monitors.getMonitor(monitor.id)?.lastScriptState).toBe("unmet");
			setFlag(true);
			await nextMinute();
			expect(events()).toBe(3);
			expect(store.monitors.getMonitor(monitor.id)?.enabled).toBe(false);
		});

		test("once with every also stops after the first fire; re-enabling re-arms", async () => {
			const monitor = addWatch({ fire: "every", once: true });
			setFlag(true);
			await nextMinute();
			await nextMinute();
			expect(events()).toBe(1);
			store.monitors.updateMonitor(monitor.id, {
				...specOfRow(monitor),
				channel: undefined,
				copyChannel: undefined,
				model: undefined,
				thinking: undefined,
				enabled: true,
			});
			expect(store.monitors.getMonitor(monitor.id)?.lastScriptState).toBeNull();
			await nextMinute();
			expect(events()).toBe(2);
		});

		test("rows from before the state column read as null", () => {
			const path = join(dir, "old.db");
			const old = new Database(path, { create: true, strict: true });
			old.run(
				"CREATE TABLE monitors (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, trigger_json TEXT NOT NULL, instruction TEXT NOT NULL, overlap TEXT NOT NULL DEFAULT 'queue', enabled INTEGER NOT NULL DEFAULT 1, cursor_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			);
			old.run(
				`INSERT INTO monitors VALUES ('mold', 'old', '{"kind":"script","command":["/x"],"intervalMs":60000}', 'i', 'queue', 1, 0, 0, 0)`,
			);
			const ledger = openMonitorLedger(path);
			try {
				expect(ledger.getMonitor("old")?.lastScriptState).toBeNull();
			} finally {
				ledger.close();
				old.close();
			}
		});

		test("three check errors in a row alert the owner once; a 4th adds none; a good check clears the streak", async () => {
			const monitor = addWatch();
			const row = () => store.monitors.getMonitor(monitor.id);
			const notices = () => deliveriesOf(monitor.id);
			rmSync(join(scriptsRoot(), "flag.sh"));
			await nextMinute();
			await nextMinute();
			expect(row()?.checkErrorStreak).toBe(2);
			expect(row()?.lastCheckError).toBeTruthy();
			expect(row()?.lastCheckErrorAt).toBe(clock.now());
			expect(notices()).toHaveLength(0);
			await nextMinute();
			expect(row()?.checkErrorStreak).toBe(3);
			expect(notices()).toHaveLength(1);
			expect(notices()[0]?.threadRef).toBe(`${OWNER_DM}:-`);
			expect(notices()[0]?.body.startsWith("⏰ flagwatch\n")).toBe(true);
			expect(notices()[0]?.body).toContain("3번 연속");
			await nextMinute();
			expect(row()?.checkErrorStreak).toBe(4);
			expect(notices()).toHaveLength(1);
			flagScript();
			await nextMinute();
			expect([row()?.checkErrorStreak, row()?.lastCheckError, row()?.lastCheckErrorAt]).toEqual([0, null, null]);
			// The recovery resolved the incident: the next run of three errors alerts again.
			rmSync(join(scriptsRoot(), "flag.sh"));
			for (let i = 0; i < 3; i++) await nextMinute();
			expect(notices()).toHaveLength(2);
		});

		test("an expired check-error notice re-arms the streak: the next error alerts again", async () => {
			const monitor = addWatch();
			const row = () => store.monitors.getMonitor(monitor.id);
			const notices = () => deliveriesOf(monitor.id);
			rmSync(join(scriptsRoot(), "flag.sh"));
			for (let i = 0; i < 3; i++) await nextMinute();
			expect(row()?.checkErrorStreak).toBe(3);
			expect(notices()).toHaveLength(1);
			const [notice] = notices();
			if (notice === undefined) throw new Error("no notice");
			// Five definitive failures expire the notice undelivered.
			for (let i = 0; i < 5; i++) {
				clock.advance(MINUTE);
				expect(store.claimDue().map((r) => r.deliveryId)).toContain(notice.deliveryId);
				expect(store.failDelivery(notice.deliveryId, "down").state).toBe(i === 4 ? "expired" : "pending");
			}
			expect(notices()[0]?.state).toBe("expired");
			// The expiry re-armed the streak one short of the threshold, so one more error alerts again.
			expect(row()?.checkErrorStreak).toBe(2);
			await nextMinute();
			expect(row()?.checkErrorStreak).toBe(3);
			expect(notices()).toHaveLength(2);
		});

		test("rows from before the check error columns gain them with a zero streak", () => {
			const monitor = addWatch();
			reopenAfter(
				"ALTER TABLE monitors DROP COLUMN last_check_error",
				"ALTER TABLE monitors DROP COLUMN last_check_error_at",
				"ALTER TABLE monitors DROP COLUMN check_error_streak",
			);
			store.ensureOrigin(OWNER_DM_ORIGIN, "sess/owner-dm");
			const migrated = store.monitors.getMonitor(monitor.id);
			expect([migrated?.checkErrorStreak, migrated?.lastCheckError, migrated?.lastCheckErrorAt]).toEqual([
				0,
				null,
				null,
			]);
		});

		test("rows from before the refresh columns read refreshButton=false / refresh=false, and a refresh fire still works", () => {
			const monitor = addWatch();
			const old = store.monitors.admitManual(monitor.id, "old");
			reopenAfter("ALTER TABLE monitors DROP COLUMN refresh_button", "ALTER TABLE monitor_events DROP COLUMN refresh");
			store.ensureOrigin(OWNER_DM_ORIGIN, "sess/owner-dm");
			expect(store.monitors.getMonitor(monitor.id)?.refreshButton).toBe(false);
			expect(store.monitors.getEvent(old.eventId)?.refresh).toBe(false);
			const fresh = store.monitors.admitManual(monitor.id, "again", { refresh: true });
			expect([fresh.manual, fresh.refresh]).toEqual([true, true]);
		});

		test("spec: fire defaults to edge, once to false; merge inherits; bad values are rejected", () => {
			const ctx = { scriptsRoot: scriptsRoot(), defaultTimezone: "Asia/Seoul" };
			const script = flagScript();
			const base = { name: "n", trigger: { kind: "script", command: [script], intervalMs: MINUTE }, instruction: "x" };
			const spec = parseMonitorSpec(base, ctx);
			expect(spec.trigger).toMatchObject({ fire: "edge", once: false });
			const every = parseMonitorSpec({ ...base, trigger: { ...base.trigger, fire: "every", once: true } }, ctx);
			expect(mergeMonitorSpec(every, { trigger: { intervalMs: 120_000 } }, ctx).trigger).toMatchObject({
				fire: "every",
				once: true,
				intervalMs: 120_000,
			});
			expect(() => parseMonitorSpec({ ...base, trigger: { ...base.trigger, fire: "always" } }, ctx)).toThrow(
				MonitorSpecError,
			);
			expect(() => parseMonitorSpec({ ...base, trigger: { ...base.trigger, once: "yes" } }, ctx)).toThrow(
				MonitorSpecError,
			);
		});
	});

	describe("monitors: spec validation", () => {
		const ctx = () => ({ scriptsRoot: scriptsRoot(), defaultTimezone: "Asia/Seoul" });
		const base = { name: "n", trigger: { kind: "cron", schedule: "0 9 * * *" }, instruction: "x" };

		test("defaults: queue overlap, enabled, Asia/Seoul", () => {
			const spec = parseMonitorSpec({ ...base, instruction: "do it" }, ctx());
			expect(spec).toEqual({
				name: "n",
				trigger: { kind: "cron", schedule: "0 9 * * *", timezone: "Asia/Seoul" },
				instruction: "do it",
				overlap: "queue",
				enabled: true,
			});
		});

		test("names with NUL or other control characters are rejected (qa-l 89)", () => {
			for (const name of ["n\u0000tail", "a\nb", "a\u007fb"]) {
				expect(() => parseMonitorSpec({ ...base, name }, ctx())).toThrow(MonitorSpecError);
			}
			expect(() => mergeMonitorSpec(undefined, { ...base, name: "n\u0000x" }, ctx())).toThrow(MonitorSpecError);
		});

		test("trigger.at rejects a time the calendar does not have instead of normalizing it (qa-l 48)", () => {
			const base = { name: "n", instruction: "x" };
			for (const at of [
				"2026-02-30T10:00:00",
				"2026-13-01T00:00:00",
				"2026-01-01T25:00",
				"2026-01-01T10:70",
				"2026-01-01T10:00:61",
				"2026-04-31 08:00",
			]) {
				expect(() => parseMonitorSpec({ ...base, trigger: { kind: "at", at } }, ctx())).toThrow(MonitorSpecError);
			}
			const ok = parseMonitorSpec({ ...base, trigger: { kind: "at", at: "2028-02-29T23:59:59" } }, ctx());
			expect(ok.trigger.kind).toBe("at");
		});

		test("rejects an instruction over 4000 characters, a bad overlap and unknown keys", () => {
			expect(() => parseMonitorSpec({ ...base, instruction: "x".repeat(4001) }, ctx())).toThrow(MonitorSpecError);
			expect(parseMonitorSpec({ ...base, instruction: "x".repeat(4000) }, ctx()).instruction).toHaveLength(4000);
			expect(() => parseMonitorSpec({ ...base, overlap: "later" }, ctx())).toThrow(MonitorSpecError);
			expect(() => parseMonitorSpec({ ...base, extra: 1 }, ctx())).toThrow(MonitorSpecError);
		});

		test("channel: valid ids kept, malformed rejected, update keeps or clears it", () => {
			expect(parseMonitorSpec({ ...base, channel: CHANNEL_A }, ctx()).channel).toBe(CHANNEL_A);
			expect("channel" in parseMonitorSpec(base, ctx())).toBe(false);
			for (const bad of [
				"",
				"C0123456789",
				"G0123456789",
				"3000000000000002",
				"3000000000000000000002",
				`${CHANNEL_A} `,
				5,
				true,
			]) {
				expect(() => parseMonitorSpec({ ...base, channel: bad }, ctx())).toThrow(MonitorSpecError);
			}
			expect(() => parseMonitorSpec({ ...base, chanel: CHANNEL_A }, ctx())).toThrow(MonitorSpecError);
			const current = parseMonitorSpec({ ...base, channel: CHANNEL_A }, ctx());
			expect(mergeMonitorSpec(current, { name: "m" }, ctx()).channel).toBe(CHANNEL_A);
			expect("channel" in mergeMonitorSpec(current, { channel: null }, ctx())).toBe(false);
		});

		test("copyChannel: valid ids kept, malformed rejected, update keeps or clears it", () => {
			expect(parseMonitorSpec({ ...base, copyChannel: CHANNEL_A }, ctx()).copyChannel).toBe(CHANNEL_A);
			expect("copyChannel" in parseMonitorSpec(base, ctx())).toBe(false);
			for (const bad of ["", "C0123456789", "3000000000000002", `${CHANNEL_A}x`, 5, true]) {
				expect(() => parseMonitorSpec({ ...base, copyChannel: bad }, ctx())).toThrow(MonitorSpecError);
			}
			const current = parseMonitorSpec({ ...base, copyChannel: CHANNEL_A }, ctx());
			expect(mergeMonitorSpec(current, { name: "m" }, ctx()).copyChannel).toBe(CHANNEL_A);
			expect("copyChannel" in mergeMonitorSpec(current, { copyChannel: null }, ctx())).toBe(false);
		});

		test("model/thinking: valid pins kept, malformed rejected, update keeps or clears them", () => {
			const pinned = parseMonitorSpec({ ...base, model: "anthropic/claude-opus-5-5", thinking: "max" }, ctx());
			expect(pinned.model).toBe("anthropic/claude-opus-5-5");
			expect(pinned.thinking).toBe("max");
			const plain = parseMonitorSpec(base, ctx());
			expect("model" in plain || "thinking" in plain).toBe(false);
			for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
				expect(parseMonitorSpec({ ...base, thinking: level }, ctx()).thinking).toBe(level);
			}
			for (const bad of ["", "opus", "/x", "a/", "a/b c", " a/b", "a/b\n", 5, true]) {
				expect(() => parseMonitorSpec({ ...base, model: bad }, ctx())).toThrow(MonitorSpecError);
			}
			for (const bad of ["", "MAX", "ultra", 3, true]) {
				expect(() => parseMonitorSpec({ ...base, thinking: bad }, ctx())).toThrow(MonitorSpecError);
			}
			expect(() => parseMonitorSpec({ ...base, modle: "a/b" }, ctx())).toThrow(MonitorSpecError);
			const kept = mergeMonitorSpec(pinned, { name: "m" }, ctx());
			expect([kept.model, kept.thinking]).toEqual(["anthropic/claude-opus-5-5", "max"]);
			const half = mergeMonitorSpec(pinned, { thinking: null }, ctx());
			expect(half.model).toBe("anthropic/claude-opus-5-5");
			expect("thinking" in half).toBe(false);
			const cleared = mergeMonitorSpec(pinned, { model: null, thinking: null }, ctx());
			expect("model" in cleared || "thinking" in cleared).toBe(false);
		});

		test("script interval below 60 seconds is rejected", () => {
			const script = writeScript("s.sh", "#!/bin/sh\nexit 0\n");
			const spec = (intervalMs: number) => ({
				name: "n",
				trigger: { kind: "script", command: [script], intervalMs },
				instruction: "x",
			});
			expect(() => parseMonitorSpec(spec(59_999), ctx())).toThrow(MonitorSpecError);
			expect(parseMonitorSpec(spec(60_000), ctx()).trigger).toMatchObject({ kind: "script", intervalMs: 60_000 });
		});

		test("an at time without an offset is read in Asia/Seoul", () => {
			const spec = parseMonitorSpec(
				{ name: "n", trigger: { kind: "at", at: "2026-06-01T09:00:00" }, instruction: "x" },
				ctx(),
			);
			expect(spec.trigger).toEqual({ kind: "at", at: "2026-06-01T00:00:00.000Z" });
		});
	});

	describe("monitors: rows of a removed trigger kind", () => {
		const wasKinds = ["webhook", "watcher", "fswatch"] as const;

		test("a stored webhook, watcher or fswatch row is unsupported: no next fire, no event on any tick, described as 지원 안 함", async () => {
			const ids = wasKinds.map((kind) => {
				const row = cronMonitor("* * * * *", { name: kind });
				const trigger =
					kind === "webhook" ? { kind, id: "old-id", token: "old-token" } : { kind, root: dir, debounceMs: 100 };
				rawRun("UPDATE monitors SET trigger_json = ? WHERE id = ?", JSON.stringify(trigger), row.id);
				return row.id;
			});
			for (const [index, was] of wasKinds.entries()) {
				const row = store.monitors.getMonitor(ids[index] as string);
				if (row === undefined) throw new Error("monitor gone");
				expect(row.trigger).toEqual({ kind: "unsupported", was });
				expect(nextFireOf(row)).toBeNull();
				expect(describeMonitorTrigger(row, (at) => at)).toBe(`지원 안 함 (${was})`);
			}
			for (let i = 0; i < 3; i++) {
				clock.advance(HOUR);
				const summary = await run();
				expect(summary).toMatchObject({ claimed: 0, skippedOverlap: 0, skippedCatchUp: 0, skippedFrozen: 0 });
			}
			expect(store.monitors.listEvents()).toHaveLength(0);
			expect(prompts()).toHaveLength(0);
		});

		test("a spec naming the removed kinds is rejected", () => {
			const ctx = { scriptsRoot: scriptsRoot(), defaultTimezone: "Asia/Seoul" };
			for (const kind of wasKinds) {
				expect(() => parseMonitorSpec({ name: "n", trigger: { kind }, instruction: "x" }, ctx)).toThrow(
					'trigger.kind must be "cron", "at" or "script"',
				);
			}
		});
	});

	describe("monitors: event retention (gc)", () => {
		const DAY = 24 * HOUR;
		const FINAL = ["delivered", "failed_no_retry", "skipped", "no_report"];
		const OPEN = ["admitted", "dispatched", "authored", "failed"];
		let home: string;

		beforeEach(() => {
			home = mkdtempSync(join(tmpdir(), "jabbu-monitor-gc-"));
			openStore({ path: join(home, "jabbu.db"), clock: new FakeClock(T0), redact }).close();
			const db = new Database(join(home, "jabbu.db"), { strict: true });
			db.run(
				"INSERT INTO monitors (id, name, trigger_json, instruction, cursor_at, created_at, updated_at) VALUES ('m1', 'm', '{}', 'x', 0, 0, 0)",
			);
			const insert = db.query(
				"INSERT INTO monitor_events (monitor_id, slot_at, stage, created_at, updated_at) VALUES ('m1', 0, ?, 0, ?)",
			);
			for (const stage of [...FINAL, ...OPEN]) insert.run(stage, T0 - 91 * DAY);
			for (const stage of FINAL) insert.run(stage, T0 - 89 * DAY);
			db.close();
		});
		afterEach(() => rmSync(home, { recursive: true, force: true }));

		function stages(): string[] {
			const db = new Database(join(home, "jabbu.db"), { readonly: true });
			try {
				return (
					db.query("SELECT stage, updated_at FROM monitor_events ORDER BY event_id").all() as Array<{
						stage: string;
						updated_at: number;
					}>
				).map((row) => `${row.stage}@${Math.round((T0 - row.updated_at) / DAY)}`);
			} finally {
				db.close();
			}
		}

		test(`final stages older than ${LEDGER_RETENTION_DAYS} days go; open stages and younger events stay`, () => {
			const result = gcSessions({ homeDir: home, retentionDays: 30, now: T0 });
			expect(result.ledgerRemoved.monitorEvents).toBe(4);
			expect(stages()).toEqual([...OPEN.map((stage) => `${stage}@91`), ...FINAL.map((stage) => `${stage}@89`)]);
		});

		test("dry-run counts them and deletes nothing", () => {
			expect(gcSessions({ homeDir: home, retentionDays: 30, now: T0, dryRun: true }).ledgerRemoved.monitorEvents).toBe(
				4,
			);
			expect(stages()).toHaveLength(12);
		});
	});
});

// A recurring cron monitor with nowhere to report to (no channel, no owner home yet) must not queue an
// admitted backlog that replays every stale fire once the owner writes: its due slots are recorded as skipped
// instead, and the monitor fires again at its next slot once routable. One-shot `at` monitors still wait
// (AC-A3 in test/owner-home.test.ts); only the recurring path skips.
describe("monitors-unroutable", () => {
	const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
	const MINUTE = 60_000;

	let rig: MonitorRig;
	// No owner home: no DM origin, no inbound row, no `!home` — `ownerHome()` is undefined.
	beforeEach(() => {
		rig = makeMonitorRig("jabbu-monitors-unroutable-", T0);
	});
	afterEach(() => rig.cleanup());

	const unroutableSkipped = (): string[] => rig.logLines.filter((line) => line.includes("reason=unroutable"));

	describe("monitors: unroutable recurring monitor", () => {
		test("due cron slots are skipped, not queued, while there is nowhere to report to", async () => {
			const { store, clock, scheduler } = rig;
			const monitor = store.monitors.addMonitor({
				name: "watch",
				trigger: { kind: "cron", schedule: "* * * * *", timezone: "UTC" },
				instruction: "check the thing",
				overlap: "queue",
				enabled: true,
			});
			clock.advance(3 * MINUTE);
			const first = await scheduler.tick();
			await scheduler.idle();
			expect(first.claimed).toBe(0);
			expect(first.skippedCatchUp).toBe(3);
			expect(first.dispatched).toBe(0);
			expect(store.monitors.listEvents()).toEqual([]);
			expect(store.monitors.listSlots(monitor.id).filter((slot) => slot.reason === "unroutable")).toHaveLength(3);
			expect(store.monitors.getMonitor(monitor.id)?.cursorAt).toBe(clock.now());
			expect(unroutableSkipped()).toHaveLength(1);
			expect(rig.logLines.filter((line) => line.includes("event=owner_notice_unroutable"))).toEqual([]);

			// A second tick keeps skipping without warning again.
			clock.advance(MINUTE);
			const second = await scheduler.tick();
			await scheduler.idle();
			expect(second.claimed).toBe(0);
			expect(second.skippedCatchUp).toBe(1);
			expect(store.monitors.listEvents()).toEqual([]);
			expect(unroutableSkipped()).toHaveLength(1);

			// Once the owner has a home, the next slot claims and dispatches; the skipped slots never replay.
			store.setOwnerHome({ platform: "discord", conversationId: "123456789012345678" }); // gitleaks:allow (fake snowflake)
			clock.advance(MINUTE);
			const third = await scheduler.tick();
			await scheduler.idle();
			expect(third.claimed).toBe(1);
			expect(third.dispatched).toBe(1);
			expect(store.monitors.listEvents()).toHaveLength(1);
		});

		test("a channelled cron monitor still claims while there is no owner home", async () => {
			const { store, clock, scheduler } = rig;
			const monitor = store.monitors.addMonitor({
				name: "watch",
				trigger: { kind: "cron", schedule: "* * * * *", timezone: "UTC" },
				instruction: "check the thing",
				overlap: "queue",
				enabled: true,
				channel: "300000000000000002",
			});
			clock.advance(MINUTE);
			const summary = await scheduler.tick();
			await scheduler.idle();
			expect(summary.claimed).toBe(1);
			expect(store.monitors.listEvents().map((event) => event.stage)).toEqual(["dispatched"]);
			expect(store.monitors.listSlots(monitor.id).filter((slot) => slot.reason === "unroutable")).toEqual([]);
			expect(unroutableSkipped()).toEqual([]);
		});

		test("an admitted event warns once no matter how many ticks pass while it stays unroutable", async () => {
			const { store, clock, scheduler } = rig;
			// A one-shot waits (unlike a recurring monitor, its slot is not skipped as unroutable), so its
			// admitted event sits in the dispatch pass tick after tick — and the warn-once prune sweep runs
			// on every pass. The entry must survive while the event still owes a dispatch.
			store.monitors.addMonitor({
				name: "once",
				trigger: { kind: "at", at: new Date(T0 + MINUTE).toISOString() },
				instruction: "do it",
				overlap: "queue",
				enabled: true,
			});
			clock.advance(MINUTE);
			for (let i = 0; i < 3; i++) {
				const summary = await scheduler.tick();
				await scheduler.idle();
				expect(summary.claimed).toBe(i === 0 ? 1 : 0);
				expect(summary.dispatched).toBe(0);
			}
			expect(store.monitors.listEvents().map((event) => event.stage)).toEqual(["admitted"]);
			expect(rig.logLines.filter((line) => line.includes("event=owner_notice_unroutable"))).toHaveLength(1);
		});
	});
});

// A monitor turn whose send parked `uncertain` (the timeout path: the prompt reached the ledger but its outcome
// never came back) must not head-block its monitor forever: `start()` fails the event, without a retry when no
// session record proves the turn ran no tool, so the next event can dispatch. The row itself stays `uncertain` — the
// send may already have reached the omp child. A row `discarded` before the restart (e.g. the boot tool-free
// closure) will never run, so its event takes the retry path instead of staying `dispatched` forever.
describe("monitors-uncertain-restart", () => {
	const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
	const MINUTE = 60_000;

	let rig: MonitorRig;
	beforeEach(() => {
		rig = makeMonitorRig("jabbu-monitors-uncertain-restart-", T0);
	});
	afterEach(() => rig.cleanup());

	describe("monitors: restart fails a dispatched event whose inbound row parked uncertain or was discarded", () => {
		test.each([
			{
				name: "the stuck head without a session record ends without a retry and the next event dispatches",
				discard: false,
				// The row only parked `uncertain`; nothing is requeued because the event's inbound row exists.
				finalState: "uncertain",
				headStage: "failed_no_retry",
			},
			{
				name: "a row discarded before restart is retried instead of staying dispatched",
				discard: true,
				// The boot tool-free closure discarded the row after it parked `uncertain`.
				finalState: "discarded",
				headStage: "failed",
			},
		] as const)("$name", async ({ discard, finalState, headStage }) => {
			const { store, clock } = rig;
			const monitor = store.monitors.addMonitor({
				name: "brief",
				trigger: { kind: "at", at: new Date(T0 + MINUTE).toISOString() },
				instruction: "do it",
				overlap: "queue",
				enabled: true,
			});
			store.setOwnerHome({ platform: "discord", conversationId: "123456789012345678" }); // gitleaks:allow (fake snowflake)
			const first = store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 });
			const second = store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 + MINUTE });
			expect(first.status).toBe("admitted");
			expect(second.status).toBe("admitted");
			if (first.status !== "admitted" || second.status !== "admitted") throw new Error("setup: slots not admitted");
			// The turn dispatched and its send was cut off mid-flight: the inbound row parked `uncertain`.
			const inboundId = `monitor:${monitor.id}:${first.event.eventId}:1`;
			store.ensureOrigin(monitorOrigin(monitor.id), "sess/test");
			store.recordInbound({ originKey: monitorOrigin(monitor.id), platformMessageId: inboundId, textRef: "prompt" });
			expect(store.monitors.markDispatched(first.event.eventId, inboundId)).toBe(true);
			store.markUncertain(inboundId, "send_interrupted");
			if (discard) store.discard(inboundId);
			expect(store.getInbound(inboundId)?.state).toBe(finalState);

			// Restart: a fresh scheduler on the same store. Nothing is requeued: the event's inbound row exists.
			const restarted = rig.makeScheduler({}, false);
			expect(restarted.start()).toBe(0);

			const stages = () => store.monitors.listEvents({ monitorId: monitor.id }).map((event) => event.stage);
			expect(stages()).toEqual([headStage, "admitted"]);
			const failed = store.monitors.listEvents({ monitorId: monitor.id })[0];
			if (failed === undefined) throw new Error("setup: first event missing");
			expect(failed.attempts).toBe(1);
			expect(failed.error).toBe("[turn failed] send_interrupted");
			expect(store.getInbound(inboundId)?.state).toBe(finalState);
			if (headStage === "failed_no_retry") {
				expect((await restarted.tick()).dispatched).toBe(1);
				expect(stages()).toEqual(["failed_no_retry", "dispatched"]);
				return;
			}
			expect(failed.nextAttemptAt).toBe(T0 + 10 * MINUTE);

			// The head is backing off, so nothing dispatches yet.
			expect((await restarted.tick()).dispatched).toBe(0);
			// Past the backoff the retry fires.
			clock.advance(11 * MINUTE);
			expect((await restarted.tick()).dispatched).toBe(1);
			expect(stages()).toEqual(["dispatched", "admitted"]);
			await restarted.idle();
			// Once the retry settles, the next event dispatches.
			expect(store.monitors.settleAnswered(failed.eventId, "report")).toBeDefined();
			expect((await restarted.tick()).dispatched).toBe(1);
			expect(stages()).toEqual(["authored", "dispatched"]);
		});
	});
});

describe("monitors-boundaries", () => {
	const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
	const MINUTE = 60_000;
	const HOUR = 60 * MINUTE;
	let rig: MonitorRig;
	let routed: string[];
	beforeEach(() => {
		rig = makeMonitorRig("jabbu-monitors-boundaries-", T0);
		routed = [];
	});
	afterEach(() => rig.cleanup());

	const OWNER_HOME = { platform: "discord", conversationId: "123456789012345678" } as const; // gitleaks:allow (fake snowflake)
	const atSpec = (name: string) => ({
		name,
		trigger: { kind: "at" as const, at: new Date(T0 + 365 * 24 * HOUR).toISOString() },
		instruction: "do it",
		overlap: "queue" as const,
		enabled: true,
	});
	const rawRun = (sql: string, ...params: string[]) => {
		const db = new Database(join(rig.dir, "jabbu.db"), { strict: true });
		db.run(sql, params);
		db.close();
	};
	/** A dispatched event whose inbound row exists, as the dispatch pass leaves it. */
	function dispatchedEvent(name: string) {
		const { store } = rig;
		const monitor = store.monitors.addMonitor(atSpec(name));
		const event = store.monitors.admitManual(monitor.id, "p");
		const origin = monitorOrigin(monitor.id);
		const inboundId = `monitor:${monitor.id}:${event.eventId}:1`;
		store.ensureOrigin(origin, "sess/test");
		store.recordInbound({ originKey: origin, platformMessageId: inboundId, textRef: "prompt" });
		expect(store.monitors.markDispatched(event.eventId, inboundId)).toBe(true);
		return { monitor, event, origin, inboundId };
	}

	test("a lingering event of an unsupported row is skipped, never routed", async () => {
		const { store } = rig;
		store.setOwnerHome(OWNER_HOME);
		rig.makeScheduler({
			router: {
				mailbox: (originKey) => ({
					resumePending: async () => {
						routed.push(originKey);
					},
				}),
				newEpochIfIdle: async () => false,
			},
		});
		const monitor = store.monitors.addMonitor(atSpec("hook"));
		const event = store.monitors.admitManual(monitor.id, "p");
		rawRun(
			"UPDATE monitors SET trigger_json = ? WHERE id = ?",
			JSON.stringify({ kind: "webhook", id: "x", token: "t" }),
			monitor.id,
		);

		await rig.tick();
		expect(routed).toEqual([]);
		const settled = store.monitors.getEvent(event.eventId);
		expect(settled?.stage).toBe("skipped");
		expect(settled?.error).toBe("unsupported_trigger");
	});

	test("the script check cursor is stored in wall time under a +2h wall jump", async () => {
		const { store, clock } = rig;
		store.setOwnerHome(OWNER_HOME);
		const script = rig.writeScript("quiet.sh", "#!/bin/sh\nexit 1\n");
		const monitor = store.monitors.addMonitor({
			name: "chk",
			trigger: { kind: "script", command: [script], intervalMs: MINUTE },
			instruction: "x",
			overlap: "queue",
			enabled: true,
		});
		const scheduler = rig.makeScheduler();
		await scheduler.tick(); // anchors the jump guard at T0
		await scheduler.idle();
		clock.advance(2 * MINUTE);
		clock.advanceWall(2 * HOUR); // wall steps ahead of the monotonic clock
		await scheduler.tick();
		await scheduler.idle();
		expect(store.monitors.getMonitor(monitor.id)?.cursorAt).toBe(clock.now()); // what other processes compare with their clock
	});

	test("settleFailed outside the scheduler stores next_attempt_at one backoff ahead under a +2h wall jump", async () => {
		const { store, clock } = rig;
		store.setOwnerHome(OWNER_HOME);
		const monitor = store.monitors.addMonitor(atSpec("retry"));
		const event = store.monitors.admitManual(monitor.id, "p");
		expect(store.monitors.dispatchable(clock.now()).length).toBe(1); // anchors the ledger's guard
		expect(store.monitors.markDispatched(event.eventId, `monitor:${monitor.id}:${event.eventId}:1`)).toBe(true);
		clock.advance(MINUTE);
		clock.advanceWall(2 * HOUR);
		const failed = store.failMonitorEvent(event.eventId, "[turn failed] boom");
		expect(failed).toBeUndefined(); // retry path: no terminal notice
		const row = store.monitors.getEvent(event.eventId);
		expect(row?.stage).toBe("failed");
		expect(row?.nextAttemptAt).toBe(clock.now() + 10 * MINUTE);
	});

	test("a normal answer resets check_error_streak to 0", () => {
		const { store } = rig;
		store.setOwnerHome(OWNER_HOME);
		const { monitor, event, origin, inboundId } = dispatchedEvent("streak");
		for (let i = 0; i < 3; i++) store.monitors.recordCheckError(monitor.id, "spawn EACCES");
		expect(store.monitors.getMonitor(monitor.id)?.checkErrorStreak).toBe(3);

		store.markDispatched(inboundId, { opRef: "op-1", entryCursor: null });
		store.recordAnswer({ originKey: origin, opRef: "op-1", threadRef: "x", parts: ["all fine"] });

		expect(store.monitors.getEvent(event.eventId)?.stage).not.toBe("dispatched");
		expect(store.monitors.getMonitor(monitor.id)?.checkErrorStreak).toBe(0);
	});

	test.each(["uncertain", "discarded"] as const)(
		"a dispatched event whose inbound turns %s at runtime is failed by the next dispatch pass",
		async (state) => {
			const { store } = rig;
			store.setOwnerHome(OWNER_HOME);
			const { event, inboundId } = dispatchedEvent("stuck");
			// Runtime transition after start(): nothing but the dispatch pass can notice it.
			if (state === "uncertain") store.markUncertain(inboundId, "send_interrupted");
			else store.discard(inboundId);
			expect(store.monitors.getEvent(event.eventId)?.stage).toBe("dispatched");

			await rig.tick();
			const row = store.monitors.getEvent(event.eventId);
			expect(row?.stage).toBe(state === "uncertain" ? "failed_no_retry" : "failed");
			expect(row?.error).toBe("[turn failed] send_interrupted");
			expect(row?.attempts).toBe(1);
		},
	);

	test.each([
		["auth", "[turn failed] 401 invalid api key — 다시 확인하세요"],
		["model_rejected", "[turn failed] model_not_found: bad/m — 다른 모델로 바꾸세요"],
		["payload_too_large", "[turn failed] 413 Payload Too Large — 첨부를 줄이세요"],
		["request_too_large_429", "[turn failed] 429 Request too large for gpt-4o on TPM — 첨부를 줄이세요"],
		["billing_402", "[turn failed] 402 Payment Required — 결제 확인"],
		["billing_hard_limit", "[turn failed] billing_hard_limit_reached — 결제 확인"],
	] as const)("permanent failure (%s) settles as failed_no_retry on attempt 1 with owner notice", (_label, error) => {
		const { store } = rig;
		store.setOwnerHome(OWNER_HOME);
		const { event } = dispatchedEvent(`perm-${_label}`);

		const notice = store.failMonitorEvent(event.eventId, error);
		expect(notice).toBeDefined();
		const row = store.monitors.getEvent(event.eventId);
		expect(row?.stage).toBe("failed_no_retry");
		expect(row?.attempts).toBe(1);
		expect(row?.nextAttemptAt).toBeNull();
	});

	test("soft-throttle 403 and provider_limit reset hints extend backoff up to 6h cap while keeping floor and max attempts", () => {
		const { store, clock } = rig;
		store.setOwnerHome(OWNER_HOME);

		const failAt = (name: string, error: string, options?: { retry?: boolean; minDelayMs?: number }) => {
			const { event } = dispatchedEvent(name);
			const now = clock.now();
			const notice = store.failMonitorEvent(event.eventId, error, options);
			return { notice, row: store.monitors.getEvent(event.eventId), now };
		};

		const soft403 = failAt("soft403", "[turn failed] HTTP 403 (reset after 2h)");
		expect(soft403.notice).toBeUndefined();
		expect(soft403.row?.stage).toBe("failed");
		expect(soft403.row?.nextAttemptAt).toBe(soft403.now + 2 * HOUR);

		const resets2h30 = failAt("resets-2h30", "[turn failed] agy rate limited (429): Resets in 2h30m");
		expect(resets2h30.row?.stage).toBe("failed");
		expect(resets2h30.row?.nextAttemptAt).toBe(resets2h30.now + 150 * MINUTE);

		const retryMs = failAt("retry-ms", "[turn failed] 429 rate limited retry-after-ms=7200000");
		expect(retryMs.row?.stage).toBe("failed");
		expect(retryMs.row?.nextAttemptAt).toBe(retryMs.now + 2 * HOUR);

		const clamped = failAt("clamped", "[turn failed] 429 usage limit Resets in 3d");
		expect(clamped.row?.stage).toBe("failed");
		expect(clamped.row?.nextAttemptAt).toBe(clamped.now + MONITOR_RESET_BACKOFF_CAP_MS);

		const floored = failAt("floored", "[turn failed] 429 retry-after: 30");
		expect(floored.row?.stage).toBe("failed");
		expect(floored.row?.nextAttemptAt).toBe(floored.now + (RETRY_BACKOFF_MS[0] ?? 0));

		const explicitMin = failAt("explicit-min", "[turn failed] temporary glitch", { minDelayMs: 90 * MINUTE });
		expect(explicitMin.row?.stage).toBe("failed");
		expect(explicitMin.row?.nextAttemptAt).toBe(explicitMin.now + 90 * MINUTE);

		const explicitClamped = failAt("explicit-clamped", "[turn failed] temporary glitch", {
			minDelayMs: 12 * HOUR,
		});
		expect(explicitClamped.row?.stage).toBe("failed");
		expect(explicitClamped.row?.nextAttemptAt).toBe(explicitClamped.now + MONITOR_RESET_BACKOFF_CAP_MS);

		// Attempt 4 still terminates even with a reset hint.
		const finalEv = dispatchedEvent("attempt-4");
		for (let i = 1; i <= 3; i += 1) {
			expect(store.monitors.settleFailed(finalEv.event.eventId, "[turn failed] 429 Resets in 2h")?.terminal).toBe(
				false,
			);
			expect(
				store.monitors.markDispatched(
					finalEv.event.eventId,
					`monitor:${finalEv.monitor.id}:${finalEv.event.eventId}:${i + 1}`,
				),
			).toBe(true);
		}
		const fourth = store.monitors.settleFailed(finalEv.event.eventId, "[turn failed] 429 Resets in 2h");
		expect(fourth?.terminal).toBe(true);
		expect(fourth?.event.stage).toBe("failed_no_retry");
		expect(fourth?.event.nextAttemptAt).toBeNull();
	});
});
