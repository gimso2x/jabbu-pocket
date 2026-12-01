import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../log";

/** A spawn leaves one `cli-task-*.log` in the log dir; keep only the newest that many. */
export const AGY_LOG_KEEP = 20;

/**
 * Resolves the agy child-log dir (default `~/.gemini/antigravity-cli/log`), creates it, and drops
 * `cli-task-*.log` files past the newest `AGY_LOG_KEEP`. The prune never fails the spawn: a
 * missing/unreadable/unwritable dir is warned about and the spawn goes on. (Creating the dir itself
 * still throws, as before: a child whose `--log-file` cannot be opened fails its spawn loudly.)
 */
export function prepareAgyLogDir(
	logDir: string | undefined,
	home: string,
	log: Logger | undefined,
	originKey: string | undefined,
): string {
	const dir = logDir ?? join(home, ".gemini", "antigravity-cli", "log");
	mkdirSync(dir, { recursive: true });
	try {
		const stale = readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.startsWith("cli-task-") && entry.name.endsWith(".log"))
			.map((entry) => join(dir, entry.name))
			.map((path) => ({ path, mtime: mtimeOf(path) }))
			.sort((a, b) => b.mtime - a.mtime)
			.slice(AGY_LOG_KEEP);
		for (const { path } of stale) {
			try {
				rmSync(path, { force: true });
			} catch {
				// One undeletable file must not block pruning the rest.
			}
		}
	} catch (error) {
		log?.warn("agy.print.log_prune_failed", { origin: originKey, error: String(error) });
	}
	return dir;
}

const mtimeOf = (path: string): number => {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return 0;
	}
};
