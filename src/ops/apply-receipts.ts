import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/** Apply receipts kept in `<home>/logs`: the newest ones; older ones are pruned by gc. */
export const APPLY_RECEIPT_KEEP = 30;

/**
 * Deletes `apply-*.json` receipts older than the newest `keep` (stamps sort chronologically: `YYYYMMDD-HHMMSS`).
 * A dry run counts without deleting. Returns the removed file names. Never throws: an unreadable `logs/`
 * directory simply prunes nothing, and a single unremovable file does not stop the rest. A link in place of a
 * receipt is never followed: only a regular file is removed.
 */
export function pruneApplyReceipts(homeDir: string, keep: number = APPLY_RECEIPT_KEEP, dryRun = false): string[] {
	let names: string[];
	try {
		names = readdirSync(join(homeDir, "logs")).filter((name) => name.startsWith("apply-") && name.endsWith(".json"));
	} catch {
		return [];
	}
	names.sort();
	const stale = names.slice(0, Math.max(0, names.length - keep));
	const removed: string[] = [];
	for (const name of stale) {
		const path = join(homeDir, "logs", name);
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
		removed.push(name);
	}
	return removed;
}
