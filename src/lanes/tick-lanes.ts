import type { Store } from "../store/db";
import type { LaneRow } from "../store/lane-rows";
import { closedDrawn } from "./sync";

/** A closed lane is remembered as settled only once its last write is this old (a same-millisecond rewrite or a clock set back is never missed). */
const SETTLE_AFTER_MS = 60_000;
const OPEN_LANDING = new Set(["pending", "pr-open", "blocked", "merged-not-pushed"]);
const OPEN_PR = new Set(["asking", "published"]);

/**
 * A closed lane the tick has nothing left to do for: no terminal attach to take back, no landing or PR to follow, and
 * its thread name, root and status message already show what `syncLane` would draw. (Read `LaneManager.tick()`: each
 * step it takes for a closed lane starts from one of these.)
 */
export function closedSettled(lane: LaneRow): boolean {
	return (
		lane.status === "closed" &&
		lane.meta.attach === undefined &&
		!OPEN_LANDING.has(lane.meta.land?.state ?? "") &&
		!OPEN_PR.has(lane.meta.pr?.state ?? "") &&
		lane.meta.renderedThreadWord === "done" &&
		closedDrawn(lane)
	);
}

/**
 * The lanes the lane tick walks, oldest first: every open lane and each closed lane not known to be settled. A settled
 * closed lane is remembered by its `updated_at` (`store.settledLanes`) and its JSON is not read again until the row
 * changes. The store forgets a lane on any write to it, which also covers a patch that leaves a closed lane's
 * `updated_at` alone (the daemon is the only writer of lane rows). The first read after a start reads every lane.
 * `remember: false` (the orphan check, which only wants the attached lanes) leaves the memory as it is, so a lane's
 * first walk by the sweep is the one that finds it settled.
 */
export function tickLanes(store: Store, now: number, remember = true): LaneRow[] {
	const lanes = store.listLanes({ settled: store.settledLanes });
	for (const lane of remember ? lanes : []) {
		if (lane.status === "closed" && now - lane.updatedAt >= SETTLE_AFTER_MS && closedSettled(lane))
			store.settledLanes.set(lane.name, lane.updatedAt);
	}
	return lanes;
}
