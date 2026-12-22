import type { Store } from "../store/db";
import type { LaneRow } from "../store/lane-rows";

/**
 * Retries lane notes whose write failed: the draft is kept until it is sent, so a broken wiki client no longer loses
 * the note. Only lanes that still have a `draft` are re-driven (`laneLanded` still guards on the lane being landed, so
 * a draft saved before the landing is not sent early). There is no age bound: every landed lane still holding a draft
 * is re-driven. Runs on every `WikiNotes.flush`. The `jabbu-lane-` prefix mirrors `src/wiki/notes.ts`.
 */
export async function retryDrafts(
	notes: { laneLanded(lane: LaneRow): Promise<void> },
	store: Pick<Store, "wikiNoteState" | "listLanes">,
): Promise<void> {
	for (const lane of store.listLanes()) {
		const laneId = lane.meta.laneId;
		if (laneId === undefined || lane.meta.land?.state !== "landed") continue;
		if (store.wikiNoteState(`jabbu-lane-${laneId}`)?.state !== "draft") continue;
		await notes.laneLanded(lane);
	}
}
