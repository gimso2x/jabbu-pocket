import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { writeFileAtomic } from "../atomic-write";
import type { Logger } from "../log";

/**
 * The improvement-candidate ledger (`<workspace>/candidates.jsonl`): one JSON line per event, appended by the
 * self-retro (`seen`) and by the daemon pass (`proposed`/`approved`/`rejected`). This module owns the ledger
 * format — parsing and compaction — so the pass in `./candidates.ts` never re-reads history that can no longer
 * become due.
 */

export type CandidateKind = "rule" | "fix" | "persona";

export type LedgerEvent =
	| {
			v: 1;
			ts: string;
			key: string;
			event: "seen";
			day: string;
			kind: CandidateKind;
			evidence: string;
			summary: string;
	  }
	| { v: 1; ts: string; key: string; event: "proposed"; via: "log" | "card"; ref?: string }
	| { v: 1; ts: string; key: string; event: "failed" }
	| { v: 1; ts: string; key: string; event: "approved"; experiment: string }
	| { v: 1; ts: string; key: string; event: "rejected" };

export const DAY_MS = 86_400_000;
const KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const KINDS: Record<string, true> = { rule: true, fix: true, persona: true };
const INCIDENT_TOKEN = /(?:^|-)(?:[tle]-20\d{6}-\d{2,3}|20\d{2}-?\d{2}-?\d{2}|(?:pr|issue)-\d+)(?=-|$)/g;

const str = (value: unknown): value is string => typeof value === "string";

/**
 * Normalizes a kebab-case candidate key to a cause-class key by stripping one-off incident tokens
 * (dates, `t-/l-/e-` ids, `pr-/issue-` numbers). Returns undefined if invalid or no cause class remains.
 */
export function normalizeCandidateKey(raw: string): string | undefined {
	if (!KEY.test(raw)) return undefined;
	let key = raw;
	for (;;) {
		const next = key.replace(INCIDENT_TOKEN, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
		if (next === key) break;
		key = next;
	}
	if (key === "" || /^\d+$/.test(key) || !KEY.test(key)) return undefined;
	return key;
}

/** One line to an event, or undefined for anything malformed (wrong `v`, unknown event, missing field). */
function parseLine(line: string): LedgerEvent | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const r = raw as Record<string, unknown>;
	if (r.v !== 1 || !str(r.ts) || Number.isNaN(Date.parse(r.ts)) || !str(r.key)) return undefined;
	const key = normalizeCandidateKey(r.key);
	if (key === undefined) return undefined;
	const base = { v: 1 as const, ts: r.ts, key };
	switch (r.event) {
		case "seen":
			if (!str(r.day) || !DAY.test(r.day) || Number.isNaN(Date.parse(`${r.day}T00:00:00Z`))) return undefined;
			if (!str(r.kind) || KINDS[r.kind] !== true || !str(r.summary)) return undefined;
			if (r.evidence !== undefined && !str(r.evidence)) return undefined;
			return {
				...base,
				event: "seen",
				day: r.day,
				kind: r.kind as CandidateKind,
				evidence: r.evidence ?? "",
				summary: r.summary,
			};
		case "proposed":
			if (r.via !== "log" && r.via !== "card") return undefined;
			return { ...base, event: "proposed", via: r.via, ...(str(r.ref) ? { ref: r.ref } : {}) };
		case "failed":
			return { ...base, event: "failed" };
		case "approved":
			if (!str(r.experiment)) return undefined;
			return { ...base, event: "approved", experiment: r.experiment };
		case "rejected":
			return { ...base, event: "rejected" };
		default:
			return undefined;
	}
}

/** The ledger text to events in file order; blank, broken and other-version lines are skipped, never thrown. */
export function parseLedger(text: string): LedgerEvent[] {
	const events: LedgerEvent[] = [];
	for (const line of text.split("\n")) {
		const event = line.trim() === "" ? undefined : parseLine(line);
		if (event !== undefined) events.push(event);
	}
	return events;
}

/** A ledger over this many bytes is abnormal (a healthy one is a few KiB); worth a warn, not a refusal. */
export const MAX_LEDGER_BYTES = 1_048_576;

/**
 * Compacts the candidate ledger in place and returns the events that remain, in file order.
 *
 * The ledger is append-only and every pass re-reads it whole, so without pruning it grows forever and each
 * 5-minute sweep pays O(ledger). A line is kept only if it can still change a future fold:
 * - `seen` whose day is inside the window (plus one day of margin for clock skew), plus the latest `seen` per
 *   key even when old — the fold takes kind/summary/evidence from it, so dropping it would change the note text;
 * - the latest `proposed` per key — dropping it would end a snooze early (a key proposed, then rejected twice,
 *   is due again after the snooze only because its status is still `proposed`);
 * - the latest `failed` per key — a failed card request reopens the candidate, so dropping it would re-snooze
 *   the key for `snoozeDays` (the card never showed, yet the kept `proposed` would hide it);
 * - the FIRST `approved` per key — the fold stops reading a key at its first `approved`, so every later line of
 *   that key is dead and dropped, and "latest" above is taken over the live prefix up to that first `approved`
 *   (a key approved twice only ever folds its first);
 * - every `rejected` — denials are owner-paced and few, and the count decides whether a key can ever return
 *   (twice-rejected never does);
 * - each key's first line, whatever its event — the fold orders candidates by first occurrence and reads a first
 *   `seen` before an `approved`, so dropping it would reorder the fold (a `dueCandidates` tie at the cap raises a
 *   different card) or vanish an approved key whose later `seen` lines the fold's approved-guard skips.
 * Blank and malformed lines are dropped; they are skipped by the fold anyway. Kept lines are written back
 * byte-identical (the raw line, not a re-serialisation), so fields the parser does not know survive.
 *
 * The live file stays append-only in spirit: the compacted content is written to a temp file in the same
 * directory and atomically renamed over it, so a crash mid-write never leaves a torn ledger. The file is
 * re-statted (size + mtime) before the temp file is written and once more immediately before the rename; if a
 * concurrent writer appended since the read — the self-retro child appends `seen` lines directly — the
 * compaction is skipped with a warn and retried on the next pass, so no appended line is lost. The final
 * re-stat shrinks the race window to the stat→rename syscall gap; closing that gap needs a lock shared with
 * appenders, which is a separate design change. `beforeCommit` (test seam) runs after the temp file is written,
 * before the final re-stat. If the write fails the old file is left alone and the pass continues on the parsed
 * events with a warn; a read failure still throws, exactly as a plain read of the ledger would.
 */
