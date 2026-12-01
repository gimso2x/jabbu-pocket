import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join, sep } from "node:path";

/** Pre-heal session backups kept per origin under `<home>/session-backups`: the newest ones; older ones are pruned by gc. */
export const SESSION_BACKUP_KEEP = 5;

/**
 * Deletes pre-heal session backups older than the newest `keep` per origin (stamps sort chronologically: the UTC stamp
 * `healSessionModelFile` writes). A dry run counts without deleting. Returns the removed paths, relative to the home
 * dir. Never throws: an unreadable directory simply prunes nothing, and a single unremovable file does not stop the
 * rest. Pruning never reaches past the backups root: an origin directory that is not a plain directory (a link swapped
 * in) is skipped whole, a link in place of a backup is never followed, and what is removed really lives under the root.
 */
export function pruneSessionBackups(homeDir: string, keep: number = SESSION_BACKUP_KEEP, dryRun = false): string[] {
	const root = join(homeDir, "session-backups");
	let origins: string[];
	let realRoot: string;
	try {
		origins = readdirSync(root);
		// By real path: the home (and the root itself) may be a link, which is the owner's choice of where backups live.
		realRoot = realpathSync(root);
	} catch {
		return [];
	}
	const removed: string[] = [];
	for (const origin of origins) {
		const dir = join(root, origin);
		// `lstat` does not follow, so this is false for a link to a directory outside the root: skipped whole.
		if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true) continue;
		let names: string[];
		try {
			names = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
		} catch {
			continue;
		}
		names.sort();
		for (const name of names.slice(0, Math.max(0, names.length - keep))) {
			const path = join(dir, name);
			try {
				if (!lstatSync(path).isFile()) continue;
				if (!realpathSync(path).startsWith(`${realRoot}${sep}`)) continue;
			} catch {
				continue;
			}
			if (!dryRun) {
				try {
					rmSync(path);
				} catch {
					continue;
				}
			}
			removed.push(join("session-backups", origin, name));
		}
	}
	return removed;
}
