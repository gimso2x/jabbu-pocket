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
 * Walks `root` (resolved real path) without following symlinks, collecting relative paths of regular files and
 * subdirectories (excluding `root` itself) whose integer mtime is strictly greater than `sinceMs`.
 * Stops and returns `capped: true` when visiting more than `limit` entries.
 */
export async function scanModifiedSince(
	root: string,
	sinceMs: number,
	protectedPaths: readonly string[],
	limit = WATCH_RESTORE_MAX_ENTRIES,
): Promise<{ paths: string[]; capped: boolean }> {
	const paths: string[] = [];
	let visited = 0;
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
		for (const entry of entries) {
			if (entry.isSymbolicLink() || SKIPPED_DIRS.has(entry.name)) continue;
			const full = join(dir, entry.name);
			if (protectedPaths.some((p) => within(full, p))) continue;
			if (visited >= limit) return { paths, capped: true };
			visited += 1;
			let info: Awaited<ReturnType<typeof lstat>>;
			try {
				info = await lstat(full);
			} catch {
				continue;
			}
			if (info.isSymbolicLink()) continue;
			if (!info.isFile() && !info.isDirectory()) continue;
			if (Math.floor(info.mtimeMs) > sinceMs) paths.push(relative(root, full));
			if (info.isDirectory()) stack.push(full);
		}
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
	const since = Math.max(row.cursorAt, ledger.maxSlotAt(row.id));
	const scanned = await scanModifiedSince(root, since, guard.protectedPaths());
	const batch = new ChangeBatch({ debounceMs: row.trigger.debounceMs, monoNow: () => Date.now() });
	for (const rel of scanned.paths) batch.add(rel);
	if (scanned.capped) batch.markRestoreCapped();
	const payload = batch.take();
	return { payload: payload === "" ? undefined : payload, paths: scanned.paths.length, capped: scanned.capped };
}
