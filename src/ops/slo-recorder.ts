import type { Database } from "bun:sqlite";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../log";
import { APPLY_LOCK_FILE, parseApplyLock } from "./apply-lock";
import { SLO_RESTART_WINDOW_MS, SLO_TICK_MS } from "./slo";
import { insertRestartWindow, insertSloRow, openSloDb, pruneSlo } from "./slo-store";
import { readRegularText } from "./stamp";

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
function plannedRestartStarts(homeDir: string, now: number): number[] {
	const starts: string[] = [];
	const lockText = readOptionalText(join(homeDir, APPLY_LOCK_FILE));
	const lock = lockText === undefined ? undefined : parseApplyLock(lockText);
	if (lock !== undefined) starts.push(lock.startedAt);
	let names: string[] = [];
	try {
		names = readdirSync(join(homeDir, "logs")).filter((n) => n.startsWith("apply-") && n.endsWith(".json"));
	} catch {
		// no logs directory yet: no receipts
	}
	for (const name of names.sort().slice(-3)) {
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

	constructor(homeDir: string, now: number, log: Logger) {
		this.#db = openSloDb(homeDir);
		this.#log = log;
		pruneSlo(this.#db, now);
		for (const at of plannedRestartStarts(homeDir, now)) insertRestartWindow(this.#db, at);
		insertSloRow(this.#db, now, "boot");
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
		return true;
	}

	close(): void {
		this.#db.close();
	}
}
