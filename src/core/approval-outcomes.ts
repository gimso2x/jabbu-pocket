/** A settled approval's word and badge tone (list and panel). Shipped to the page like `TURN_LABELS`. */
export const APPROVAL_OUTCOMES: Record<string, [string, string]> = {
	approved: ["승인", "is-success"],
	denied: ["거절", "is-danger"],
	expired: ["만료", "is-warning"],
	replied: ["답장", "is-info"],
};

/** One canonical word per settled approval outcome, shared by the trace view and the morning brief. */
export const APPROVAL_OUTCOME_WORDS: Record<string, string> = Object.fromEntries(
	Object.entries(APPROVAL_OUTCOMES).map(([key, [word]]) => [key, word]),
);
