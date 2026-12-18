import { type Dirent, lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/** Inbound attachments are context for one turn, not an archive (24h retention). */
export const MEDIA_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * Deletes files older than `cutoff` under `root` and the directories they empty out. Idempotent.
 *
 * Best effort per entry: a file or directory that cannot be listed, stat'ed or removed is skipped, so one bad entry
 * never aborts the sweep (or the backup run that triggers it). Only regular files and symlinks are unlinked, and
 * symlinks are judged by their own mtime (lstat), never followed. An empty directory is removed only when this pass
 * emptied it or its own mtime is already past the cutoff - a directory a download is about to write into survives.
 * `root` itself is never followed: a symlink or non-directory is skipped.
 */
export function pruneTree(root: string, cutoff: number): number {
	if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) return 0;
	return prune(root, cutoff);
}

function prune(dir: string, cutoff: number): number {
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return 0; // missing, not a directory, or unreadable
	}
	let removed = 0;
	for (const entry of entries) {
		const child = join(dir, entry.name);
		try {
			if (entry.isDirectory()) {
				removed += pruneDirectory(child, cutoff);
			} else if ((entry.isFile() || entry.isSymbolicLink()) && lstatSync(child).mtimeMs < cutoff) {
				unlinkSync(child);
				removed += 1;
			}
		} catch {
			// vanished, permission denied, ...: leave it for the next sweep
		}
	}
	return removed;
}

function pruneDirectory(dir: string, cutoff: number): number {
	const mtimeBefore = lstatSync(dir).mtimeMs;
	const removed = prune(dir, cutoff);
	if ((removed > 0 || mtimeBefore < cutoff) && readdirSync(dir).length === 0) rmdirSync(dir);
	return removed;
}

/** The hourly media sweep: every file under `mediaRoot` older than `MEDIA_MAX_AGE_MS` goes. */
export function sweepMedia(mediaRoot: string, now: number): number {
	return pruneTree(mediaRoot, now - MEDIA_MAX_AGE_MS);
}
