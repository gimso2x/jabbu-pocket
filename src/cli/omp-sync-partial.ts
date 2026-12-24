import { escapeControl } from "../escape-control";

export interface SyncResult {
	/** One line per change (`copied <path>`, `removed <path>`, `linked <path>`, …). */
	changed: string[];
	warnings: string[];
}

const DEFAULT_SYNC_MAX_DEPTH = 32;
const DEFAULT_SYNC_MAX_ENTRIES = 20_000;
const DEFAULT_SYNC_MAX_ELAPSED_MS = 30_000;

export interface SyncWalkLimits {
	maxDepth?: number;
	maxEntries?: number;
	maxElapsedMs?: number;
}

export class SyncWalkLimitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SyncWalkLimitError";
	}
}

export interface SyncWalkBudget {
	readonly maxDepth: number;
	readonly maxEntries: number;
	readonly maxElapsedMs: number;
	readonly startedAt: number;
	readonly clock: () => number;
	step(rel: string, depth: number): void;
	withFreshEntries(): SyncWalkBudget;
}

function makeWalkBudget(
	maxDepth: number,
	maxEntries: number,
	maxElapsedMs: number,
	startedAt: number,
	clock: () => number,
): SyncWalkBudget {
	let entries = 0;
	return {
		maxDepth,
		maxEntries,
		maxElapsedMs,
		startedAt,
		clock,
		step(rel: string, depth: number): void {
			if (depth > maxDepth) {
				throw new SyncWalkLimitError(`omp sync walk exceeded max depth (${maxDepth}) at ${rel}`);
			}
			entries += 1;
			if (entries > maxEntries) {
				throw new SyncWalkLimitError(`omp sync walk exceeded max entries (${maxEntries}) at ${rel}`);
			}
			if (clock() - startedAt > maxElapsedMs) {
				throw new SyncWalkLimitError(`omp sync walk exceeded time budget (${maxElapsedMs}ms) at ${rel}`);
			}
		},
		withFreshEntries(): SyncWalkBudget {
			return makeWalkBudget(maxDepth, maxEntries, maxElapsedMs, startedAt, clock);
		},
	};
}

export function createWalkBudget(
	limits?: SyncWalkLimits,
	clock: () => number = () => performance.now(),
): SyncWalkBudget {
	return makeWalkBudget(
		limits?.maxDepth ?? DEFAULT_SYNC_MAX_DEPTH,
		limits?.maxEntries ?? DEFAULT_SYNC_MAX_ENTRIES,
		limits?.maxElapsedMs ?? DEFAULT_SYNC_MAX_ELAPSED_MS,
		clock(),
		clock,
	);
}

export interface SyncContext {
	dryRun: boolean;
	result: SyncResult;
	/** Revision timestamps for snapshots taken before an overwrite. */
	now: () => number;
	/** SQLite `busy_timeout` of the memory copy's opens (default 5 s; tests shorten it). */
	busyTimeoutMs?: number;
	/** Shared depth, entry-count and elapsed-time budget for tree walks. */
	budget?: SyncWalkBudget;
	/** Set by `syncProfile` after preflight passes so top-level `mirror` calls do not re-walk. */
	preflightDone?: boolean;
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
