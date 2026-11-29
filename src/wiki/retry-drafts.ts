import type { LaneRow } from "../lanes/status";
import type { Store } from "../store/db";

/**
 * Retries task/lane notes whose write failed: the draft is kept until it is sent, so a broken wiki client no longer
 * loses the note after the 3-day backfill window. Only units that still have a `draft` are re-driven (`taskDone` /
 * `laneLanded` still guard on the unit being closed, so a draft saved before the landing is not sent early). Tasks
 * are only re-driven when closed since `since` — the retry covers the retention horizon; an older task draft is kept
 * but not re-driven. Lanes have no age bound: every landed lane still holding a draft is re-driven. Runs on every
 * `flushTurns`. The `jabbu-task-` / `jabbu-lane-` prefixes mirror `src/wiki/notes.ts`.
 */
export async function retryDrafts(
	notes: { taskDone(taskId: string): Promise<void>; laneLanded(lane: LaneRow): Promise<void> },
	store: Pick<Store, "wikiNoteState" | "listLanes"> & { tasks: Pick<Store["tasks"], "listDoneSince"> },
	since: number,
): Promise<void> {
	for (const row of store.tasks.listDoneSince(since)) {
		if (store.wikiNoteState(`jabbu-task-${row.taskId}`)?.state !== "draft") continue;
		await notes.taskDone(row.taskId);
	}
	for (const lane of store.listLanes()) {
		const laneId = lane.meta.laneId;
		if (laneId === undefined || lane.meta.land?.state !== "landed") continue;
		if (store.wikiNoteState(`jabbu-lane-${laneId}`)?.state !== "draft") continue;
		await notes.laneLanded(lane);
	}
}
