import { afterEach, expect, test } from "bun:test";
import * as real from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type WatchFs, type WatchTimers, watchFiles } from "../src/core/file-watch";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "file-watch-"));
	dirs.push(dir);
	return dir;
}

/** Fake timers: a debounce timeout is fired by the test, never by the clock. */
function fakeTimers(): WatchTimers & { fire(): void; fireInterval(): void; timeouts: number; cleared: number } {
	let timeout: (() => void) | undefined;
	let interval: (() => void) | undefined;
	const state = {
		timeouts: 0,
		cleared: 0,
		setTimeout(fn: () => void) {
			state.timeouts++;
			timeout = fn;
			return "t";
		},
		clearTimeout() {
			state.cleared++;
			timeout = undefined;
		},
		setInterval(fn: () => void) {
			interval = fn;
			return "i";
		},
		clearInterval() {
			interval = undefined;
		},
		fire() {
			const fn = timeout;
			timeout = undefined;
			fn?.();
		},
		fireInterval() {
			interval?.();
		},
	};
	return state;
}

/** Fake fs: files are a map; `emit` raises a directory event; watchers are recorded. */
function fakeFs(files: Map<string, string>) {
	const listeners = new Map<string, (event: string, filename: string | null) => void>();
	const errorHandlers = new Map<string, (error: unknown) => void>();
	const closed: string[] = [];
	const fs: WatchFs = {
		watch(dir, _options, listener) {
			listeners.set(dir, listener);
			return {
				close: () => void closed.push(dir),
				on: (_event, handler) => void errorHandlers.set(dir, handler),
			};
		},
		readFileSync(path) {
			const text = files.get(path);
			if (text === undefined) throw new Error("ENOENT");
			return new TextEncoder().encode(text);
		},
		statSync(path) {
			const text = files.get(path);
			if (text === undefined) throw new Error("ENOENT");
			return { isFile: () => true, size: text.length, mtimeMs: 0 };
		},
	};
	return {
		fs,
		closed,
		emit: (dir: string, filename: string | null) => listeners.get(dir)?.("change", filename),
		fail: (dir: string, error: unknown) => errorHandlers.get(dir)?.(error),
	};
}

test("ignores events for other file names", () => {
	const files = new Map([["/h/config.json", "a"]]);
	const fake = fakeFs(files);
	const timers = fakeTimers();
	const seen: string[][] = [];
	watchFiles({ paths: ["/h/config.json"], onChange: (c) => seen.push([...c]), fs: fake.fs, timers });
	fake.emit("/h", "config.json.last-good");
	expect(timers.timeouts).toBe(0);
	files.set("/h/config.json", "b");
	fake.emit("/h", "config.json");
	timers.fire();
	expect(seen).toEqual([["/h/config.json"]]);
});

test("ignores re-save with identical content", () => {
	const files = new Map([["/h/config.json", "a"]]);
	const fake = fakeFs(files);
	const timers = fakeTimers();
	const seen: string[][] = [];
	watchFiles({ paths: ["/h/config.json"], onChange: (c) => seen.push([...c]), fs: fake.fs, timers });
	fake.emit("/h", "config.json");
	timers.fire();
	expect(seen).toEqual([]);
});

test("rename replace (missing then recreated) notifies once", () => {
	const files = new Map([["/h/config.json", "a"]]);
	const fake = fakeFs(files);
	const timers = fakeTimers();
	const seen: string[][] = [];
	watchFiles({ paths: ["/h/config.json"], onChange: (c) => seen.push([...c]), fs: fake.fs, timers });
	files.delete("/h/config.json");
	fake.emit("/h", null);
	files.set("/h/config.json", "b");
	fake.emit("/h", "config.json");
	expect(timers.cleared).toBe(1); // the second event restarted the debounce
	timers.fire();
	expect(seen).toEqual([["/h/config.json"]]);
});

test("no onChange after close", () => {
	const files = new Map([["/h/config.json", "a"]]);
	const fake = fakeFs(files);
	const timers = fakeTimers();
	const seen: string[][] = [];
	const watcher = watchFiles({ paths: ["/h/config.json"], onChange: (c) => seen.push([...c]), fs: fake.fs, timers });
	files.set("/h/config.json", "b");
	fake.emit("/h", "config.json");
	watcher.close();
	watcher.close();
	timers.fire();
	timers.fireInterval();
	watcher.check();
	expect(seen).toEqual([]);
	expect(fake.closed).toEqual(["/h"]);
});

test("onChange throw goes to onError and watching continues", () => {
	const files = new Map([["/h/config.json", "a"]]);
	const fake = fakeFs(files);
	const timers = fakeTimers();
	const errors: unknown[] = [];
	let calls = 0;
	const watcher = watchFiles({
		paths: ["/h/config.json"],
		onChange: () => {
			calls++;
			throw new Error("boom");
		},
		onError: (e) => errors.push(e),
		fs: fake.fs,
		timers,
	});
	files.set("/h/config.json", "b");
	watcher.check();
	watcher.check(); // same broken content: not reported again
	expect(calls).toBe(1);
	expect(errors).toHaveLength(1);
	files.set("/h/config.json", "c");
	fake.emit("/h", "config.json");
	timers.fire();
	expect(calls).toBe(2);
});

test("watch failure reports onError and check() still covers", () => {
	const files = new Map([["/h/config.json", "a"]]);
	const timers = fakeTimers();
	const errors: unknown[] = [];
	const seen: string[][] = [];
	const fs: WatchFs = {
		...fakeFs(files).fs,
		watch() {
			throw new Error("ENOENT dir");
		},
	};
	const watcher = watchFiles({
		paths: ["/h/config.json"],
		onChange: (c) => seen.push([...c]),
		onError: (e) => errors.push(e),
		fs,
		timers,
	});
	expect(errors).toHaveLength(1);
	files.set("/h/config.json", "b");
	timers.fireInterval();
	expect(seen).toEqual([["/h/config.json"]]);
	files.set("/h/config.json", "c");
	watcher.check();
	expect(seen).toHaveLength(2);
});

test("watcher error event reports onError and closes only that directory watcher", () => {
	const files = new Map([["/h/config.json", "a"]]);
	const fake = fakeFs(files);
	const errors: unknown[] = [];
	watchFiles({
		paths: ["/h/config.json"],
		onChange: () => {},
		onError: (e) => errors.push(e),
		fs: fake.fs,
		timers: fakeTimers(),
	});
	fake.fail("/h", new Error("EMFILE"));
	expect(errors).toHaveLength(1);
	expect(fake.closed).toEqual(["/h"]);
});

test("real fs.watch notifies a changed file", async () => {
	const dir = tmp();
	const file = join(dir, "config.json");
	writeFileSync(file, "a");
	const ready = Promise.withResolvers<void>();
	const changed = Promise.withResolvers<readonly string[]>();
	const watcher = watchFiles({
		paths: [file],
		debounceMs: 20,
		onChange: (paths) => changed.resolve(paths),
		fs: {
			watch: (d, o, l) => {
				const w = real.watch(d, o, l);
				ready.resolve();
				return w;
			},
			readFileSync: real.readFileSync,
			statSync: real.statSync,
		},
	});
	try {
		await ready.promise;
		writeFileSync(file, "b");
		const timeout = new Promise<never>((_, reject) => {
			// sleep-ok: upper bound of an event wait, not a delay
			setTimeout(() => reject(new Error("no change within 5s")), 5000).unref();
		});
		expect(await Promise.race([changed.promise, timeout])).toEqual([file]);
	} finally {
		watcher.close();
	}
});
