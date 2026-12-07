// The real recursive `fs.watch` reports a file created in a new subdirectory by its relative path, and that change
// becomes a monitor event. Waits are event subscriptions bounded by a timeout, never fixed sleeps; the debounce runs
// on a fake clock.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../src/log";
import { MonitorScheduler } from "../src/monitors/scheduler";
import { fsWatchStarter, type WatchStarter } from "../src/monitors/watch-batch";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";

const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
const WAIT_MS = 10_000;

let dir: string;
let store: Store;
let scheduler: MonitorScheduler;

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-fswatch-real-")));
});

afterEach(async () => {
	scheduler.stop();
	await scheduler.idle();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

test("a file created in a new subdirectory is reported by its relative path and becomes one event", async () => {
	const userHome = join(dir, "user");
	const botHome = join(userHome, "bot");
	const root = join(userHome, "proj");
	for (const path of [join(botHome, "scripts"), join(botHome, "workspace"), root]) mkdirSync(path, { recursive: true });
	const clock = new FakeClock(T0, 0);
	store = openStore({ timezone: "Asia/Seoul", path: join(botHome, "jabbu.db"), clock, redact });
	store.ensureOrigin("discord/dm/200000000000000001", "sess/owner-dm");

	// The real watcher, tapped so the test can wait for its events.
	const seen: string[] = [];
	const listeners = new Set<() => void>();
	const starter: WatchStarter = (watched, onChange, onError) =>
		fsWatchStarter(
			watched,
			(rel) => {
				onChange(rel);
				seen.push(rel);
				for (const listener of [...listeners]) listener();
			},
			onError,
		);
	const waitFor = (match: (rel: string) => boolean): Promise<void> => {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const check = () => {
			if (!seen.some(match)) return;
			listeners.delete(check);
			clearTimeout(timer);
			resolve();
		};
		const fail = () => reject(new Error(`no watch event, saw ${seen.join(",")}`));
		const timer = setTimeout(fail, WAIT_MS); // sleep-ok: bounded wait for a real fs event
		listeners.add(check);
		check();
		return promise;
	};

	scheduler = new MonitorScheduler({
		store,
		router: { route: async () => {}, newEpochIfIdle: async () => false },
		clock,
		monoNow: clock.monoNow,
		log: createLogger({ sink: () => undefined, clock, redact }),
		scriptsRoot: join(botHome, "scripts"),
		workspaceDir: join(botHome, "workspace"),
		homeDir: botHome,
		watch: { userHome, protectedPaths: () => [], starter },
	});
	scheduler.start();
	const monitor = store.monitors.addMonitor({
		name: "real",
		trigger: { kind: "fswatch", root, debounceMs: 1000 },
		instruction: "look at the changes",
		overlap: "queue",
		enabled: true,
	});
	await scheduler.tick();
	await scheduler.idle();

	// Ready signal first: once this event arrives the watch is live, so the rest cannot be missed.
	writeFileSync(join(root, "ready.txt"), "x");
	await waitFor((rel) => rel === "ready.txt");
	mkdirSync(join(root, "sub"));
	await waitFor((rel) => rel === "sub");
	writeFileSync(join(root, "sub", "file.txt"), "y");
	await waitFor((rel) => rel === join("sub", "file.txt"));

	clock.advance(1000);
	await scheduler.tick();
	await scheduler.idle();
	const events = store.monitors.listEvents({ monitorId: monitor.id });
	expect(events).toHaveLength(1);
	expect(events[0]?.payload?.split("\n")).toContain(join("sub", "file.txt"));
	expect(events[0]?.stage).not.toBe("skipped");
});
