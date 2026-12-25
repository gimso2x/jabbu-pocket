import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../atomic-write";
import { skipsLine } from "./session-line-gate";
import { messageOf, parseSessionLine, staysInDir } from "./session-tail";

const MODEL_CHANGE_NEEDLE = ['"model_change"']; // the record's type as `JSON.stringify` writes it: the text is enough

/** What `healSessionModelFile` changed: the patched file and the model swap it made. */
export interface HealedSessionModel {
	file: string;
	/** The dead model omp restores from; absent when the session names none. */
	from?: string;
	/** The live fallback the record now names. */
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

/** Chooses the model to write, given the one omp would restore (absent when the session names none). */
type PickModel = (from: string | undefined) => string | undefined;

/**
 * The `model_change` to append to a session that has no default one, under the leaf omp resumes: the last entry, or the
 * `activeLeafId` it recorded when it was written off the active branch. omp then restores the last assistant
 * message's model on that branch, which is `from`. `undefined` when there is no entry to hang it on (header only,
 * cleared leaf), when `pick` names no model or that model already is the one picked.
 */
function missingModelChange(lines: readonly string[], pick: PickModel, now: Date) {
	const entries = new Map<string, Record<string, unknown>>();
	let last: Record<string, unknown> | undefined;
	for (const line of lines) {
		const record = parseSessionLine(line);
		if (record === undefined || record.type === "session" || typeof record.id !== "string") continue;
		entries.set(record.id, record);
		last = record;
	}
	const leafId = last?.activeLeafId === undefined ? last?.id : last.activeLeafId;
	if (typeof leafId !== "string" || !entries.has(leafId)) return undefined;
	let from: string | undefined;
	const seen = new Set<string>();
	for (let id: unknown = leafId; typeof id === "string" && !seen.has(id); id = entries.get(id)?.parentId) {
		seen.add(id);
		const message = messageOf(entries.get(id));
		if (message?.role !== "assistant" || message.model === "<synthetic>") continue;
		if (typeof message.provider === "string" && typeof message.model === "string")
			from = `${message.provider}/${message.model}`;
		break;
	}
	const fallback = pick(from);
	if (fallback === undefined || from === fallback) return undefined;
	let id = randomUUID().slice(0, 8);
	while (entries.has(id)) id = randomUUID().slice(0, 8);
	const record = { type: "model_change", id, parentId: leafId, timestamp: now.toISOString() };
	return { from, to: fallback, line: JSON.stringify({ ...record, model: fallback, role: "default" }) };
}

/**
 * Rewrites the `model_change` omp's restore reads to `fallback`, so the restore (newest record first, the first model
 * it knows) succeeds again. The record is picked by omp's rule (a record's role is `role ?? "default"`): when the last `model_change` has role `"fallback"` (a retry hop) omp restores only the
 * default model, so the last record whose role is default is rewritten; otherwise the last record is. Every other byte
 * stays as it was: the pristine original is copied to `<backupDir>/<UTC timestamp>.jsonl` first, and the corrected text
 * lands through a temp file (a copy of the original mode) + rename, leaving no new `*.jsonl` in the session dir.
 * A session with no such record (none at all, or a retry hop with no default one: omp then restores the last assistant
 * message's model) gets one appended ({@link missingModelChange}), the bytes before it untouched. A function as
 * `fallback` chooses from the model omp would restore. Returns `undefined` (touching nothing) when it names none, when
 * the model omp would restore already is the one chosen, or when there is nothing to append under.
 */
export function healSessionModelFile(
	file: string,
	fallback: string | PickModel,
	backupDir: string,
	now = new Date(),
): HealedSessionModel | undefined {
	const pick = typeof fallback === "string" ? () => fallback : fallback;
	const original = readFileSync(file);
	const lines = original.toString("utf8").split("\n");
	const changes: Array<{ index: number; model: string; role: string }> = [];
	for (const [index, line] of lines.entries()) {
		if (skipsLine(line, MODEL_CHANGE_NEEDLE)) continue;
		const record = parseSessionLine(line);
		if (record === undefined || record.type !== "model_change" || typeof record.model !== "string") continue;
		changes.push({ index, model: record.model, role: typeof record.role === "string" ? record.role : "default" });
	}
	let from: string | undefined;
	let to: string;
	let healed: Buffer | string;
	const last = changes.at(-1);
	const target = last?.role === "fallback" ? changes.findLast((change) => change.role === "default") : last;
	if (target === undefined) {
		const missing = missingModelChange(lines, pick, now);
		if (missing === undefined) return undefined;
		({ from, to } = missing);
		// Appended as bytes: a torn multi-byte tail must not be re-encoded.
		const separator = original.at(-1) === 0x0a ? "" : "\n";
		healed = Buffer.concat([original, Buffer.from(`${separator}${missing.line}\n`)]);
	} else {
		const chosen = pick(target.model);
		if (chosen === undefined || target.model === chosen) return undefined;
		from = target.model;
		to = chosen;
		lines[target.index] = rewriteModel(lines[target.index] ?? "", target.model, to);
		healed = lines.join("\n");
	}
	const stamp = now.toISOString().replaceAll(":", "").replaceAll(".", "");
	mkdirSync(backupDir, { recursive: true });
	// Atomic like the heal's own write below: the UUID temp + rename replaces a symlink at the predictable
	// timestamp name instead of copying the session through it into the link target.
	writeFileAtomic(join(backupDir, `${stamp}.jsonl`), original, { mode: statSync(file).mode & 0o777 });
	writeFileAtomic(file, healed, { mode: statSync(file).mode & 0o777 });
	return { file, ...(from === undefined ? {} : { from }), to };
}
