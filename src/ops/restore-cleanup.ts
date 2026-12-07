import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { fsyncPath } from "./backup";

/** Preserve stranded rollback files; otherwise discard the temporary snapshot and report cleanup failures. */
export function rollbackFailureSuffix(rollbackErrors: readonly string[], preRestoreDir?: string): string {
	if (rollbackErrors.length > 0) return `; rollback also failed: ${rollbackErrors.join("; ")}`;
	if (preRestoreDir === undefined) return "";
	try {
		rmSync(preRestoreDir, { recursive: true, force: true });
		fsyncPath(dirname(preRestoreDir));
	} catch (error) {
		return `; pre-restore cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
	}
	return "";
}
