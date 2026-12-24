import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../../src/log";
import { MonitorScheduler, type MonitorSchedulerDeps } from "../../src/monitors/scheduler";
import { redact } from "../../src/redact";
import { openStore, type Store } from "../../src/store/db";
import { FakeClock } from "./fake-clock";
import { trackedTempDir } from "./tracked-temp-dir";
import { writeExecScript } from "./write-exec-script";

/** Monitor scheduler test rig: temp dir with `scripts/` + `workspace/`, a fake clock, a store and a started scheduler. */
export interface MonitorRig {
	dir: string;
	clock: FakeClock;
	store: Store;
	logLines: string[];
	/** The live scheduler: `makeScheduler` replaces it (a restart on the same store), and `cleanup` drains the latest one. */
	readonly scheduler: MonitorScheduler;
	/**
	 * Builds a fresh scheduler on the same store/clock/dirs (a no-op router unless `extra` overrides it) and makes it the live one.
	 * It is started unless `start` is false (for a test that asserts on `start()`'s own return value).
	 */
	makeScheduler(extra?: Partial<MonitorSchedulerDeps>, start?: boolean): MonitorScheduler;
	/** Writes an executable script under `<dir>/scripts` and returns its path. */
	writeScript(name: string, body: string): string;
	/** One scheduler tick, then waits for the checks it started to settle. */
	tick(): Promise<void>;
	/** Drains the live scheduler, closes the store and removes the temp dir. */
	cleanup(): Promise<void>;
}

export function makeMonitorRig(prefix: string, startAt = Date.UTC(2026, 5, 1, 0, 0, 0)): MonitorRig {
	const dirs: string[] = [];
	const dir = trackedTempDir(dirs, prefix);
	mkdirSync(join(dir, "scripts"));
	mkdirSync(join(dir, "workspace"));
	const clock = new FakeClock(startAt);
	const logLines: string[] = [];
	const log = createLogger({ sink: (line) => logLines.push(line), clock, redact });
	const store = openStore({ path: join(dir, "jabbu.db"), clock, redact });
	let current: MonitorScheduler;
	const makeScheduler = (extra: Partial<MonitorSchedulerDeps> = {}, start = true): MonitorScheduler => {
		current = new MonitorScheduler({
			store,
			router: { mailbox: () => ({ resumePending: async () => {} }), newEpochIfIdle: async () => false },
			clock,
			log,
			scriptsRoot: join(dir, "scripts"),
			workspaceDir: join(dir, "workspace"),
			homeDir: dir,
			...extra,
		});
		if (start) current.start();
		return current;
	};
	makeScheduler();
	return {
		dir,
		clock,
		store,
		logLines,
		get scheduler() {
			return current;
		},
		makeScheduler,
		writeScript: (name, body) => writeExecScript(join(dir, "scripts"), name, body),
		async tick() {
			await current.tick();
			await current.idle();
		},
		async cleanup() {
			await current.idle();
			store.close();
			for (const d of dirs) rmSync(d, { recursive: true, force: true });
		},
	};
}
