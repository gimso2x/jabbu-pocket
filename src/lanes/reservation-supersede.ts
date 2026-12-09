import type { LaneManagerDeps } from "./manager-types";

/**
 * A lane started under a `waiting`/`ready` reservation's title in the same repository is that reservation's work:
 * the reservation is cancelled (naming the lane) so its later ▶ cannot open the same work twice.
 */
export function supersedeLaneReservations(
	deps: Pick<LaneManagerDeps, "store" | "log">,
	lane: { repo: string; title: string; name: string },
): void {
	for (const reservation of deps.store.listLaneReservations(["waiting", "ready"])) {
		if (reservation.repo !== lane.repo || reservation.startArgs.title !== lane.title) continue;
		if (deps.store.moveLaneReservation(reservation.id, ["waiting", "ready"], "cancelled", { laneName: lane.name }))
			deps.log.info("lane_reservation_superseded", { reservation: reservation.id, lane: lane.name });
	}
}
