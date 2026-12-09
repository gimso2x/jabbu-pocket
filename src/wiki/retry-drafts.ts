import type { Store } from "../store/db";
import type { LaneRow } from "../store/lane-rows";

/**
 * Retries task/lane notes whose write failed: the draft is kept until it is sent, so a broken wiki client no longer
 * loses the note after the 3-day backfill window. Only units that still have a `draft` are re-driven (`taskDone` /
 * `laneLanded` still guard on the unit being closed, so a draft saved before the landing is not sent early). Tasks
 * are re-driven from their kept drafts with no age bound — a draft is never pruned, so the retry must not stop at
 * the 30-day retention horizon either. Lanes have no age bound: every landed lane still holding a draft is
 * re-driven. Runs on every `flushTurns`. The `jabbu-task-` / `jabbu-lane-` prefixes mirror `src/wiki/notes.ts`.
 */
export async function retryDrafts(
	notes: { taskDone(taskId: string): Promise<void>; laneLanded(lane: LaneRow): Promise<void> },
	store: Pick<Store, "wikiNoteState" | "listLanes" | "listDraftWikiNotes">,
): Promise<void> {
	for (const sourceId of store.listDraftWikiNotes("jabbu-task-")) {
		await notes.taskDone(sourceId.slice("jabbu-task-".length));
	}
	for (const lane of store.listLanes()) {
		const laneId = lane.meta.laneId;
		if (laneId === undefined || lane.meta.land?.state !== "landed") continue;
		if (store.wikiNoteState(`jabbu-lane-${laneId}`)?.state !== "draft") continue;
		await notes.laneLanded(lane);
	}
}
