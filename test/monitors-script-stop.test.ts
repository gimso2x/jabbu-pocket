// `stop()` must abort an in-flight script check like it aborts cron commands: otherwise the daemon's shutdown
// waits on `idle()` for up to the 60s script timeout, and a check that finishes during the drain still claims and
// dispatches into a router that has stopped accepting. After `stop()` no new check may start either.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { type MonitorRig, makeMonitorRig } from "./helpers/monitor-rig";

const MINUTE = 60_000;

let rig: MonitorRig;
beforeEach(() => {
	rig = makeMonitorRig("jabbu-monitors-script-stop-");
});
afterEach(() => rig.cleanup());

/** Resolves when `idle()` does; rejects after the bound, so a shutdown that waits out the script fails fast. */
async function idleBefore(ms: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			rig.scheduler.idle(),
			new Promise<void>((_, reject) => {
				timer = setTimeout(() => reject(new Error("idle timed out")), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

const marker = () => join(rig.dir, "started.txt");
const starts = (): number => {
	try {
		return readFileSync(marker(), "utf8")
			.trim()
			.split("\n")
			.filter((line) => line !== "").length;
	} catch {
		return 0;
	}
};

/** Resolves once the slow script has started `n` times: the marker file is the event, the timer only bounds the wait. */
const START_BOUND_MS = 10_000;
async function waitForStarts(n: number): Promise<void> {
	if (starts() >= n) return;
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			watcher.close();
			reject(new Error(`slow script did not start ${n} time(s)`));
		}, START_BOUND_MS);
		const watcher = watch(rig.dir, () => {
			if (starts() < n) return;
			clearTimeout(timer);
			watcher.close();
			resolve();
		});
		// The marker may have landed between the check above and the watch: re-check after attaching.
		if (starts() >= n) {
			clearTimeout(timer);
			watcher.close();
			resolve();
		}
	});
}

function addSlowScriptMonitor() {
	// Marks its start, then sleeps far past the idle bound: without an abort the shutdown waits it out.
	const script = rig.writeScript("slow.sh", `#!/bin/sh\necho started >> "${marker()}"\nsleep 30\n`);
	return rig.store.monitors.addMonitor({
		name: "slow",
		trigger: { kind: "script", command: [script], intervalMs: MINUTE },
		instruction: "check the thing",
		overlap: "queue",
		enabled: true,
	});
}

describe("monitors: script checks on stop()", () => {
	test("stop() aborts an in-flight check: idle resolves at once and nothing is claimed", async () => {
		const monitor = addSlowScriptMonitor();
		rig.clock.advance(MINUTE);
		await rig.scheduler.tick(); // the check starts; the tick itself does not wait for it
		await waitForStarts(1);

		rig.scheduler.stop();
		await idleBefore(3000);
		expect(starts()).toBe(1);
		expect(rig.store.monitors.listEvents()).toEqual([]);
		expect(rig.store.monitors.getMonitor(monitor.id)?.lastScriptState).toBeNull();
		expect(rig.store.monitors.getMonitor(monitor.id)?.checkErrorStreak).toBe(0);
		expect(rig.logLines.filter((line) => line.includes("event=monitor_script_aborted"))).toHaveLength(1);
		expect(rig.logLines.filter((line) => line.includes("event=monitor_script "))).toEqual([]);
	});

	test("no new check starts after stop(), even once the interval has passed", async () => {
		const monitor = addSlowScriptMonitor();
		const cursorBefore = rig.store.monitors.getMonitor(monitor.id)?.cursorAt;
		rig.clock.advance(MINUTE);
		await rig.scheduler.tick();
		await waitForStarts(1);
		// The first tick moved the cursor to the check's start time.
		expect(rig.store.monitors.getMonitor(monitor.id)?.cursorAt).not.toBe(cursorBefore);

		rig.scheduler.stop();
		await idleBefore(3000);
		// The aborted check restores the cursor, so the next tick would re-run the check — but no new
		// check starts while stopping, even once the interval has passed.
		expect(rig.store.monitors.getMonitor(monitor.id)?.cursorAt).toBe(cursorBefore);
		rig.clock.advance(MINUTE);
		await rig.tick();
		expect(starts()).toBe(1);
		expect(rig.store.monitors.getMonitor(monitor.id)?.cursorAt).toBe(cursorBefore);
		expect(rig.store.monitors.listEvents()).toEqual([]);
	});
});