export function compactLedger(
	path: string,
	now: number,
	cfg: { windowDays: number },
	log: Logger,
	beforeRename?: () => void,
	beforeCommit?: () => void,
): LedgerEvent[] {
	const before = statSync(path);
	const text = readFileSync(path, "utf8");
	const bytesBefore = Buffer.byteLength(text);
	if (bytesBefore > MAX_LEDGER_BYTES) log.warn("candidate_ledger_large", { bytes: bytesBefore });
	const rawLines = text === "" ? [] : text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
	// A `seen` counts while its day is inside `now − windowDays`; one extra day of margin keeps a line whose
	// day crossed the cutoff only because the clock moved since the last pass.
	const cutoff = now - (cfg.windowDays + 1) * DAY_MS;
	const firstOfKey = new Map<string, number>();
	const firstApproved = new Map<string, number>();
	const parsed = rawLines.map((line) => (line.trim() === "" ? undefined : parseLedger(line)[0]));
	parsed.forEach((event, index) => {
		if (event === undefined) return;
		if (!firstOfKey.has(event.key)) firstOfKey.set(event.key, index);
		if (event.event === "approved" && !firstApproved.has(event.key)) firstApproved.set(event.key, index);
	});
	// The live region of a key ends at its first `approved` (the fold reads no further). "Latest" is over that prefix.
	const liveEnd = (key: string): number => firstApproved.get(key) ?? Number.POSITIVE_INFINITY;
	const latestSeen = new Map<string, number>();
	const latestProposed = new Map<string, number>();
	const latestFailed = new Map<string, number>();
	parsed.forEach((event, index) => {
		if (event === undefined || index > liveEnd(event.key)) return;
		if (event.event === "seen") latestSeen.set(event.key, index);
		else if (event.event === "proposed") latestProposed.set(event.key, index);
		else if (event.event === "failed") latestFailed.set(event.key, index);
	});
	const kept: LedgerEvent[] = [];
	const keptLines: string[] = [];
	let dropped = 0;
	parsed.forEach((event, index) => {
		const line = rawLines[index];
		if (line === undefined) return;
		const keep =
			event !== undefined &&
			(firstOfKey.get(event.key) === index ||
				event.event === "rejected" ||
				(event.event === "approved" && firstApproved.get(event.key) === index) ||
				(index <= liveEnd(event.key) &&
					((event.event === "seen" &&
						(Date.parse(`${event.day}T00:00:00Z`) >= cutoff || latestSeen.get(event.key) === index)) ||
						(event.event === "proposed" && latestProposed.get(event.key) === index) ||
						(event.event === "failed" && latestFailed.get(event.key) === index))));
		if (keep) {
			kept.push(event);
			keptLines.push(line);
		} else {
			dropped += 1;
		}
	});
	if (dropped === 0) return kept;
	const compacted = keptLines.length === 0 ? "" : `${keptLines.join("\n")}\n`;
	beforeRename?.();
	const after = statSync(path);
	if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
		log.warn("candidate_ledger_compact_skipped", { bytesBefore, bytesAfter: after.size });
		return kept;
	}
	// The temp file is written after this stat, so an append landing in between is still invisible here: stat
	// once more immediately before the rename and skip instead of losing the line.
	let raced = false;
	let racedBytes = 0;
	try {
		writeFileAtomic(path, compacted, {
			beforeRename: () => {
				beforeCommit?.();
				const latest = statSync(path);
				if (latest.size !== after.size || latest.mtimeMs !== after.mtimeMs) {
					raced = true;
					racedBytes = latest.size;
					throw new Error("candidate_ledger_compact_skipped");
				}
			},
		});
	} catch (error) {
		if (raced) {
			log.warn("candidate_ledger_compact_skipped", { bytesBefore, bytesAfter: racedBytes });
			return kept;
		}
		log.warn("candidate_ledger_compact_failed", { error: String(error) });
		return kept;
	}
	log.info("candidate_ledger_compacted", {
		kept: kept.length,
		dropped,
		bytesBefore,
		bytesAfter: Buffer.byteLength(compacted),
	});
	return kept;
}

/** Appends one event line; a ledger whose last line lacks its newline gets one first so the lines do not fuse. */
export function appendEvent(path: string, event: LedgerEvent): void {
	let prefix = "";
	if (existsSync(path)) {
		const fd = openSync(path, "r");
		try {
			const { size } = fstatSync(fd);
			const last = Buffer.alloc(1);
			if (size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a) prefix = "\n";
		} finally {
			closeSync(fd);
		}
	}
	appendFileSync(path, `${prefix}${JSON.stringify(event)}\n`);
}
