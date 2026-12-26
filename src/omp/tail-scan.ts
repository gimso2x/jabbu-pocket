/**
 * The shared byte-level readers of append-only session JSONL: a byte range of an open descriptor, and a backward
 * line scan (`readLastAssistant`, `sessionBaseline`, `findToolCallResult`) that visits lines newest-first and
 * whole, so a record near the end costs one tail chunk instead of the whole file. The caller stops early by
 * returning false.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/** A session file is read back from its end this much at a time. */
export const TAIL_SCAN_CHUNK_BYTES = 256 * 1024;

/** Bytes `[from, to)` of the open `fd`, looping over short reads; shorter than asked only at the end of the file. */
export function readFdRange(fd: number, from: number, to: number): Buffer {
	const buffer = Buffer.allocUnsafe(to - from);
	let done = 0;
	while (done < buffer.length) {
		const n = readSync(fd, buffer, done, buffer.length - done, from + done);
		if (n === 0) break;
		done += n;
	}
	return buffer.subarray(0, done);
}

/** Bytes `[from, to)` of `file`, read through a read-only descriptor. */
export function readFileRange(file: string, from: number, to: number): Buffer {
	const fd = openSync(file, "r");
	try {
		return readFdRange(fd, from, to);
	} finally {
		closeSync(fd);
	}
}

export function splitLines(data: Buffer): Buffer[] {
	const parts: Buffer[] = [];
	let start = 0;
	for (let at = data.indexOf(0x0a); at >= 0; at = data.indexOf(0x0a, start)) {
		parts.push(data.subarray(start, at));
		start = at + 1;
	}
	parts.push(data.subarray(start));
	return parts;
}

/**
 * Visits a file's lines newest-first, whole, in `TAIL_SCAN_CHUNK_BYTES` steps from the end; `visit` returns false
 * to stop early (the caller found what it needed). A line cut by a chunk start waits for its earlier bytes, so a
 * multi-chunk line arrives whole (UTF-8 safe); at the file start the first line is whole too. Empty lines are
 * skipped. With `maxBytes` the scan reads no further back than that many bytes from the end, and the line the cap
 * cuts is never visited. Throws when the file cannot be opened or read. `read` replaces {@link readFdRange}, for a
 * caller that counts the bytes read.
 */
export function scanLinesBackward(
	path: string,
	visit: (line: string) => boolean,
	maxBytes = Infinity,
	read: typeof readFdRange = readFdRange,
): void {
	const fd = openSync(path, "r");
	try {
		let pos = fstatSync(fd).size;
		let consumed = 0;
		let head: Buffer = Buffer.alloc(0); // the front of a line whose start is still unread
		while (pos > 0 && consumed < maxBytes) {
			const step = Math.min(TAIL_SCAN_CHUNK_BYTES, maxBytes - consumed, pos);
			pos -= step;
			consumed += step;
			const chunk = read(fd, pos, pos + step);
			const parts = splitLines(head.length === 0 ? chunk : Buffer.concat([chunk, head]));
			head = pos > 0 ? (parts.shift() ?? Buffer.alloc(0)) : Buffer.alloc(0);
			for (let i = parts.length - 1; i >= 0; i--) {
				const part = parts[i];
				if (part === undefined || part.length === 0) continue;
				if (!visit(part.toString("utf8"))) return;
			}
		}
	} finally {
		closeSync(fd);
	}
}
