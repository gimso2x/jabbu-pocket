import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { isRecord } from "../omp/type-guards";

export type Json = Record<string, unknown>;

/**
 * The object records of a session `.jsonl`, one at a time and read in chunks, skipping the torn line omp may be
 * writing. A caller that needs only the first records stops early without reading the rest of the file.
 */
export function* iterJsonlRecords(file: string): Generator<Json> {
	const fd = openSync(file, "r");
	try {
		const decoder = new TextDecoder();
		const chunk = Buffer.allocUnsafe(JSONL_CHUNK_BYTES);
		let pending = "";
		let scanned = 0; // pending has no "\n" before this index, so a search resumes from it
		for (;;) {
			const read = readSync(fd, chunk, 0, chunk.length, null);
			const last = read === 0;
			pending += last ? decoder.decode() : decoder.decode(chunk.subarray(0, read), { stream: true });
			let start = 0;
			for (;;) {
				const end = pending.indexOf("\n", scanned);
				if (end === -1) break;
				const entry = parseJsonlLine(pending.slice(start, end));
				if (entry !== undefined) yield entry;
				start = end + 1;
				scanned = start;
			}
			if (last) {
				const entry = parseJsonlLine(pending.slice(start));
				if (entry !== undefined) yield entry;
				return;
			}
			pending = pending.slice(start);
			scanned = pending.length;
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

/** The first window of a tail read: callers that need only the last turns double it until their page is covered. */
export const TAIL_WINDOW_BYTES = 1 << 20;

/**
 * The tail records once `enough` holds, widening the window (doubling from {@link TAIL_WINDOW_BYTES}) until then or
 * the whole file is read. The records are parsed once per window; `enough` only walks them.
 */
export function readTailJsonlRecordsUntil(
	file: string,
	enough: (records: Json[]) => boolean,
): { records: Json[]; wholeFile: boolean } {
	let windowBytes = TAIL_WINDOW_BYTES;
	for (;;) {
		const tail = readTailJsonlRecords(file, windowBytes);
		if (tail.wholeFile || enough(tail.records)) return tail;
		windowBytes *= 2;
	}
}

/** The tail records reaching back to (or past) `at`: every record from `at` on, without a whole-file parse. */
export function readTailJsonlRecordsSince(file: string, at: number): { records: Json[]; wholeFile: boolean } {
	return readTailJsonlRecordsUntil(file, (entries) =>
		entries.some((entry) => Date.parse(typeof entry.timestamp === "string" ? entry.timestamp : "") <= at),
	);
}

/**
 * The records in the last `maxBytes` of a session `.jsonl`, and whether that covers the whole file. The first line
 * is dropped when the window starts mid-file (it may be a torn record); a torn last line is skipped like the
 * streaming reader skips it.
 */
export function readTailJsonlRecords(file: string, maxBytes: number): { records: Json[]; wholeFile: boolean } {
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
		for (const line of lines) {
			const entry = parseJsonlLine(line);
			if (entry !== undefined) records.push(entry);
		}
		return { records, wholeFile: start === 0 };
	} finally {
		closeSync(fd);
	}
}
