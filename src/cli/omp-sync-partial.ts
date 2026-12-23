import { escapeControl } from "../escape-control";

export interface SyncResult {
	/** One line per change (`copied <path>`, `removed <path>`, `linked <path>`, …). */
	changed: string[];
	warnings: string[];
}

export interface SyncContext {
	dryRun: boolean;
	result: SyncResult;
	/** Revision timestamps for snapshots taken before an overwrite. */
	now: () => number;
	/** SQLite `busy_timeout` of the memory copy's opens (default 5 s; tests shorten it). */
	busyTimeoutMs?: number;
}

/** The partial result of a sync that threw part-way: the changes already applied and the warnings so far. */
export type PartialSyncResult = SyncResult;

/**
 * Attaches a sync's partial result to the error it threw, so the caller can report what already applied. Returns
 * the error for rethrowing. Non-object errors pass through untouched.
 */
export function attachPartialSyncResult(error: unknown, result: PartialSyncResult): unknown {
	if (typeof error === "object" && error !== null) {
		(error as { partialSyncResult?: PartialSyncResult }).partialSyncResult = result;
	}
	return error;
}

/**
 * Prints a failed sync's partial record before the error propagates: warnings as `warn ...`, applied changes as
 * `partial ...`. Silent when the error carries no partial result.
 */
export function printPartialSyncResult(error: unknown, out: (line: string) => void): void {
	const partial = (error as { partialSyncResult?: PartialSyncResult } | null | undefined)?.partialSyncResult;
	if (partial === undefined) return;
	for (const warning of partial.warnings) out(`warn ${escapeControl(warning)}`);
	for (const line of partial.changed) out(`partial ${escapeControl(line)}`);
}
