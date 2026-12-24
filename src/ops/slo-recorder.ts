import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { currentBootId, holderAlive, pidAlive } from "../lock";
import type { Logger } from "../log";
import { classifyStorageError } from "../store/sqlite-error";
import { APPLY_LOCK_FILE, parseApplyLock } from "./apply-lock";
import { SLO_RESTART_WINDOW_MS, SLO_TICK_MS, type SloRow } from "./slo";
import { insertRestartWindow, insertSloRow, openSloDb, pruneSlo, readSloRows, SLO_DB_FILE } from "./slo-store";
import { readRegularText } from "./stamp";

/** How long `SloRecorder.readRows` reuses a read: `status` asks far more often than the ledger changes. */
const ROWS_CACHE_MS = 5_000;

/** Holder-liveness inputs for planned-restart detection; defaults are the live process table and boot id. */
export interface SloLiveness {
	isAlive?: (pid: number) => boolean;
	bootId?: string;
}

/** Text of a regular file; undefined when absent or unreadable (no lock, no receipt yet). */
function readOptionalText(path: string): string | undefined {
	try {
		return readRegularText(path);
	} catch {
		return undefined;
	}
}

/** `startedAt` of an apply receipt; undefined for text that is not a receipt. */
function receiptStartedAt(text: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(text);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"startedAt" in parsed &&
			typeof parsed.startedAt === "string"
		) {
			return parsed.startedAt;
		}
	} catch {
		// a receipt that is not JSON plans nothing
	}
	return undefined;
}

/** Start instants of the apply runs that can still own this boot: the held lock and the recent receipts. */
function plannedRestartStarts(homeDir: string, now: number, liveness: SloLiveness = {}): number[] {
	const isAlive = liveness.isAlive ?? pidAlive;
	const bootId = liveness.bootId ?? currentBootId();
	const starts: string[] = [];
	const lockText = readOptionalText(join(homeDir, APPLY_LOCK_FILE));
	const lock = lockText === undefined ? undefined : parseApplyLock(lockText);
	// A lock whose holder is dead (or from before this boot) plans nothing: its apply crashed, so the downtime
	// after its start is a real outage, not a planned restart.
	if (lock !== undefined && lock.startedAt !== "" && holderAlive(lock.pid, lock.bootId, isAlive, bootId))
		starts.push(lock.startedAt);
	let names: string[] = [];
	try {
		names = readdirSync(join(homeDir, "logs")).filter((n) => n.startsWith("apply-") && n.endsWith(".json"));
	} catch {
		// no logs directory yet: no receipts
	}
	for (const name of names.sort()) {
		const text = readOptionalText(join(homeDir, "logs", name));
		const startedAt = text === undefined ? undefined : receiptStartedAt(text);
		if (startedAt !== undefined) starts.push(startedAt);
	}
	return starts
		.map((s) => Date.parse(s))
		.filter((at) => Number.isFinite(at) && at <= now && now - at <= SLO_RESTART_WINDOW_MS);
}

/**
 * The daemon's liveness recorder: opens its own handle on the ledger file (creating `slo.db` on first start), writes `boot` and planned restart windows once at start, then one `alive` row per
 * `SLO_TICK_MS` — each tick a single synchronous insert. A write failure is logged and the next sweep tries again.
 */
export class SloRecorder {
	readonly #db: Database;
	readonly #log: Logger;
	#lastTickAt: number;
	/** Last rows handed to `status`, with the `now` they were read at; dropped on every write (`tick`). */
	#rows: { at: number; rows: SloRow[] } | undefined;

	constructor(homeDir: string, now: number, log: Logger, liveness: SloLiveness = {}) {
		this.#db = openSloDb(homeDir);
		this.#log = log;
		try {
			pruneSlo(this.#db, now);
			for (const at of plannedRestartStarts(homeDir, now, liveness)) insertRestartWindow(this.#db, at);
			insertSloRow(this.#db, now, "boot");
		} catch (error) {
			this.#db.close();
			throw error;
		}
		this.#lastTickAt = now;
	}

	/** Writes an `alive` row when a tick is due; returns whether one was written. */
	tick(now: number): boolean {
		if (now - this.#lastTickAt < SLO_TICK_MS) return false;
		try {
			insertSloRow(this.#db, now, "alive");
		} catch (error) {
			this.#log.warn("slo_tick_failed", { error: String(error) });
			return false;
		}
		this.#lastTickAt = now;
		this.#rows = undefined;
		return true;
	}

	/**
	 * The 7-day rows a report reads; `status` asks far more often than the ledger changes (one row per
	 * `SLO_TICK_MS`), and every write drops the cache, so a repeat within `ROWS_CACHE_MS` reuses the last read — the
	 * window just slides by those few seconds, which a 7-day report cannot show.
	 */
	readRows(now: number): SloRow[] {
		const cached = this.#rows;
		if (cached !== undefined && now - cached.at < ROWS_CACHE_MS) return cached.rows;
		const rows = readSloRows(this.#db, now);
		this.#rows = { at: now, rows };
		return rows;
	}

	close(): void {
		this.#db.close();
	}
}

/** Moves `slo.db` (and its WAL/SHM/journal sidecars) aside under a `slo.db.corrupt-<stamp>` name; true when `slo.db` was cleared. */
function quarantineSloDb(homeDir: string, now: number): boolean {
	const stamp = new Date(now).toISOString().replaceAll(":", "").replaceAll(".", "");
	let moved = false;
	for (const suffix of ["", "-wal", "-shm", "-journal"]) {
		const src = join(homeDir, `${SLO_DB_FILE}${suffix}`);
		if (!existsSync(src)) continue;
		try {
			renameSync(src, join(homeDir, `${SLO_DB_FILE}.corrupt-${stamp}${suffix}`));
			moved = true;
		} catch {
			// best effort: a sidecar or db that cannot be renamed is reported by the caller below
		}
	}
	return moved && !existsSync(join(homeDir, SLO_DB_FILE));
}

/**
 * The recorder, or `undefined` when its db cannot be opened: the SLO ledger is observability only, so a corrupt
 * `slo.db` must not refuse the whole daemon boot. When `classifyStorageError` flags corruption, quarantines the db
 * and sidecars and retries once in the same boot (`slo_recorder_recovered`); non-corrupt errors (`readonly`, `locked`,
 * `disk_full`, etc.) never quarantine the file and disable recording with `slo_recorder_disabled`.
 */
export function tryCreateSloRecorder(
	homeDir: string,
	now: number,
	log: Logger,
	liveness: SloLiveness = {},
	createRecorder: (homeDir: string, now: number, log: Logger, liveness: SloLiveness) => SloRecorder = (h, n, l, lv) =>
		new SloRecorder(h, n, l, lv),
): SloRecorder | undefined {
	try {
		return createRecorder(homeDir, now, log, liveness);
	} catch (error) {
		if (classifyStorageError(error) === "corrupt" && quarantineSloDb(homeDir, now)) {
			try {
				const recovered = createRecorder(homeDir, now, log, liveness);
				log.warn("slo_recorder_recovered", { error: String(error) });
				return recovered;
			} catch (retryError) {
				log.warn("slo_recorder_disabled", { error: String(retryError) });
				return undefined;
			}
		}
		log.warn("slo_recorder_disabled", { error: String(error) });
		return undefined;
	}
}
