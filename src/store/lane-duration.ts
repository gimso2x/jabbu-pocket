import type { Database } from "bun:sqlite";
import type { LaneRisk } from "../lane-meta-deps";

/** How far back turn-duration samples reach, and at most how many (newest first). */
export const TURN_SAMPLE_WINDOW_MS = 30 * 24 * 60 * 60_000;
export const TURN_SAMPLE_LIMIT = 200;

/**
 * Open-to-close durations (ms) of the lanes closed in the last 30 days, newest first, at most 200 ({@link TURN_SAMPLE_LIMIT}):
 * `updated_at - created_at` of a `closed` lane, so a reopened lane is no sample until it closes again.
 * `updated_at` of a closed lane is its close time: `writeLane` does not move it while the lane stays closed.
 */
export function laneDurationSamples(db: Database, now: number): number[] {
	const rows = db
		.query(
			"SELECT updated_at - created_at AS ms FROM lanes WHERE status = 'closed' AND updated_at >= ? ORDER BY updated_at DESC LIMIT ?",
		)
		.all(now - TURN_SAMPLE_WINDOW_MS, TURN_SAMPLE_LIMIT) as Array<{ ms: number }>;
	return rows.map((row) => row.ms);
}

/**
 * Creation-to-first-claim durations (ms) per risk level, of the lanes closed in the last 30 days. Discarded lanes,
 * lanes that never claimed and rows that cannot be read are no samples; a lane without a risk counts as `unrated`.
 */
export function laneClaimSamples(db: Database, now: number, unrated: LaneRisk): Map<LaneRisk, number[]> {
	const rows = db
		.query("SELECT created_at, history, meta FROM lanes WHERE status = 'closed' AND updated_at >= ?")
		.all(now - TURN_SAMPLE_WINDOW_MS) as Array<{ created_at: number; history: string; meta: string }>;
	const samples = new Map<LaneRisk, number[]>();
	for (const row of rows) {
		try {
			const meta = JSON.parse(row.meta) as { risk?: LaneRisk; land?: { state?: string } };
			if (meta.land?.state === "discarded") continue;
			const history = JSON.parse(row.history) as Array<{ at: number; event: string }>;
			const claimedAt = history.find((entry) => entry.event === "claim")?.at;
			if (typeof claimedAt !== "number" || !(claimedAt >= row.created_at)) continue;
			const risk = meta.risk ?? unrated;
			const list = samples.get(risk) ?? [];
			list.push(claimedAt - row.created_at);
			samples.set(risk, list);
		} catch {
			// A broken row is no sample.
		}
	}
	return samples;
}
