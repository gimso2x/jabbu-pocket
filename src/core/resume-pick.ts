import { pickSession, type SavedSession } from "./sessions";

/** Files of the last `/resume-jabbu` list shown per origin, so a number picks the session the owner saw. */
const resumeSnapshots = new Map<string, string[]>();

/** A number resolves against the displayed snapshot when it still matches the fresh listing, else the fresh listing. */
export function pickResumeSession(sessions: SavedSession[], arg: string, originKey: string): SavedSession | undefined {
	if (!/^\d+$/.test(arg)) return pickSession(sessions, arg);
	const snapshot = resumeSnapshots.get(originKey);
	const live = snapshot?.some((file) => sessions.some((session) => session.file === file)) ?? false;
	if (!live || snapshot === undefined) return pickSession(sessions, arg);
	const file = snapshot[Number(arg) - 1];
	if (file !== undefined) return sessions.find((session) => session.file === file);
	// An id prefix can start with digits ("1111"): fall back only when the number cannot index the fresh list either.
	return Number(arg) > sessions.length ? pickSession(sessions, arg) : undefined;
}

/** Records the files a `/resume-jabbu` list just showed, so a later number picks the session the owner saw. */
export function recordResumeSnapshot(originKey: string, sessions: readonly SavedSession[]): void {
	resumeSnapshots.set(
		originKey,
		sessions.map((session) => session.file),
	);
}
