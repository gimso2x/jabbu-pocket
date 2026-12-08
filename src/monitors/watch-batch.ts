// Pure change collection for the fswatch monitor trigger. A leaf module: imports only node:*.
import { watch } from "node:fs";
import { sep } from "node:path";

export const WATCH_MAX_WAIT_MS = 10 * 60_000;
/** Distinct paths kept (in insertion order) for the payload and dedup. */
export const WATCH_TRACKED_MAX = 1000;
/** Further distinct paths remembered only so they can be counted once. */
export const WATCH_OVERFLOW_MAX = 10_000;
export const WATCH_PAYLOAD_LINES = 50;

export interface WatchHandle {
	close(): void;
}

/** Opens a recursive watch; throws synchronously when it cannot start. `onChange` gets a path relative to root. */
export type WatchStarter = (
	root: string,
	onChange: (relPath: string) => void,
	onError: (error: unknown) => void,
) => WatchHandle;

export const fsWatchStarter: WatchStarter = (root, onChange, onError) => {
	const watcher = watch(root, { recursive: true }, (_event, filename) => {
		if (filename === null || filename === undefined) return;
		onChange(typeof filename === "string" ? filename : Buffer.from(filename).toString());
	});
	watcher.on("error", onError);
	return { close: () => watcher.close() };
};

/** Normalizes separators and `.`/`..`/empty segments; returns "" for ignored or empty paths. */
function normalizeWatchPath(relPath: string): string {
	const segments = (sep === "/" ? relPath : relPath.split(sep).join("/"))
		.split("/")
		.filter((segment) => segment !== "" && segment !== "." && segment !== "..");
	return segments.some((segment) => segment === ".git" || segment === "node_modules") ? "" : segments.join("/");
}

function escapePath(path: string): string {
	let out = "";
	for (const ch of path) {
		const code = ch.codePointAt(0) ?? 0;
		if (ch === "\\") out += "\\\\";
		else if (ch === "\n") out += "\\n";
		else if (ch === "\r") out += "\\r";
		else if (ch === "\t") out += "\\t";
		else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) out += `\\x${code.toString(16).padStart(2, "0")}`;
		else if (code === 0x2028 || code === 0x2029) out += `\\u${code.toString(16)}`;
		else out += ch;
	}
	return out;
}

/** One escaped path per line, at most WATCH_PAYLOAD_LINES lines, then `… and N more` (N = total distinct − shown). */
export function watchPayload(paths: readonly string[], total: number): string {
	const shown = paths.slice(0, WATCH_PAYLOAD_LINES);
	const lines = shown.map(escapePath);
	if (total > shown.length) lines.push(`… and ${total - shown.length} more`);
	return lines.join("\n");
}

export class ChangeBatch {
	readonly #debounceMs: number;
	readonly #monoNow: () => number;
	readonly #maxWaitMs: number;
	#tracked = new Set<string>();
	#overflow = new Set<string>();
	#counted = 0;
	/** Last path counted past the overflow cap; consecutive repeats of it are one distinct path, not one per sighting. */
	#lastBeyondOverflow: string | null = null;
	#first = 0;
	#last = 0;
	#restoreCapped = false;

	constructor(options: { debounceMs: number; monoNow: () => number; maxWaitMs?: number }) {
		this.#debounceMs = options.debounceMs;
		this.#monoNow = options.monoNow;
		this.#maxWaitMs = options.maxWaitMs ?? WATCH_MAX_WAIT_MS;
	}

	/** Ignores paths with a `.git` or `node_modules` segment and empty paths; dedups. */
	add(relPath: string): void {
		const path = normalizeWatchPath(relPath);
		if (path === "") return;
		const now = this.#monoNow();
		if (this.size === 0) this.#first = now;
		this.#last = now;
		if (this.#tracked.has(path) || this.#overflow.has(path)) return;
		if (this.#tracked.size < WATCH_TRACKED_MAX) this.#tracked.add(path);
		else if (this.#overflow.size < WATCH_OVERFLOW_MAX) this.#overflow.add(path);
		else if (this.#lastBeyondOverflow !== path) {
			this.#counted += 1;
			this.#lastBeyondOverflow = path;
		}
	}

	/** True when non-empty and quiet for debounceMs, or the first change is older than maxWaitMs. A capped
	 * restore scan with no changed paths is also ready: its cap note is the whole payload. */
	ready(): boolean {
		if (this.size === 0) return this.#restoreCapped;
		const now = this.#monoNow();
		return now - this.#last >= this.#debounceMs || now - this.#first >= this.#maxWaitMs;
	}

	/** Distinct changed paths seen (exact up to tracked + overflow; past the cap, consecutive repeats of one path count once — non-consecutive repeats still over-count, since an exact count needs unbounded memory). */
	get size(): number {
		return this.#tracked.size + this.#overflow.size + this.#counted;
	}

	/** Marks that the initial restart mtime restore scan hit its entry cap. */
	markRestoreCapped(): void {
		this.#restoreCapped = true;
	}

	/** Returns the payload and clears. */
	take(): string {
		const payload = watchPayload([...this.#tracked], this.size);
		const capped = this.#restoreCapped;
		this.clear();
		if (!capped) return payload;
		const note = "… (restore scan capped at 20000 entries)";
		return payload === "" ? note : `${payload}\n${note}`;
	}

	clear(): void {
		this.#tracked = new Set();
		this.#overflow = new Set();
		this.#counted = 0;
		this.#lastBeyondOverflow = null;
		this.#restoreCapped = false;
	}
}
