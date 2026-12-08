// `fswatch` monitors through the scheduler with a fake `WatchStarter`, clock and router: debounce, hourly cap, freeze
// (I18), unroutable, slot uniqueness (I20), verbatim (I27), start failures, directory-count bounds. No real waiting.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import {
	WATCH_MAX_ACTIVE,
	WATCH_MAX_DIRS,
	WATCH_MAX_FIRES_PER_HOUR,
	WATCH_RETRY_MS,
	WATCH_START_TIMEOUT_MS,
} from "../src/monitors/fs-watch";
import { scanModifiedSince } from "../src/monitors/fs-watch-restore";
import { type MonitorEventRow, type MonitorRow, monitorOrigin } from "../src/monitors/ledger";
import { MonitorScheduler } from "../src/monitors/scheduler";
import type { WatchStarter } from "../src/monitors/watch-batch";
import type { FreezeState } from "../src/ops/freeze";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";

const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
const HOUR = 3_600_000;
const FROZEN: FreezeState = { since: "2026-06-01T00:00:00.000Z", reason: "test", by: "cli" };

type FakeWatch = { root: string; onChange: (rel: string) => void; onError: (err: unknown) => void; closed: boolean };

let dir: string;
let userHome: string;
let botHome: string;
let proj: string;
let clock: FakeClock;
let store: Store;
let scheduler: MonitorScheduler;
let logLines: string[];
let routed: InboundRecord[];
let watches: FakeWatch[];
let attempts: number;
let failStart: string | undefined;
/** A throw from the router's route(): synchronous, so the dispatch IIFE itself rejects. */
let failRoute: Error | undefined;
let frozen: FreezeState | undefined;
let protectedPaths: string[];
let onOpen: (() => void) | undefined;
let hangRestore: boolean;
let watchStartTimeoutMs: number | undefined;
const protectedPathsOf = mock((): string[] => protectedPaths); // mocked: a test checks it is read on every tick

const starter: WatchStarter = (root, onChange, onError) => {
	attempts += 1;
	if (failStart !== undefined) throw new Error(failStart);
	const watch: FakeWatch = { root, onChange, onError, closed: false };
	watches.push(watch);
	onOpen?.();
	return {
		close() {
			watch.closed = true;
		},
	};
};

function makeScheduler(): MonitorScheduler {
	const log = createLogger({ sink: (line) => logLines.push(line), clock, redact });
	return new MonitorScheduler({
		store,
		router: {
			route: (record) => {
				if (failRoute !== undefined) throw failRoute;
				routed.push(record);
				return Promise.resolve();
			},
			newEpochIfIdle: async () => false,
		},
		clock,
		monoNow: clock.monoNow,
		log,
		scriptsRoot: join(botHome, "scripts"),
		workspaceDir: join(botHome, "workspace"),
		homeDir: botHome,
		frozen: () => frozen,
		watch: {
			userHome,
			protectedPaths: protectedPathsOf,
			starter,
			get startTimeoutMs() {
				return watchStartTimeoutMs;
			},
			restoreScan: async (root, sinceMs, protectedPaths) =>
				hangRestore
					? new Promise<{ paths: string[]; capped: boolean }>(() => {})
					: scanModifiedSince(root, sinceMs, protectedPaths),
		},
	});
}

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-fswatch-")));
	userHome = join(dir, "user");
	botHome = join(userHome, "bot");
	proj = join(userHome, "proj");
	for (const path of [join(botHome, "scripts"), join(botHome, "workspace"), proj]) mkdirSync(path, { recursive: true });
	clock = new FakeClock(T0, 0);
	logLines = [];
	routed = [];
	watches = [];
	attempts = 0;
	failStart = undefined;
	failRoute = undefined;
	frozen = undefined;
	onOpen = undefined;
	hangRestore = false;
	watchStartTimeoutMs = undefined;
	protectedPaths = [join(botHome, "secrets")];
	store = openStore({ timezone: "Asia/Seoul", path: join(botHome, "jabbu.db"), clock, redact });
	scheduler = makeScheduler();
	scheduler.start();
});

