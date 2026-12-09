import { lstat, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { resolveWatchRoot, type WatchGuard } from "./fs-watch-spec";
import type { MonitorLedger, MonitorRow } from "./ledger";
import { maskCheckErrorMessage } from "./monitor-text";
import { MonitorSpecError } from "./spec";
import { ChangeBatch } from "./watch-batch";

/** Maximum filesystem entries (files + directories) visited during a restart mtime restore scan. */
export const WATCH_RESTORE_MAX_ENTRIES = 20_000;
const SKIPPED_DIRS = new Set([".git", "node_modules"]);

const within = (path: string, dir: string): boolean => path === dir || path.startsWith(dir + sep);

/**
 * A capped restore scan's ledger progress: the scan's `since` (the watermark the next scan must reuse — the
 * capped batch's own fire already advanced the greatest slot past the unvisited tail), the last path it visited,
 * the root it ran under, and the wall time it ran. An already-visited path modified after that time is new, not
 * a re-report. Null in the ledger means no capped scan is outstanding.
 */
export interface RestoreState {
	since: number;
	/** The last visited path (relative to the root); undefined when the capped scan visited nothing. */
	frontier?: string | undefined;
	root: string;
	scannedAt: number;
}

/** The resume a capped scan hands its successor: continue past `after`, reporting only paths modified after `scannedAt`. */
export interface RestoreResume {
	after: string;
	scannedAt: number;
}

/** Parses persisted restore progress; anything malformed (or from an older shape) means no scan is outstanding. */
export function parseRestoreState(json: string | null): RestoreState | null {
	if (json === null) return null;
	try {
		const parsed: unknown = JSON.parse(json);
		if (typeof parsed !== "object" || parsed === null) return null;
		const { since, frontier, root, scannedAt } = parsed as {
			since?: unknown;
			frontier?: unknown;
			root?: unknown;
			scannedAt?: unknown;
		};
		if (typeof since !== "number" || typeof root !== "string" || typeof scannedAt !== "number") return null;
		if (frontier !== undefined && typeof frontier !== "string") return null;
		return { since, ...(frontier === undefined ? {} : { frontier }), root, scannedAt };
	} catch {
		return null;
	}
}

/**
 * The inputs for a restore scan: resume the ledger's capped-scan frontier when it is still for this root and
 * cursor, else scan from the greatest slot. A frontier for another root, or one older than a cursor reset, is
 * stale and ignored. The greatest slot only: slot rows are never pruned, so reading them all grows with age.
 */
export function restoreScanStart(
	ledger: MonitorLedger,
	id: string,
	cursorAt: number,
	root: string,
): { since: number; resume?: RestoreResume | undefined; previous: RestoreState | null } {
	const previous = parseRestoreState(ledger.getRestoreState(id));
	if (previous === null || previous.frontier === undefined || previous.root !== root || previous.since < cursorAt)
		return { since: Math.max(cursorAt, ledger.maxSlotAt(id)), previous };
	return {
		since: previous.since,
		resume: { after: previous.frontier, scannedAt: previous.scannedAt },
		previous,
	};
}

/** The ledger progress to keep after a restore scan: the new frontier while capped, the previous progress when
 * the capped scan visited nothing (a zero limit), null once a scan covered the tree. */
export function restoreStateAfter(
	previous: RestoreState | null,
	result: { capped: boolean; frontier?: string },
	since: number,
	root: string,
	scannedAt: number,
): string | null {
	if (!result.capped) return null;
	if (result.frontier === undefined) return previous === null ? null : JSON.stringify(previous);
	return JSON.stringify({ since, frontier: result.frontier, root, scannedAt });
}

/**
 * The scan's walk order, as a comparison of root-relative paths: entries are grouped by their parent directory
 * (parent directories are visited in sorted pre-order), then by name within it. A path sorts before another
 * exactly when the scan visits it first, so `compareRelPath(rel, frontier) <= 0` means a capped scan that
 * stopped at `frontier` already visited `rel`.
 */
function compareRelPath(a: string, b: string): number {
	const as = a.split(sep);
	const bs = b.split(sep);
	const ap = as.slice(0, -1);
	const bp = bs.slice(0, -1);
	const n = Math.min(ap.length, bp.length);
	for (let i = 0; i < n; i++) {
		const x = ap[i] as string;
		const y = bp[i] as string;
		if (x < y) return -1;
		if (x > y) return 1;
	}
	if (ap.length < bp.length) return -1;
	if (ap.length > bp.length) return 1;
	const an = as[as.length - 1] as string;
	const bn = bs[bs.length - 1] as string;
	if (an < bn) return -1;
	if (an > bn) return 1;
	return 0;
}

/**
 * Walks `root` (resolved real path) without following symlinks, collecting relative paths of regular files and
 * subdirectories (excluding `root` itself) whose integer mtime is strictly greater than `sinceMs`. Entries are
 * visited in sorted pre-order (entries sorted per directory, subdirectories descended in that order). Stops and
 * returns `capped: true` when visiting more than `limit` entries, with `frontier` the last one visited.
 * `resume` continues a capped scan: entries at or before `resume.after` in that order were already visited, so
 * they are not counted again — they are only reported when modified after `resume.scannedAt` (a file created
 * while the watch was down), and a directory among them is still descended into, since its later children are
 * unvisited. A resumed scan therefore re-reports nothing the previous scan already reported, and still reaches
 * the tail.
 */
export async function scanModifiedSince(
	root: string,
	sinceMs: number,
	protectedPaths: readonly string[],
	limit = WATCH_RESTORE_MAX_ENTRIES,
	resume?: RestoreResume | undefined,
): Promise<{ paths: string[]; capped: boolean; frontier?: string | undefined }> {
	const paths: string[] = [];
	let visited = 0;
	let frontier: string | undefined;
	const stack = [root];
	while (stack.length > 0) {
		const dir = stack.pop() as string;
		// The directory was validated when it was pushed; re-validate it now — another process may have
		// replaced it with a symlink in between, and readdir would follow that link out of the root.
		let dirInfo: Awaited<ReturnType<typeof lstat>>;
		try {
			dirInfo = await lstat(dir);
		} catch {
			continue;
		}
		if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) continue;
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		const subdirs: string[] = [];
		for (const entry of entries) {
			if (entry.isSymbolicLink() || SKIPPED_DIRS.has(entry.name)) continue;
			const full = join(dir, entry.name);
			if (protectedPaths.some((p) => within(full, p))) continue;
			const rel = relative(root, full);
			if (resume !== undefined && compareRelPath(rel, resume.after) <= 0) {
				let info: Awaited<ReturnType<typeof lstat>>;
				try {
					info = await lstat(full);
				} catch {
					continue;
				}
				if (info.isSymbolicLink()) continue;
				if (info.isDirectory()) {
					subdirs.push(full);
					if (Math.floor(info.mtimeMs) > resume.scannedAt) paths.push(rel);
				} else if (info.isFile() && Math.floor(info.mtimeMs) > resume.scannedAt) paths.push(rel);
				continue;
			}
			if (visited >= limit) return { paths, capped: true, frontier };
			visited += 1;
			frontier = rel;
			let info: Awaited<ReturnType<typeof lstat>>;
			try {
				info = await lstat(full);
			} catch {
				continue;
			}
			if (info.isSymbolicLink()) continue;
			if (!info.isFile() && !info.isDirectory()) continue;
			if (Math.floor(info.mtimeMs) > sinceMs) paths.push(rel);
			if (info.isDirectory()) subdirs.push(full);
		}
		// Subdirectories are descended in sorted order, so the walk order is the sorted pre-order
		// `compareRelPath` describes (the stack pops the last pushed first).
		for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i] as string);
	}
	return { paths, capped: false };
}

