import { cutCodePointSafe } from "../channel/text";
import { MAX_BRIEF_CHARS } from "./manager-constants";
import type { LaneReservation } from "./reservations";
import { parseLaneScope } from "./scope";
import type { LaneRow } from "./status";
import { parseLaneAcceptance } from "./worktree";

/**
 * The crash-window recovery match for a `started` reservation left without its lane (qa-x #70): the lane the dead
 * `start` opened, if its registry row exists. Title + repository + origin alone hands the same first row to every
 * reservation with the same title, so the frozen start args narrow it — the brief (cut the way `start` stores it), the
 * scope and the acceptance — lanes already named by another `started` reservation are skipped, and among the rest the
 * earliest-started lane wins rather than list order (r47 L-F6). A manually started lane with the same title but a
 * different brief or scope no longer matches. The returned lane is added to `claimed`, so the next reservation never
 * gets the same lane. Fully exact matching is impossible for a crash window: this only narrows the heuristic.
 */
export function claimRecoveryLane(
	reservation: LaneReservation,
	lanes: readonly LaneRow[],
	claimed: Set<string>,
): LaneRow | undefined {
	const scope = parseLaneScope(reservation.startArgs.scope);
	const acceptance = parseLaneAcceptance(reservation.startArgs.acceptance);
	if (!scope.ok || !acceptance.ok) return undefined;
	const rawBrief = reservation.startArgs.brief;
	const brief = rawBrief === undefined ? undefined : typeof rawBrief === "string" ? rawBrief.trim() : null;
	if (brief === null) return undefined;
	const scopeKey = JSON.stringify(scope.value);
	const acceptanceKey = JSON.stringify(acceptance.value);
	const candidates = lanes.filter(
		(row) =>
			!claimed.has(row.name) &&
			row.meta.parentOrigin === reservation.originKey &&
			row.meta.repo === reservation.repo &&
			row.title === reservation.startArgs.title &&
			row.meta.startedAt >= reservation.createdAt &&
			briefMatches(row.meta.brief, brief) &&
			JSON.stringify(row.meta.scope ?? []) === scopeKey &&
			JSON.stringify(row.meta.acceptance ?? []) === acceptanceKey,
	);
	candidates.sort((a, b) => a.meta.startedAt - b.meta.startedAt || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const found = candidates[0];
	if (found !== undefined) claimed.add(found.name);
	return found;
}

/**
 * A lane stores no brief when it started without one, and only the first `MAX_BRIEF_CHARS` of a longer one (plus a cut
 * note): the stored row starts with that cut. Shared with `supersedeLaneReservations`, which narrows the same way.
 */
export function briefMatches(metaBrief: string | undefined, brief: string | undefined): boolean {
	if (brief === undefined || brief === "") return metaBrief === undefined;
	if (metaBrief === undefined) return false;
	if (metaBrief === brief) return true;
	return brief.length > MAX_BRIEF_CHARS && metaBrief.startsWith(cutCodePointSafe(brief, MAX_BRIEF_CHARS));
}
