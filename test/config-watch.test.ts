import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { FileWatchOptions } from "../src/core/file-watch";
import { startConfigWatch } from "../src/daemon/config-watch";
import type { Daemon } from "../src/daemon/daemon";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";

/** A fake `watchFiles`: records its options so the test can raise a change itself. */
function harness(reloadConfig: (trigger: string) => unknown) {
	const lines: string[] = [];
	const log = createLogger({ sink: (line) => lines.push(line), clock: { now: () => 0 }, redact });
	const daemon = { reloadConfig } as unknown as Daemon;
	let options: FileWatchOptions | undefined;
	let closed = 0;
	const watch = (o: FileWatchOptions) => {
		options = o;
		return {
			check: () => {},
			close: () => {
				closed++;
			},
		};
	};
	return {
		lines,
		start: () => startConfigWatch({ homeDir: "/home/x", daemon, log, watch }),
		options: () => options as FileWatchOptions,
		closed: () => closed,
	};
}

test('calls reloadConfig("watch") only for config.json changes', () => {
	const triggers: string[] = [];
	const h = harness((trigger) => triggers.push(trigger));
	h.start();
	expect(h.options().paths).toEqual(["/home/x/config.json"]);
	h.options().onChange(["/home/x/config.json"]);
	expect(triggers).toEqual(["watch"]);
});

test("reloadConfig throw logs config_reload_failed trigger=watch and survives", () => {
	const h = harness(() => {
		throw new Error("db is closed");
	});
	h.start();
	expect(() => h.options().onChange(["/home/x/config.json"])).not.toThrow();
	const failed = h.lines.filter((line) => line.includes("event=config_reload_failed"));
	expect(failed).toHaveLength(1);
	expect(failed[0]).toContain("trigger=watch");
	h.options().onError?.(new Error("watch broke"));
	expect(h.lines.some((line) => line.includes("event=config_watch_error"))).toBe(true);
});

test("no reload after stop()", () => {
	const h = harness(() => ({ ok: true }));
	const watcher = h.start();
	watcher.stop();
	expect(h.closed()).toBe(1);
});

test("run.ts order: watch starts after daemon.start and closes before daemon.stop", () => {
	const lines = readFileSync(new URL("../src/daemon/run.ts", import.meta.url), "utf8").split("\n");
	const at = (needle: string): number => lines.findIndex((line) => line.includes(needle));
	const start = at("await daemon.start()");
	const watchStart = at("configWatch = startConfigWatch(");
	const signalStop = at("configWatch?.stop();");
	const daemonStop = at("return daemon.stop();");
	const exitStop = at("configWatch.stop();");
	expect(start).toBeGreaterThan(-1);
	expect(watchStart).toBeGreaterThan(start);
	expect(signalStop).toBeGreaterThan(-1);
	expect(daemonStop).toBeGreaterThan(signalStop);
	expect(exitStop).toBeGreaterThan(watchStart);
});

test("run.ts order: a config change saved during boot is reloaded once the watcher starts", () => {
	const lines = readFileSync(new URL("../src/daemon/run.ts", import.meta.url), "utf8").split("\n");
	const watchStart = lines.findIndex((line) => line.includes("configWatch = startConfigWatch("));
	expect(watchStart).toBeGreaterThan(-1);
	const after = lines.slice(watchStart);
	const catchUp = after.findIndex((line) => line.includes('reloadGuarded(daemon, log, "watch")'));
	expect(catchUp).toBeGreaterThan(0);
	expect(
		after.slice(0, catchUp).some((line) => line.includes("readConfigText(config.homeDir) !== bootConfigText")),
	).toBe(true);
});