/**
 * Runs the restart restore scan once for `monitors test`: the same inputs `#start` uses — the resolved root,
 * files changed since the last slot, the same entry cap — as an admittable payload. Throws `MonitorSpecError`
 * when there is no watch guard (no readable config) or the root no longer resolves, so the test fails loudly
 * instead of admitting an empty event.
 */
export async function testFswatchRestore(
	row: MonitorRow,
	ledger: MonitorLedger,
	guard: WatchGuard | undefined,
): Promise<{ payload: string | undefined; paths: number; capped: boolean }> {
	if (row.trigger.kind !== "fswatch") throw new MonitorSpecError("testFswatchRestore needs an fswatch monitor");
	if (guard === undefined)
		throw new MonitorSpecError("fswatch monitors need a readable config to resolve the watch root");
	let root: string;
	try {
		root = resolveWatchRoot(row.trigger.root, guard);
	} catch (error) {
		throw new MonitorSpecError(
			`watch root ${maskCheckErrorMessage(error instanceof Error ? error.message : String(error))}`,
		);
	}
	const start = restoreScanStart(ledger, row.id, row.cursorAt, root);
	const scanned = await scanModifiedSince(root, start.since, guard.protectedPaths(), undefined, start.resume);
	ledger.setRestoreState(row.id, restoreStateAfter(start.previous, scanned, start.since, root, Date.now()));
	const batch = new ChangeBatch({ debounceMs: row.trigger.debounceMs, monoNow: () => Date.now() });
	for (const rel of scanned.paths) batch.add(rel);
	if (scanned.capped) batch.markRestoreCapped();
	const payload = batch.take();
	return { payload: payload === "" ? undefined : payload, paths: scanned.paths.length, capped: scanned.capped };
}
