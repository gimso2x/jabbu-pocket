import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../atomic-write";
import { skipsLine } from "./session-line-gate";
import { parseSessionLine, staysInDir } from "./session-tail";

const MODEL_CHANGE_NEEDLE = ['"model_change"']; // the record's type as `JSON.stringify` writes it: the text is enough

/** What `healSessionModelFile` changed: the patched file and the model swap it made. */
export interface HealedSessionModel {
	file: string;
	/** The dead model of the `model_change` omp restores from. */
	from: string;
	/** The live fallback the record was rewritten to. */
	to: string;
}

/** A session file as omp's listing sorts it. */
export type ListedSession = { mtimeMs: number; createdMs: number; name: string };

/**
 * Whether `a` lists before `b` in omp's own session listing order — mtime descending, then creation time descending,
 * then path descending (pi-coding-agent dist session listing sort `t.path.localeCompare(e.path)`; its `open_session`
 * resumes the first non-empty session of that order).
 */
export function listsBefore(a: ListedSession, b: ListedSession): boolean {
	if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs > b.mtimeMs;
	if (a.createdMs !== b.createdMs) return a.createdMs > b.createdMs;
	return a.name.localeCompare(b.name) > 0;
}

/**
 * The session file omp resumes for a session dir: the first non-empty `*.jsonl` of {@link listsBefore}. jabbu keeps one active
 * session per epoch dir, so the newest file is the resumed one. A `.jsonl` that is not a regular file (a FIFO a child
 * left there), or an empty one omp's `open_session` skips, is no session: opening a FIFO would block the reader (qa-l #78),
 * and resuming a link out of the dir would read (and heal) another origin's session, like `listSavedSessions` guards.
 */
export function newestSessionFile(sessionDir: string): string | undefined {
	const sessions: Array<ListedSession & { file: string }> = [];
	for (const name of readdirSync(sessionDir)) {
		if (!name.endsWith(".jsonl")) continue;
		const file = join(sessionDir, name);
		const stat = statSync(file, { throwIfNoEntry: false });
		if (!stat?.isFile() || stat.size === 0 || stat.nlink > 1 || !staysInDir(file, sessionDir)) continue;
		sessions.push({ file, mtimeMs: stat.mtimeMs, createdMs: stat.birthtimeMs, name });
	}
	let current = sessions.reduce<(typeof sessions)[number] | undefined>(
		(best, listed) => (best === undefined || listsBefore(listed, best) ? listed : best),
		undefined,
	);
	if (current === undefined) return undefined;
	// omp restores the end of a continuation chain (`findRecentSessionContinuation`): a file whose header names the
	// current one in `continuationOf` is its successor, even when its mtime is older.
	const headers = new Map(sessions.map((listed) => [listed.file, readSessionHeader(listed.file)]));
	const visited = new Set<string>();
	while (!visited.has(current.file)) {
		visited.add(current.file);
		const id = headers.get(current.file)?.id;
		if (id === undefined) break;
		let next: (typeof sessions)[number] | undefined;
		for (const listed of sessions) {
			if (visited.has(listed.file) || headers.get(listed.file)?.continuationOf !== id) continue;
			if (next === undefined || listsBefore(listed, next)) next = listed;
		}
		if (next === undefined) break;
		current = next;
	}
	return current.file;
}

const HEADER_READ_BYTES = 64 * 1024;

/** `id` and `continuationOf` of a session file's header record (a title line may precede it); none found or unreadable yields neither. */
function readSessionHeader(file: string): { id?: string; continuationOf?: string } {
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const buffer = Buffer.alloc(HEADER_READ_BYTES);
		const read = readSync(fd, buffer, 0, HEADER_READ_BYTES, 0);
		const lines = buffer.toString("utf8", 0, read).split("\n");
		// A full chunk may end mid-record, so its last piece is dropped; a short read reached the end of the file.
		if (read === HEADER_READ_BYTES) lines.pop();
		for (const line of lines) {
			const record = parseSessionLine(line);
			if (record?.type !== "session") continue;
			return {
				id: typeof record.id === "string" ? record.id : undefined,
				continuationOf: typeof record.continuationOf === "string" ? record.continuationOf : undefined,
			};
		}
		return {};
	} catch {
		return {};
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** `line` with its `"model"` value swapped; a full re-stringify only when the exact needle is not unique (a trailing `\r` stays). */
function rewriteModel(line: string, from: string, to: string): string {
	const needle = `"model":${JSON.stringify(from)}`;
	if (line.split(needle).length === 2) return line.replace(needle, `"model":${JSON.stringify(to)}`);
	const record = JSON.parse(line) as { model?: unknown };
	return `${JSON.stringify({ ...record, model: to })}${line.endsWith("\r") ? "\r" : ""}`;
}

/**
 * Rewrites the `model_change` omp's restore reads to `fallback`, so the restore (newest record first, the first model
 * it knows) succeeds again. The record is picked by omp's rule (a record's role is `role ?? "default"`): when the last `model_change` has role `"fallback"` (a retry hop) omp restores only the
 * default model, so the last record whose role is default is rewritten; otherwise the last record is. Every other byte
 * stays as it was: the pristine original is copied to `<backupDir>/<UTC timestamp>.jsonl` first, and the corrected text
 * lands through a temp file (a copy of the original mode) + rename, leaving no new `*.jsonl` in the session dir.
 * Returns `undefined` (touching nothing) when there is no such record or it already names `fallback`.
 */
export function healSessionModelFile(
	file: string,
	fallback: string,
	backupDir: string,
	now = new Date(),
): HealedSessionModel | undefined {
	const lines = readFileSync(file, "utf8").split("\n");
	const changes: Array<{ index: number; model: string; role: string }> = [];
	for (const [index, line] of lines.entries()) {
		if (skipsLine(line, MODEL_CHANGE_NEEDLE)) continue;
		const record = parseSessionLine(line);
		if (record === undefined || record.type !== "model_change" || typeof record.model !== "string") continue;
		changes.push({ index, model: record.model, role: typeof record.role === "string" ? record.role : "default" });
	}
	const target =
		changes.at(-1)?.role === "fallback" ? changes.findLast((change) => change.role === "default") : changes.at(-1);
	if (target === undefined || target.model === fallback) return undefined;
	const stamp = now.toISOString().replaceAll(":", "").replaceAll(".", "");
	lines[target.index] = rewriteModel(lines[target.index] ?? "", target.model, fallback);
	mkdirSync(backupDir, { recursive: true });
	// Atomic like the heal's own write below: the UUID temp + rename replaces a symlink at the predictable
	// timestamp name instead of copying the session through it into the link target.
	writeFileAtomic(join(backupDir, `${stamp}.jsonl`), readFileSync(file), { mode: statSync(file).mode & 0o777 });
	writeFileAtomic(file, lines.join("\n"), { mode: statSync(file).mode & 0o777 });
	return { file, from: target.model, to: fallback };
}
