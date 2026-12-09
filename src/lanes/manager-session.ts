// The lane session's terminal hand-over surface (`manager-types.ts` re-exports it; moved out to keep the deps
// file within the size ratchet).

/** What `jabbu-pocket lanes attach` gets: the file the terminal omp resumes, in the lane's cwd and session dir. */
export type LaneAttachOutcome =
	| { ok: true; sessionFile: string; cwd: string; sessionDir: string }
	| { ok: false; error: string };
