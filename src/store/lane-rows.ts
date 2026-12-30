import type { LaneMeta } from "./lane-meta";
import { col, json, type RowOf, Table } from "./table";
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

export const LANES = new Table("lanes", {
	name: col<string>("TEXT PRIMARY KEY"),
	title: col<string>("TEXT NOT NULL"),
	threadRef: col<string>("TEXT NOT NULL UNIQUE"),
	originKey: col<string>("TEXT NOT NULL UNIQUE"),
	cwd: col<string>("TEXT NOT NULL"),
	sessionDir: col<string>("TEXT NOT NULL"),
	status: col<LaneStatus>(`TEXT NOT NULL DEFAULT 'working'
		CHECK (status IN ('working','done-claimed','not-done','paused','closed'))`),
	history: json<LaneHistoryEntry[]>("history", "TEXT NOT NULL DEFAULT '[]'"),
	meta: json<LaneMeta>("meta", "TEXT NOT NULL DEFAULT '{}'"),
	createdAt: col<number>("INTEGER NOT NULL"),
	updatedAt: col<number>("INTEGER NOT NULL"),
});
export type LaneRow = RowOf<typeof LANES>;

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

export const LANE_RESERVATIONS = new Table("lane_reservations", {
	id: col<number>("INTEGER PRIMARY KEY"),
	originKey: col<string>("TEXT NOT NULL"),
	/** The conversation the reservation was made in: where its cards and notices go. */
	threadRef: col<string>("TEXT NOT NULL"),
	repo: col<string>("TEXT NOT NULL"),
	after: json<string[]>("after_json"),
	/** The `jabbu_work_start` arguments frozen at reservation time (`manager.start` input without `parentOrigin`). */
	startArgs: json<Record<string, unknown>>("start_args_json"),
	state: col<ReservationState>(`TEXT NOT NULL DEFAULT 'waiting'
		CHECK (state IN ('waiting','ready','started','cancelled','expired'))`),
	/** Signature of the last blocker notice posted, so one blocker is announced once; null when none stands. */
	notice: col<string | null>("TEXT"),
	/** The lane a `started` reservation opened. */
	laneName: col<string | null>("TEXT"),
	createdAt: col<number>("INTEGER NOT NULL"),
	expiresAt: col<number>("INTEGER NOT NULL"),
});
export type LaneReservation = RowOf<typeof LANE_RESERVATIONS>;
