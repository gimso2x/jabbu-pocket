import { lstat, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";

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