afterEach(async () => {
	scheduler.stop();
	await scheduler.idle();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

const run = async () => {
	const summary = await scheduler.tick();
	await scheduler.idle();
	return summary;
};
const events = (id: string): MonitorEventRow[] => store.monitors.listEvents({ monitorId: id });
const row = (id: string): MonitorRow | undefined => store.monitors.getMonitor(id);
const notices = (id: string) => store.listDeliveries({ originKey: monitorOrigin(id) });
const logged = (event: string): string[] => logLines.filter((line) => line.includes(`event=${event}`));
/** Reports `paths` on the first watch, lets the debounce pass and ticks. */
const change = async (...paths: string[]) => {
	for (const path of paths) watches[0]?.onChange(path);
	clock.advance(1000);
	return run();
};
const spec = (root: string, name: string, debounceMs = 1000, overlap: "queue" | "skip" = "queue") => ({
	name,
	trigger: { kind: "fswatch" as const, root, debounceMs },
	instruction: "look at the changes",
	overlap,
	enabled: true,
});

function addWatch(
	options: { root?: string; name?: string; owner?: boolean; deliver?: "verbatim"; overlap?: "queue" | "skip" } = {},
): MonitorRow {
	if (options.owner !== false) store.ensureOrigin("discord/dm/200000000000000001", "sess/owner-dm");
	return store.monitors.addMonitor({
		...spec(options.root ?? proj, options.name ?? "watch", 1000, options.overlap ?? "queue"),
		...(options.deliver === undefined ? {} : { deliver: options.deliver }),
	});
}

const start = async (options: Parameters<typeof addWatch>[0] = {}) => {
	const monitor = addWatch(options);
	await run();
	return monitor;
};

function mkdirs(parent: string, count: number): void {
	mkdirSync(parent, { recursive: true });
	for (let i = 0; i < count; i++) mkdirSync(join(parent, `d${i}`));
}

function setMtime(path: string, ms: number): void {
	const sec = ms / 1000;
	utimesSync(path, sec, sec);
}

describe("fswatch monitor: events", () => {
	test("a change becomes one admitted event with relative paths once the debounce passed; later changes are the next event", async () => {
		const monitor = await start();
		watches[0]?.onChange("a/b.txt");
		clock.advance(999);
		await run();
		expect(events(monitor.id)).toEqual([]);
		clock.advance(1);
		expect((await run()).claimed).toBe(1);
		expect(events(monitor.id).map((e) => [e.stage === "skipped", e.payload])).toEqual([[false, "a/b.txt"]]);
		expect(routed.map((record) => record.text)).toEqual([expect.stringContaining("a/b.txt")]);
		await change("c.txt");
		expect(events(monitor.id).map((e) => e.payload)).toEqual(["a/b.txt", "c.txt"]);
		clock.advance(HOUR / 10); // nothing changed since: no more events
		await run();
		expect(events(monitor.id)).toHaveLength(2);
	});

	test("changes under .git, node_modules and protected paths never reach the payload", async () => {
		const monitor = addWatch();
		protectedPaths = [join(proj, "vault")];
		await run();
		await change(".git/HEAD", "x/node_modules/y.js", "vault/token.txt", "keep.txt");
		expect(events(monitor.id).map((e) => e.payload)).toEqual(["keep.txt"]);
	});

	test("a path protected while the watch runs (a config reload) is dropped from the next batch without a restart", async () => {
		const monitor = await start();
		const reads = protectedPathsOf.mock.calls.length;
		protectedPaths = [...protectedPaths, join(proj, "vault")];
		await run(); // nothing to deliver: the list is read again and the watch stays open
		expect([protectedPathsOf.mock.calls.length > reads, watches.length]).toEqual([true, 1]);
		await change("vault/token.txt", "keep.txt");
		expect(events(monitor.id).map((e) => e.payload)).toEqual(["keep.txt"]);
	});

	test("I20: fires in the same millisecond get distinct slots, and a taken slot keeps the payload for the next tick", async () => {
		const monitor = await start();
		watches[0]?.onChange("one");
		clock.advanceMono(1000); // the wall clock stands still
		await run();
		watches[0]?.onChange("two");
		clock.advanceMono(1000);
		await run();
		expect(events(monitor.id).map((e) => e.slotAt)).toEqual([T0, T0 + 1]);
		// Someone else took the slot the next fire would use: duplicate, nothing is lost, the next tick claims it.
		store.monitors.recordSkippedSlot(monitor.id, T0 + 2, "taken");
		watches[0]?.onChange("three");
		clock.advanceMono(1000);
		await run();
		expect(events(monitor.id)).toHaveLength(2);
		await run();
		const all = events(monitor.id);
		expect(all.map((e) => e.payload)).toEqual(["one", "two", "three"]);
		expect(new Set(all.map((e) => e.slotAt)).size).toBe(3);
	});

	test("more than 6 fires an hour are held and merged into one fire when the oldest leaves the window", async () => {
		const monitor = await start();
		const firstFire = clock.monoNow() + 1000; // the first change fires one debounce later
		for (let i = 0; i < WATCH_MAX_FIRES_PER_HOUR; i++) await change(`f${i}`);
		await change("f6");
		await change("f7");
		await run();
		expect(events(monitor.id)).toHaveLength(WATCH_MAX_FIRES_PER_HOUR);
		expect(logged("monitor_watch_throttled")).toHaveLength(1);
		clock.advance(firstFire + HOUR - 1 - clock.monoNow()); // one ms before the oldest fire leaves
		await run();
		expect(events(monitor.id)).toHaveLength(WATCH_MAX_FIRES_PER_HOUR);
		clock.advance(1);
		await run();
		const all = events(monitor.id);
		expect([all.length, all.at(-1)?.payload]).toEqual([WATCH_MAX_FIRES_PER_HOUR + 1, "f6\nf7"]);
		expect(logged("monitor_watch_throttled")).toHaveLength(1);
	});

	test("AC-3: a frozen skip inside the throttle window does not log the throttle a second time", async () => {
		const monitor = await start();
		for (let i = 0; i <= WATCH_MAX_FIRES_PER_HOUR; i++) await change(`f${i}`); // the 7th batch is held
		expect(logged("monitor_watch_throttled")).toHaveLength(1);
		frozen = FROZEN;
		expect((await run()).skippedFrozen).toBe(1); // the held batch is recorded as a frozen skip (I18)
		frozen = undefined;
		await change("f7");
		expect(events(monitor.id)).toHaveLength(WATCH_MAX_FIRES_PER_HOUR + 1);
		expect(logged("monitor_watch_throttled")).toHaveLength(1);
	});

	test("I18: a quiet batch while frozen is one frozen skipped event and is not revived after the freeze", async () => {
		const monitor = await start();
		frozen = FROZEN;
		expect((await change("a")).skippedFrozen).toBe(1);
		expect(events(monitor.id).map((e) => [e.stage, e.payload])).toEqual([["skipped", "frozen\na"]]);
		frozen = undefined;
		clock.advance(HOUR);
		await run();
		expect([events(monitor.id).length, routed.length]).toEqual([1, 0]);
	});

	test("without a channel or an owner home the batch is recorded as an unroutable skipped event", async () => {
		const monitor = await start({ owner: false });
		expect((await change("a")).skippedCatchUp).toBe(1);
		expect(events(monitor.id).map((e) => [e.stage, e.payload])).toEqual([["skipped", "unroutable\na"]]);
		expect(routed).toEqual([]);
	});

	test("overlap skip: a skipped fire keeps its paths verbatim and does not spend the hourly cap", async () => {
		const monitor = await start({ overlap: "skip" });
		// An owed predecessor: the next fire is skipped by overlap, not admitted.
		const head = store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 });
		expect(head.status).toBe("admitted");
		expect((await change("a.txt")).skippedOverlap).toBe(1);
		expect(events(monitor.id).map((e) => [e.stage, e.payload])).toEqual([
			["dispatched", null],
			["skipped", "a.txt"],
		]);
		// The predecessor failed, so the held payload fires on the next tick, byte-identical.
		if (head.status !== "admitted") return;
		store.failMonitorEvent(head.event.eventId, "[turn failed] route_error: boom");
		expect((await run()).claimed).toBe(1);
		expect(
			events(monitor.id)
				.filter((e) => typeof e.payload === "string")
				.map((e) => e.payload),
		).toEqual(["a.txt", "a.txt"]);
		// Five more fires reach the cap of 6; the skipped attempt above did not spend one of them.
		for (let i = 0; i < 5; i++) await change(`f${i}`);
		expect(
			events(monitor.id)
				.filter((e) => typeof e.payload === "string")
				.map((e) => e.payload),
		).toEqual(["a.txt", "a.txt", "f0", "f1", "f2", "f3", "f4"]);
		await change("held");
		expect(events(monitor.id).filter((e) => typeof e.payload === "string")).toHaveLength(7);
		expect(logged("monitor_watch_throttled")).toHaveLength(1);
	});

	test("the hourly cap survives a scheduler restart: fires from before the restart still count", async () => {
		const monitor = await start();
		for (let i = 0; i < WATCH_MAX_FIRES_PER_HOUR; i++) await change(`f${i}`);
		expect(events(monitor.id)).toHaveLength(WATCH_MAX_FIRES_PER_HOUR);
		// A daemon restart rebuilds the WatchSet: the new entry seeds its fires from the ledger.
		scheduler.stop();
		await scheduler.idle();
		scheduler = makeScheduler();
		scheduler.start();
		await run(); // the fresh watch opens
		watches.at(-1)?.onChange("g");
		clock.advance(1000);
		await run();
		expect(events(monitor.id)).toHaveLength(WATCH_MAX_FIRES_PER_HOUR);
		expect(logged("monitor_watch_throttled")).toHaveLength(1);
		// Once the oldest fire leaves the hour, the held change fires.
		clock.advance(HOUR - 6000);
		await run();
		const all = events(monitor.id);
		expect([all.length, all.at(-1)?.payload]).toEqual([WATCH_MAX_FIRES_PER_HOUR + 1, "g"]);
		expect(logged("monitor_watch_throttled")).toHaveLength(1);
	});

	test("maxSlotAt returns the greatest claimed slot, and 0 with no slots", () => {
		const monitor = addWatch();
		expect(store.monitors.maxSlotAt(monitor.id)).toBe(0);
		store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 + 5000 });
		store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 + 1000 });
		store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 + 3000 });
		expect(store.monitors.maxSlotAt(monitor.id)).toBe(T0 + 5000);
	});

	test("I27: a verbatim fswatch monitor posts the path list without a turn", async () => {
		const monitor = await start({ deliver: "verbatim", name: "relay" });
		await change("x/y.txt");
		expect(routed).toEqual([]);
		expect(notices(monitor.id).map((n) => n.body)).toEqual(["⏰ relay\nx/y.txt"]);
		expect(events(monitor.id).map((e) => [e.stage, e.answer])).toEqual([["authored", "x/y.txt"]]);
	});
});

