import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { insertInto } from "./table";

/**
 * The incident counter shared by `alert_incidents` (Store owner-notice suppression) and `monitor_incidents`
 * (MonitorLedger failure suppression): the first occurrence alerts, the same (key, normalized sign) within
 * `repeatMs` stays quiet, a still-standing condition re-alerts after `repeatMs`, and a resolved condition that
 * comes back reopens loudly. The two tables share one shape; only the key column differs.
 */
type IncidentTable = "alert_incidents" | "monitor_incidents";

const KEY_COLUMN = { alert_incidents: "scope", monitor_incidents: "monitor_id" } as const;

/** Masks durations and long numbers so "timeout after 603s" and "timeout after 611s" share one incident. */
export function normalizeIncidentError(error: string): string {
	const normalized = error
		.replace(/^\[turn failed\]\s*/, "")
		.replace(
			/(?<!\d)\d+(?:\.\d+)?\s*(ms|초|분|시간|(?:s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)\b)/gi,
			"N",
		)
		.replace(/\d{4,}/g, "N")
		.replace(/\s+/g, " ")
		.trim();
	return normalized;
}

/** Outcome of counting one occurrence: whether to notify now, and how the condition has stood so far. */
export interface IncidentDecision {
	notify: boolean;
	/** Occurrences counted in this period (the first alert included). */
	count: number;
	/** When this period started; `now - firstAt` is how long the condition has stood. */
	firstAt: number;
	/** The row's pre-call state: this same condition had already alerted the owner and never resolved. */
	standing: boolean;
}

/**
 * The incident's identity in `table`: the key plus its normalized sign, hashed. A sign that differs only in a
 * duration or a long number is the same condition (see `normalizeIncidentError`).
 */
export function incidentSignature(key: string, sign: string): string {
	return createHash("sha256")
		.update(`${key}\n${normalizeIncidentError(sign)}`)
		.digest("hex");
}

/**
 * Counts one occurrence of the (key, normalized sign) condition in `table` and decides whether the owner should be
 * told. Callers keep their own default for `repeatMs` (both 24h today) and their own return projection.
 */
export function countIncident(
	db: Database,
	table: IncidentTable,
	key: string,
	sign: string,
	now: number,
	repeatMs: number,
): IncidentDecision {
	const keyCol = KEY_COLUMN[table];
	const signature = incidentSignature(key, sign);
	const write = db.transaction((): IncidentDecision => {
		const known = db
			.query(
				`SELECT status, count, first_at AS firstAt, alerted_at AS alertedAt FROM ${table} WHERE ${keyCol} = ? AND signature = ?`,
			)
			.get(key, signature) as { status: string; count: number; firstAt: number; alertedAt: number } | null;
		const open = known?.status === "alerted" ? known : null;
		const notify = open === null || now - open.alertedAt >= repeatMs;
		const count = (open?.count ?? 0) + 1;
		const firstAt = open?.firstAt ?? now;
		const alertedAt = notify ? now : open.alertedAt;
		// No upsert: one that ends in an update still uses up an incident id.
		if (known === null)
			insertInto(db, table, { [keyCol]: key, signature, status: "alerted", count, firstAt, lastAt: now, alertedAt });
		else
			db.query(
				`UPDATE ${table} SET status = 'alerted', count = ?, first_at = ?, last_at = ?, alerted_at = ? WHERE ${keyCol} = ? AND signature = ?`,
			).run(count, firstAt, now, alertedAt, key, signature);
		return { notify, count, firstAt, standing: open !== null };
	});
	return write.immediate();
}

/**
 * Marks the key's open incidents resolved, so the same condition re-alerts when it comes back. `last_at` moves to
 * `now`, so a resolution lists at its own time in the recent-incident view. With `signature` only that condition's
 * incident resolves: the key's other open conditions keep standing, for a notice that stood for one of them.
 */
export function resolveIncidents(
	db: Database,
	table: IncidentTable,
	key: string,
	now: number,
	signature?: string,
): void {
	const only = signature === undefined ? "" : " AND signature = ?";
	db.query(
		`UPDATE ${table} SET status = 'resolved', last_at = ? WHERE ${KEY_COLUMN[table]} = ? AND status = 'alerted'${only}`,
	).run(...(signature === undefined ? [now, key] : [now, key, signature]));
}
