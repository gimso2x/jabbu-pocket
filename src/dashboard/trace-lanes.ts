import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import type { LaneHistoryEntry, LaneMeta, LaneStatus } from "../lanes/status";
import { readTierConfidence } from "../tasks/docs";
import { maskText } from "./trace-transcript";

/** One `lanes` row of the turn window whose `meta` and `history` read as the shapes the trace uses. */
export interface TraceLaneRow {
	name: string;
	status: LaneStatus;
	session_dir: string;
	created_at: number;
	meta: LaneMeta;
	history: LaneHistoryEntry[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const stringOrAbsent = (value: unknown): boolean => value === undefined || typeof value === "string";

/** `meta` an object whose text fields the trace reads are text; `history` an array of `{at: number, event: string}`.
 * `host` is display-only, so it is not shape-gated here: a corrupt value degrades to absent in `laneTraceInfo`. */
function shaped(meta: unknown, history: unknown): meta is LaneMeta {
	return (
		isObject(meta) &&
		["laneId", "parentOrigin", "workerModel", "tier", "tierReason"].every((key) => stringOrAbsent(meta[key])) &&
		Array.isArray(history) &&
		history.every((entry) => isObject(entry) && typeof entry.at === "number" && typeof entry.event === "string")
	);
}

/** The tier facts of a lane row the trace worker card shows, plus the remote host (`dispatchHosts` name; absent on a local lane). */
export interface LaneTierInfo {
	tier: string | null;
	tierReason: string | null;
	tierConfidence: number | null;
	host?: string;
}

/** The trace worker facts of a lane row: its tier judgement, plus the remote host of a remote lane. A corrupt
 * (non-string) `host` degrades to absent — the host is display-only and must never hide the row. */
export function laneTraceInfo(meta: LaneMeta): LaneTierInfo {
	return {
		tier: meta.tier ?? null,
		tierReason: meta.tierReason === undefined ? null : maskText(meta.tierReason),
		tierConfidence: readTierConfidence(meta.tierConfidence),
		...(typeof meta.host === "string" ? { host: meta.host } : {}),
	};
}

/**
 * The lanes created in `[from, to)`, plus `working` lanes created earlier: a long-lived lane works across turns,
 * so creation alone cannot say whether it belongs to this turn (its activity is checked by the caller). A row
 * whose `meta` or `history` is not JSON, or parses to another shape, is left out and counted in `skipped`: its
 * parent origin cannot be read, so the trace cannot say whether it was this turn's worker, and the caller shows
 * that the list may be incomplete.
 */
export function readTraceLanes(db: Database, from: number, to: number): { lanes: TraceLaneRow[]; skipped: number } {
	const rows = db
		.query<Omit<TraceLaneRow, "meta" | "history"> & { meta: string; history: string }, [number, number]>(
			"SELECT name, status, history, meta, session_dir, created_at FROM lanes WHERE created_at < ? AND (created_at >= ? OR status = 'working')",
		)
		.all(to, from);
	const lanes: TraceLaneRow[] = [];
	for (const row of rows) {
		try {
			const meta: unknown = JSON.parse(row.meta);
			const history: unknown = JSON.parse(row.history);
			if (shaped(meta, history)) {
				lanes.push({ ...row, meta, history: history as LaneHistoryEntry[] });
			}
		} catch {
			// not JSON: counted below
		}
	}
	return { lanes, skipped: rows.length - lanes.length };
}

/** A lane created before the turn worked inside it: still `working`, with a history event or a session write in-window. */
export function laneActiveInWindow(lane: TraceLaneRow, from: number, to: number, file: string | undefined): boolean {
	if (lane.status !== "working") return false;
	if (lane.history.some((entry) => entry.at >= from && entry.at < to)) return true;
	if (file === undefined) return false;
	try {
		const mtime = statSync(file).mtimeMs;
		return mtime >= from && mtime < to;
	} catch {
		return false;
	}
}