describe("fswatch monitor: lifecycle", () => {
	test("disabling, removing, editing the trigger and stop() close the watch and nothing is claimed after", async () => {
		const other = join(userHome, "other");
		mkdirSync(other);
		const cases: Array<[string, (monitor: MonitorRow) => void]> = [
			["disabled", (monitor) => store.monitors.setEnabled(monitor.id, false)],
			["removed", (monitor) => void store.monitors.removeMonitor(monitor.id)],
			["edited", (monitor) => store.monitors.updateMonitor(monitor.id, spec(other, monitor.name))],
			["stopped", () => scheduler.stop()],
		];
		for (const [name, mutate] of cases) {
			const monitor = await start({ name });
			const watch = watches.at(-1) as FakeWatch;
			watch.onChange("x");
			mutate(monitor);
			await run();
			expect([name, watch.closed]).toEqual([name, true]);
			watch.onChange("late");
			clock.advance(1000);
			await run();
			expect([name, events(monitor.id)]).toEqual([name, []]);
		}
		expect(watches.some((watch) => watch.root === other)).toBe(true); // the edited trigger got a fresh watch
	});

	test("a start failure records the streak, alerts at 3, retries only after 60 s of monotonic time and clears on success", async () => {
		failStart = "no inotify";
		const monitor = await start();
		expect([row(monitor.id)?.checkErrorStreak, attempts]).toEqual([1, 1]);
		clock.advanceMono(WATCH_RETRY_MS - 1);
		clock.advanceWall(2 * WATCH_RETRY_MS); // a wall clock jump does not shorten the backoff
		await run();
		expect(attempts).toBe(1);
		clock.advanceMono(1);
		await run();
		expect([row(monitor.id)?.checkErrorStreak, attempts]).toEqual([2, 2]);
		expect(notices(monitor.id)).toHaveLength(0);
		clock.advanceMono(WATCH_RETRY_MS);
		await run();
		expect([row(monitor.id)?.checkErrorStreak, notices(monitor.id).length]).toEqual([3, 1]);
		expect(notices(monitor.id)[0]?.body).toContain("3번 연속");
		expect(logged("monitor_watch_error")).toHaveLength(1); // the same message is logged once
		failStart = undefined;
		clock.advanceMono(WATCH_RETRY_MS);
		await run();
		expect(watches).toHaveLength(1);
		expect([row(monitor.id)?.checkErrorStreak, row(monitor.id)?.lastCheckError]).toEqual([0, null]);
	});

	test("a store failure inside the watch-start error path is logged and the watch still retries (r66 F1)", async () => {
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown): void => {
			rejections.push(reason);
		};
		process.on("unhandledRejection", onRejection);
		try {
			// The ledger write in #fail throws (SQLITE_BUSY past busy_timeout, SQLITE_FULL, a closed DB).
			const throwing = new Proxy(store.monitors, {
				get(target, prop) {
					if (prop === "recordCheckError")
						return () => {
							throw new Error("SQLITE_BUSY: database is locked");
						};
					const value = Reflect.get(target, prop);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			scheduler.stop();
			await scheduler.idle();
			Object.assign(store, { monitors: throwing });
			scheduler = makeScheduler();
			scheduler.start();
			failStart = "no inotify";
			const monitor = addWatch();
			await run();
			expect(rejections).toEqual([]);
			expect(logged("monitor_watch_error")).toHaveLength(1);
			expect(logged("monitor_watch_store_failed")).toHaveLength(1);
			expect(logged("monitor_tracked_failed")).toHaveLength(0); // the #fail guard absorbed it, not the #track catch
			expect(row(monitor.id)?.checkErrorStreak).toBe(0); // the streak write itself is what failed
			// The 60 s retry still stands: the next start is attempted once the backoff passes.
			clock.advanceMono(WATCH_RETRY_MS);
			await run();
			expect(attempts).toBe(2);
			expect(rejections).toEqual([]);
		} finally {
			process.off("unhandledRejection", onRejection);
		}
	});

	test("a synchronous throw from the dispatch routing is logged by #track, not an unhandled rejection (r66 F1)", async () => {
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown): void => {
			rejections.push(reason);
		};
		process.on("unhandledRejection", onRejection);
		try {
			failRoute = new Error("router down");
			const monitor = await start();
			await change("a.txt");
			expect(routed).toEqual([]); // the route threw before the record was taken
			expect(rejections).toEqual([]);
			expect(logged("monitor_tracked_failed")).toHaveLength(1);
			expect(events(monitor.id).map((event) => event.stage)).toEqual(["dispatched"]); // kept for the next boot
		} finally {
			process.off("unhandledRejection", onRejection);
		}
	});

	test("a runtime watcher error stops the watch and it restarts after 60 s", async () => {
		const monitor = await start();
		watches[0]?.onError(new Error("EMFILE"));
		expect(watches[0]?.closed).toBe(true);
		const { checkErrorStreak, lastCheckError } = row(monitor.id) as MonitorRow;
		expect([checkErrorStreak, lastCheckError]).toEqual([1, expect.stringContaining("EMFILE")]);
		await run();
		expect(watches).toHaveLength(1);
		clock.advance(WATCH_RETRY_MS);
		await run();
		expect([watches.length, row(monitor.id)?.checkErrorStreak]).toEqual([2, 0]);
	});

	test("a hung start times out, records the error and retries after 60 s", async () => {
		expect(WATCH_START_TIMEOUT_MS).toBe(30_000);
		watchStartTimeoutMs = 25; // the test's start may only take 25 ms: the scan never resolves
		hangRestore = true;
		const monitor = addWatch();
		await run();
		// The starter ran, but the scan hung: the timeout took the #fail path and closed the half-open handle.
		expect(watches).toHaveLength(1);
		expect(watches[0]?.closed).toBe(true);
		expect([row(monitor.id)?.checkErrorStreak, row(monitor.id)?.lastCheckError]).toEqual([
			1,
			expect.stringContaining("timed out"),
		]);
		// The backoff holds while the scan is still hung.
		clock.advanceMono(WATCH_RETRY_MS - 1);
		await run();
		expect(watches).toHaveLength(1);
		// The scan recovers: the retry starts the watch and clears the streak.
		hangRestore = false;
		clock.advanceMono(1);
		await run();
		expect([watches.length, row(monitor.id)?.checkErrorStreak]).toEqual([2, 0]);
	});

	test("a runtime watcher failure re-runs the restore scan on restart: changes from the dead window are not lost", async () => {
		const monitor = await start();
		const dead = join(proj, "dead.txt");
		writeFileSync(dead, "v1");
		setMtime(dead, T0 + 2000);
		watches[0]?.onError(new Error("EMFILE"));
		expect(watches[0]?.closed).toBe(true);
		expect(row(monitor.id)?.checkErrorStreak).toBe(1);
		clock.advance(WATCH_RETRY_MS);
		await run(); // restart: the restore scan runs again and picks up dead.txt
		expect(watches).toHaveLength(2);
		clock.advance(1000); // debounce
		await run();
		expect(events(monitor.id)).toHaveLength(1);
		expect(events(monitor.id)[0]?.payload).toBe("dead.txt");
	});

	test("a deleted or replaced root closes the watch, records an error and restarts later", async () => {
		const monitor = await start();
		rmSync(proj, { recursive: true });
		await run();
		expect([watches[0]?.closed, row(monitor.id)?.checkErrorStreak]).toEqual([true, 1]);
		clock.advance(WATCH_RETRY_MS);
		await run(); // the root is still gone: the start fails
		expect([watches.length, row(monitor.id)?.checkErrorStreak]).toEqual([1, 2]);
		mkdirSync(proj);
		clock.advance(WATCH_RETRY_MS);
		await run();
		expect([watches.length, row(monitor.id)?.checkErrorStreak]).toEqual([2, 0]);
		renameSync(proj, `${proj}.old`);
		mkdirSync(proj); // a different directory under the same path
		await run();
		expect([watches[1]?.closed, row(monitor.id)?.checkErrorStreak]).toEqual([true, 1]);
		clock.advance(WATCH_RETRY_MS);
		await run();
		expect([watches.length, row(monitor.id)?.checkErrorStreak]).toEqual([3, 0]);
	});

	test("a root replaced while the watch starts is refused: the handle is closed and an error is recorded", async () => {
		const monitor = addWatch();
		onOpen = () => {
			renameSync(proj, `${proj}.old`);
			mkdirSync(proj);
		};
		await run();
		onOpen = undefined;
		expect([watches.length, watches[0]?.closed, row(monitor.id)?.checkErrorStreak]).toEqual([1, true, 1]);
		expect(row(monitor.id)?.lastCheckError).toContain("watch root changed while starting");
	});

	test("a root swapped outside home while the watch starts is refused", async () => {
		const monitor = addWatch();
		onOpen = () => {
			renameSync(proj, `${proj}.old`);
			symlinkSync("/etc", proj, "dir");
		};
		await run();
		onOpen = undefined;
		expect([watches.length, watches[0]?.closed, row(monitor.id)?.checkErrorStreak]).toEqual([1, true, 1]);
		expect(row(monitor.id)?.lastCheckError).toContain("must be inside your home directory");
	});

	test("a root protected while the watch runs stops the watch with an error, not silently", async () => {
		const monitor = await start();
		protectedPaths = [...protectedPaths, proj];
		await run();
		expect([watches[0]?.closed, row(monitor.id)?.checkErrorStreak]).toEqual([true, 1]);
		expect(row(monitor.id)?.lastCheckError).toContain("no longer allowed");
	});

	test("only 8 watches are active; the row that finds no slot records an error until one is freed", async () => {
		const monitors = Array.from({ length: WATCH_MAX_ACTIVE + 1 }, (_, i) => addWatch({ name: `w${i}` }));
		await run();
		expect(watches).toHaveLength(WATCH_MAX_ACTIVE);
		// Rows are swept by creation time, then random id: any of the nine can be the one that finds no slot.
		const refused = monitors.find((m) => row(m.id)?.checkErrorStreak === 1) as MonitorRow;
		const { checkErrorStreak, lastCheckError } = row(refused.id) as MonitorRow;
		expect([checkErrorStreak, lastCheckError]).toEqual([1, expect.stringContaining("too many active watches")]);
		store.monitors.setEnabled((monitors.find((m) => m !== refused) as MonitorRow).id, false);
		clock.advance(WATCH_RETRY_MS);
		await run();
		expect([watches.length, row(refused.id)?.checkErrorStreak]).toEqual([WATCH_MAX_ACTIVE + 1, 0]);
	});
});

describe("fswatch monitor: dircount", () => {
	test("dircount: a root at the directory limit starts, one past it does not and records an error", async () => {
		mkdirs(proj, WATCH_MAX_DIRS - 1); // the root counts as one directory
		const monitor = await start();
		expect([watches.length, row(monitor.id)?.checkErrorStreak]).toEqual([1, 0]);
		const big = join(userHome, "big");
		mkdirs(big, WATCH_MAX_DIRS);
		const over = addWatch({ root: big, name: "over" });
		await run();
		expect([watches.length, row(over.id)?.checkErrorStreak]).toEqual([1, 1]);
		expect(row(over.id)?.lastCheckError).toContain(`more than ${WATCH_MAX_DIRS} directories`);
	});

	test("dircount: symlinked directories are not descended into", async () => {
		const outside = join(userHome, "outside");
		mkdirs(outside, WATCH_MAX_DIRS + 1);
		symlinkSync(outside, join(proj, "link"), "dir");
		const monitor = await start();
		expect([watches.length, row(monitor.id)?.checkErrorStreak]).toEqual([1, 0]);
	});

	test("dircount: .git, node_modules and protected directories are counted", async () => {
		// Each subtree alone is under the limit; together they pass it, so the start must be refused.
		// The recursive watch opens a watch on those directories too — only the event filter skips them.
		for (const name of [".git", "node_modules", "vault"]) mkdirs(join(proj, name), 1500);
		protectedPaths = [join(proj, "vault")];
		const monitor = await start();
		expect([watches.length, row(monitor.id)?.checkErrorStreak]).toEqual([0, 1]);
		expect(row(monitor.id)?.lastCheckError).toContain(`more than ${WATCH_MAX_DIRS} directories`);
	});

	test("dircount: a watch closed while it opens is discarded: the handle is closed and nothing is claimed", async () => {
		const monitor = addWatch();
		onOpen = () => scheduler.stop(); // the watch is open, its start has not finished
		await scheduler.tick();
		await scheduler.idle();
		expect([watches.length, watches[0]?.closed]).toEqual([1, true]);
		onOpen = undefined;
		scheduler.start();
		await run();
		expect(watches).toHaveLength(2); // a fresh watch with an empty batch
		expect(events(monitor.id)).toEqual([]);
	});
});
