import type { LaneManagerDeps } from "./manager-types";
import { briefMatches } from "./recovery-match";
import type { LaneReservation } from "./reservations";
import { parseLaneScope } from "./scope";
import type { LaneRow } from "./status";
import { parseLaneAcceptance } from "./worktree";

/**
 * A lane started under a `waiting`/`ready` reservation's title in the same repository is that reservation's work:
 * the reservation is cancelled (naming the lane) so its later ▶ cannot open the same work twice. Title + repository
 * alone is not the work: two titles that truncate to the same 120 chars, or the same title reserved twice for
 * different work, must not cancel each other. The lane row narrows it — the full-title hash, the conversation that
 * started the lane, and, when the lane carries them, the brief, scope and acceptance (the frozen-args narrowing of
 * `claimRecoveryLane`). A lane with no parentOrigin or brief still supersedes on title + hash: that is the
 * pre-#1601 behaviour for a start with no conversation attached.
 */
export function supersedeLaneReservations(deps: Pick<LaneManagerDeps, "store" | "log">, laneName: string): void {
	const lane = deps.store.getLane(laneName);
	if (lane === undefined) return;
	for (const reservation of deps.store.listLaneReservations(["waiting", "ready"])) {
		if (!isSameWork(reservation, lane)) continue;
		if (deps.store.moveLaneReservation(reservation.id, ["waiting", "ready"], "cancelled", { laneName: lane.name }))
			deps.log.info("lane_reservation_superseded", { reservation: reservation.id, lane: lane.name });
	}
}

/** Whether the lane is the reservation's work: same repository, title and full-title hash, and no narrowing field disagrees. */
function isSameWork(reservation: LaneReservation, lane: LaneRow): boolean {
	if (reservation.repo !== lane.meta.repo || reservation.startArgs.title !== lane.title) return false;
	const titleHash = typeof reservation.startArgs.titleHash === "string" ? reservation.startArgs.titleHash : undefined;
	if (titleHash !== lane.meta.titleHash) return false;
	if (lane.meta.parentOrigin !== undefined && lane.meta.parentOrigin !== reservation.originKey) return false;
	const brief = typeof reservation.startArgs.brief === "string" ? reservation.startArgs.brief.trim() : undefined;
	if (lane.meta.brief !== undefined && brief !== undefined && brief !== "" && !briefMatches(lane.meta.brief, brief))
		return false;
	if ((lane.meta.scope ?? []).length > 0) {
		const scope = parseLaneScope(reservation.startArgs.scope);
		if (!scope.ok || JSON.stringify(scope.value) !== JSON.stringify(lane.meta.scope)) return false;
	}
	if ((lane.meta.acceptance ?? []).length > 0) {
		const acceptance = parseLaneAcceptance(reservation.startArgs.acceptance);
		if (!acceptance.ok || JSON.stringify(acceptance.value) !== JSON.stringify(lane.meta.acceptance)) return false;
	}
	return true;
}
