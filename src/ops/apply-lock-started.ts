import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Reads the daemon lock `startedAt` (ms); undefined when absent or malformed. */
export function readLockStartedAt(homeDir: string): number | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(homeDir, "jabbu.lock"), "utf8"));
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"startedAt" in parsed &&
			typeof parsed.startedAt === "number"
		) {
			return parsed.startedAt;
		}
	} catch {
		// no lock yet: the daemon has not started
	}
	return undefined;
}
