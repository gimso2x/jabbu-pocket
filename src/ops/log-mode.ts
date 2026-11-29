import { chmodSync, statSync } from "node:fs";

/** A log file that arrived world-readable (old version, restore, hand copy) keeps its mode — `mode` only applies at creation. */
export function tightenLogMode(path: string): void {
	try {
		if (statSync(path).mode & 0o077) chmodSync(path, 0o600);
	} catch {
		// best effort: a missing file is created 0600 by the append, and the probe already proved it appendable
	}
}
