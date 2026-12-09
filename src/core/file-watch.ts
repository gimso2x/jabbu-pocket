// Shared file watcher: watches the parent directory of each path (editors replace files by rename), filters events by
// file name, debounces, and reports only the paths whose content fingerprint changed. A slow safety check covers
// directories that cannot be watched. Leaf module: node built-ins only.
import { createHash } from "node:crypto";
import { readFileSync, statSync, watch } from "node:fs";
import { basename, dirname } from "node:path";

export interface WatchTimers {
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
	setInterval(fn: () => void, ms: number): unknown;
	clearInterval(handle: unknown): void;
}

/** The part of the `node:fs` watcher handle the watcher uses. */
export interface WatchHandle {
	close(): void;
	on(event: "error", listener: (error: unknown) => void): unknown;
}

export interface WatchFs {
	watch(
		dir: string,
		options: { persistent: boolean },
		listener: (event: string, filename: string | null) => void,
	): WatchHandle;
	readFileSync(path: string): Uint8Array;
	statSync(path: string): { isFile(): boolean; size: number; mtimeMs: number };
}

export interface FileWatchOptions {
	/** Absolute file paths. */
	paths: readonly string[];
	onChange(changed: readonly string[]): void;
	onError?(error: unknown): void;
	/** Quiet time after the last event before the fingerprints are compared. Default 250. */
	debounceMs?: number;
	/** Period of the slow safety check. Default 60,000. */
	safetyMs?: number;
	/** Largest file fingerprinted by content; bigger files use size and mtime. Default 1 MiB. */
	maxBytes?: number;
	fs?: WatchFs;
	timers?: WatchTimers;
}

export interface FileWatch {
	/** Fingerprints every path now and reports the changed ones. */
	check(): void;
	/** Closes every watcher and timer; no `onChange` afterwards. Safe to call repeatedly. */
	close(): void;
}

const realFs: WatchFs = { watch: (dir, options, listener) => watch(dir, options, listener), readFileSync, statSync };
const realTimers: WatchTimers = {
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
	setInterval: (fn, ms) => setInterval(fn, ms),
	clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
};

function unref(handle: unknown): void {
	(handle as { unref?: () => void } | null)?.unref?.();
}

export function watchFiles(options: FileWatchOptions): FileWatch {
	const fs = options.fs ?? realFs;
	const timers = options.timers ?? realTimers;
	const debounceMs = options.debounceMs ?? 250;
	const maxBytes = options.maxBytes ?? 1024 * 1024;
	const paths = [...new Set(options.paths)];
	let closed = false;
	let pending: unknown;

	const fingerprint = (path: string): string => {
		try {
			const stat = fs.statSync(path);
			if (!stat.isFile()) return "not-file";
			if (stat.size > maxBytes) return `big:${stat.size}:${stat.mtimeMs}`;
			return createHash("sha256").update(fs.readFileSync(path)).digest("hex");
		} catch {
			return "missing";
		}
	};
	const known = new Map(paths.map((path) => [path, fingerprint(path)]));

	const report = (error: unknown): void => {
		try {
			options.onError?.(error);
		} catch {
			// the error sink itself failing must not stop watching
		}
	};

	const check = (): void => {
		if (closed) return;
		const changed: string[] = [];
		for (const path of paths) {
			const next = fingerprint(path);
			if (next === known.get(path)) continue;
			known.set(path, next);
			changed.push(path);
		}
		if (changed.length === 0) return;
		try {
			options.onChange(changed);
		} catch (error) {
			report(error);
		}
	};

	const names = new Set(paths.map((path) => basename(path)));
	const watchers = new Map<string, WatchHandle>();
	const closeWatcher = (dir: string): void => {
		const watcher = watchers.get(dir);
		watchers.delete(dir);
		try {
			watcher?.close();
		} catch {
			// already closed
		}
	};
	for (const dir of new Set(paths.map((path) => dirname(path)))) {
		try {
			const watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
				if (closed || (filename !== null && !names.has(filename.toString()))) return;
				if (pending !== undefined) timers.clearTimeout(pending);
				pending = timers.setTimeout(() => {
					pending = undefined;
					check();
				}, debounceMs);
				unref(pending);
			});
			watcher.on("error", (error) => {
				report(error);
				closeWatcher(dir);
			});
			watchers.set(dir, watcher);
		} catch (error) {
			report(error);
		}
	}

	const interval = timers.setInterval(check, options.safetyMs ?? 60_000);
	unref(interval);

	return {
		check,
		close() {
			if (closed) return;
			closed = true;
			if (pending !== undefined) timers.clearTimeout(pending);
			pending = undefined;
			timers.clearInterval(interval);
			for (const dir of [...watchers.keys()]) closeWatcher(dir);
		},
	};
}
