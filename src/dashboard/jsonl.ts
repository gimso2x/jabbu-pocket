import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { skipsLine } from "../omp/session-line-gate";
import { staysInDir } from "../omp/session-tail";
import { isRecord } from "../omp/type-guards";

export type Json = Record<string, unknown>;

/**
 * A file that exists but must not be opened for reading: not a regular file (a FIFO a child left there would block
 * the reader forever), hardlinked, or a link out of its own directory — the same guard as `newestSessionFile`.
 * A missing file is not unsafe: the open below still throws ENOENT as before.
 */
function isUnsafeJsonlFile(file: string): boolean {
	const stat = statSync(file, { throwIfNoEntry: false });
	return stat !== undefined && (!stat.isFile() || stat.nlink > 1 || !staysInDir(file, dirname(file)));
}

/** How {@link iterJsonlRecords} reads a file: what to do with a corrupt line, and which records the caller wants. */
export interface JsonlReadOptions {
	/** Fires once per complete (newline-terminated) line that cannot be parsed — a permanently corrupt line, not the torn last line. */
	onDrop?: () => void;
	/**
	 * Texts that only the records a caller wants hold (a type, a field name, as `JSON.stringify` writes it). A long,
	 * closed line whose text holds none of them is skipped without a parse, and so is not reported to `onDrop` either:
	 * a reader that counts corrupt lines passes no needles.
	 */
	needles?: readonly string[];
}

/**
 * The object records of a session `.jsonl`, one at a time and read in chunks, skipping the torn line omp may be
 * writing. A caller that needs only the first records stops early without reading the rest of the file.
 * `onDrop` fires once per complete (newline-terminated) line that cannot be parsed — a permanently corrupt line,
 * not the torn last line.
 */
export function* iterJsonlRecords(file: string, options: JsonlReadOptions = {}): Generator<Json> {
	const { onDrop, needles = [] } = options;
	if (isUnsafeJsonlFile(file)) return;
	const fd = openSync(file, "r");
	try {
		const decoder = new TextDecoder();
		const chunk = Buffer.allocUnsafe(JSONL_CHUNK_BYTES);
		const parts: string[] = [];
		for (;;) {
			const read = readSync(fd, chunk, 0, chunk.length, null);
			const last = read === 0;
			const piece = last ? decoder.decode() : decoder.decode(chunk.subarray(0, read), { stream: true });
			let start = 0;
			for (;;) {
				const end = piece.indexOf("\n", start);
				if (end === -1) break;
				const seg = piece.slice(start, end);
				let line: string;
				if (parts.length === 0) {
					line = seg;
				} else {
					if (seg !== "") parts.push(seg);
					line = parts.join("");
					parts.length = 0;
				}
				if (!skipsLine(line, needles)) {
					const entry = parseJsonlLine(line);
					if (entry !== undefined) yield entry;
					else if (line !== "" && line !== "\r") onDrop?.();
				}
				start = end + 1;
			}
			const rest = start === 0 ? piece : piece.slice(start);
			if (rest !== "") parts.push(rest);
			if (last) {
				if (parts.length > 0) {
					const tail = parts.length === 1 ? (parts[0] ?? "") : parts.join("");
					const entry = skipsLine(tail, needles) ? undefined : parseJsonlLine(tail);
					if (entry !== undefined) yield entry;
				}
				return;
			}
		}
	} finally {
		closeSync(fd);
	}
}

const JSONL_CHUNK_BYTES = 1 << 20;

function parseJsonlLine(line: string): Json | undefined {
	if (line === "") return undefined;
	try {
		const entry: unknown = JSON.parse(line);
		return isRecord(entry) ? entry : undefined;
	} catch (error) {
		// The line omp is writing right now; the next read has it whole.
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}

/** The object records of a session `.jsonl`, skipping the torn line omp may be writing. */
export function readJsonlRecords(file: string): Json[] {
	return Array.from(iterJsonlRecords(file));
}

/** The object records of a session `.jsonl`, with how many complete lines were dropped as unparseable. */
export function readJsonlRecordsCounted(file: string): { records: Json[]; droppedLines: number } {
	let droppedLines = 0;
	const records = Array.from(
		iterJsonlRecords(file, {
			onDrop: () => {
				droppedLines += 1;
			},
		}),
	);
	return { records, droppedLines };
}

/** The first window of a tail read: callers that need only the last turns double it until their page is covered. */
export const TAIL_WINDOW_BYTES = 1 << 20;

/**
 * The tail records once `enough` holds, widening the window (doubling from {@link TAIL_WINDOW_BYTES}) until then or
 * the whole file is read. The records are parsed once per window; `enough` only walks them.
 */
export function readTailJsonlRecordsUntil(
	file: string,
	enough: (records: Json[]) => boolean,
): { records: Json[]; wholeFile: boolean; droppedLines: number } {
	let windowBytes = TAIL_WINDOW_BYTES;
	for (;;) {
		const tail = readTailJsonlRecords(file, windowBytes);
		if (tail.wholeFile || enough(tail.records)) return tail;
		windowBytes *= 2;
	}
}

/** The tail records reaching back to (or past) `at`: every record from `at` on, without a whole-file parse. */
export function readTailJsonlRecordsSince(
	file: string,
	at: number,
): { records: Json[]; wholeFile: boolean; droppedLines: number } {
	return readTailJsonlRecordsUntil(file, (entries) =>
		entries.some((entry) => Date.parse(typeof entry.timestamp === "string" ? entry.timestamp : "") <= at),
	);
}

/**
 * The records in the last `maxBytes` of a session `.jsonl`, and whether that covers the whole file. The first line
 * is dropped when the window starts mid-file (it may be a torn record); a torn last line is skipped like the
 * streaming reader skips it.
 */
export function readTailJsonlRecords(
	file: string,
	maxBytes: number,
): { records: Json[]; wholeFile: boolean; droppedLines: number } {
	if (isUnsafeJsonlFile(file)) return { records: [], wholeFile: true, droppedLines: 0 };
	const fd = openSync(file, "r");
	try {
		const { size } = fstatSync(fd);
		const start = Math.max(0, size - maxBytes);
		const bytes = Buffer.allocUnsafe(size - start);
		let filled = 0;
		while (filled < bytes.length) {
			const read = readSync(fd, bytes, filled, bytes.length - filled, start + filled);
			if (read === 0) break;
			filled += read;
		}
		const lines = new TextDecoder().decode(bytes.subarray(0, filled)).split("\n");
		if (start > 0) {
			// The first line is torn only when the window starts mid-line; on an exact line boundary it is
			// complete and must be kept.
			const prev = Buffer.allocUnsafe(1);
			if (readSync(fd, prev, 0, 1, start - 1) !== 1 || prev[0] !== 0x0a) lines.shift();
		}
		const records: Json[] = [];
		let droppedLines = 0;
		for (const [index, line] of lines.entries()) {
			const entry = parseJsonlLine(line);
			if (entry !== undefined) {
				records.push(entry);
				continue;
			}
			// The last element is the unterminated tail (the torn line); every other unparseable line is corrupt.
			if (line !== "" && line !== "\r" && index < lines.length - 1) droppedLines += 1;
		}
		return { records, wholeFile: start === 0, droppedLines };
	} finally {
		closeSync(fd);
	}
}
