/**
 * Backward line scanning of append-only session JSONL. `readLastAssistant` already read the tail in chunks; the two
 * whole-file scans (`sessionBaseline` in `mailbox-cold-resume.ts`, `findToolCallResult` in `session-tail.ts`)
 * materialised the whole file to find one record near its end. This is the shared tail reader: lines are visited
 * newest-first and whole, and the caller stops early by returning false.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/** A session file is read back from its end this much at a time. */
export const TAIL_SCAN_CHUNK_BYTES = 256 * 1024;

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
 * skipped. Throws when the file cannot be opened or read.
 */
export function scanLinesBackward(path: string, visit: (line: string) => boolean): void {
	const fd = openSync(path, "r");
	try {
		let pos = fstatSync(fd).size;
		let head: Buffer = Buffer.alloc(0); // the front of a line whose start is still unread
		while (pos > 0) {
			const step = Math.min(TAIL_SCAN_CHUNK_BYTES, pos);
			pos -= step;
			const chunk = Buffer.alloc(step);
			readSync(fd, chunk, 0, step, pos);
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
