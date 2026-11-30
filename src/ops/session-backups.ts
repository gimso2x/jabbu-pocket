import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/** Pre-heal session backups kept per origin under `<home>/session-backups`: the newest ones; older ones are pruned by gc. */
export const SESSION_BACKUP_KEEP = 5;

/**
 * Deletes pre-heal session backups older than the newest `keep` per origin (stamps sort chronologically: the UTC stamp
 * `healSessionModelFile` writes). A dry run counts without deleting. Returns the removed paths, relative to the home
 * dir. Never throws: an unreadable directory simply prunes nothing, and a single unremovable file does not stop the
 * rest. A link in place of a backup is never followed: only a regular file is removed.
 */
export function pruneSessionBackups(homeDir: string, keep: number = SESSION_BACKUP_KEEP, dryRun = false): string[] {
	const root = join(homeDir, "session-backups");
	let origins: string[];
	try {
		origins = readdirSync(root);
	} catch {
		return [];
	}
	const removed: string[] = [];
	for (const origin of origins) {
		const dir = join(root, origin);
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
