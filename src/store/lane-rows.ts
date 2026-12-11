import type { LaneMeta } from "./lane-meta";
import { StoreError } from "./transitions";

/** Work lane states: `closed` only via a verified done claim; `paused` is the owner's hold, or the code's after an unanswered integrity card (`pausedBy`); turn aborted, autonomous actions wait. */
export type LaneStatus = "working" | "done-claimed" | "not-done" | "paused" | "closed";

export interface LaneHistoryEntry {
	at: number;
	event: string;
	detail?: string;
	sha?: string;
}

/**
 * Where a closed worktree lane stands with its merge: `pending` waits for the owner's `머지`/`폐기` (or for the landing that
 * already began, `requestedBy`), `blocked` needs the owner (dirty checkout, twice not fast-forward), `landed` is merged
 * and pushed (`cleanup` names what was not cleaned up), `merged-not-pushed` is merged with the push refused, `discarded`
 * dropped the worktree and branch unmerged. Only `pending` and `blocked` take a merge or a discard.
 */
export type LaneLandState = "pending" | "pr-open" | "landed" | "merged-not-pushed" | "blocked" | "discarded";

export interface LaneRow {
	name: string;
	title: string;
	threadRef: string;
	originKey: string;
	cwd: string;
	sessionDir: string;
	status: LaneStatus;
	history: LaneHistoryEntry[];
	meta: LaneMeta;
	createdAt: number;
	updatedAt: number;
}

const ALLOWED: Record<LaneStatus, readonly LaneStatus[]> = {
	// An open lane whose worktree vanished goes `not-done` without a claim: it can neither continue nor be verified.
	working: ["done-claimed", "paused", "not-done"],
	"done-claimed": ["closed", "not-done", "working", "paused"],
	// `closed`: work merged into the base branch outside the lane (`#closeIfLandedOutside`).
	"not-done": ["done-claimed", "working", "paused", "closed"],
	paused: ["working", "done-claimed", "not-done"],
	closed: ["working"],
};

export function assertLaneTransition(from: LaneStatus, to: LaneStatus): void {
	if (!ALLOWED[from].includes(to)) throw new StoreError("invalid_transition", `lane ${from} -> ${to}`);
}

export type ReservationState = "waiting" | "ready" | "started" | "cancelled" | "expired";

export interface LaneReservation {
	id: number;
	originKey: string;
	/** The conversation the reservation was made in: where its cards and notices go. */
	threadRef: string;
	repo: string;
	after: string[];
	/** The `jabbu_work_start` arguments frozen at reservation time (`manager.start` input without `parentOrigin`). */
	startArgs: Record<string, unknown>;
	state: ReservationState;
	/** Signature of the last blocker notice posted, so one blocker is announced once; null when none stands. */
	notice: string | null;
	/** The lane a `started` reservation opened. */
	laneName: string | null;
	createdAt: number;
	expiresAt: number;
}
