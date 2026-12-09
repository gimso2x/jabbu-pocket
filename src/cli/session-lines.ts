/**
 * Session `.jsonl` lines for `lanes watch`: one record rendered as watch lines, byte-range reads, and the tail
 * backlog. Split out of `lanes.ts` (r36 F4): the backlog is read from the tail with the dashboard's tail reader
 * instead of the whole file, and the rendering moved with it so the split has no import cycle.
 */
import { closeSync, openSync, readSync } from "node:fs";
import { cutCodePointSafe } from "../channel/text";
import { readTailJsonlRecordsUntil, TAIL_WINDOW_BYTES } from "../dashboard/jsonl";
import { isRecord } from "../omp/type-guards";
import { redact } from "../redact";

const PREVIEW_CHARS = 200;

const preview = (text: string): string => {
	const flat = redact(text).replace(/\s+/g, " ").trim();
	return flat.length > PREVIEW_CHARS ? `${cutCodePointSafe(flat, PREVIEW_CHARS - 1)}…` : flat;
};

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []))
		.join(" ");
}

function toolSummary(part: Record<string, unknown>): string {
	const name = typeof part.name === "string" ? part.name : "?";
	const args = isRecord(part.arguments) ? part.arguments : undefined;
	const intent = typeof part.intent === "string" ? part.intent : typeof args?.i === "string" ? args.i : undefined;
	const detail = intent ?? (args === undefined ? "" : JSON.stringify(args));
	return detail === "" ? name : `${name} ${preview(detail)}`;
}

/**
 * One omp session record as watch lines: a user message, each assistant text part and each tool call get one line
 * (`HH:MM:SS user: …`, `assistant: …`, `tool: <name> <intent or arguments>`); every other record prints nothing.
 */
export function summarizeEntry(record: unknown, timezone: string): string[] {
	if (!isRecord(record) || record.type !== "message" || !isRecord(record.message)) return [];
	const { role, content } = record.message;
	const at = typeof record.timestamp === "string" ? new Date(record.timestamp) : undefined;
	const clock =
		at === undefined || Number.isNaN(at.getTime())
			? "--:--:--"
			: at.toLocaleTimeString("en-GB", { timeZone: timezone, hour12: false });
	if (role === "user") {
		const text = preview(textOf(content));
		return text === "" ? [] : [`${clock} user: ${text}`];
	}
	if (role !== "assistant" || !Array.isArray(content)) return [];
	const lines: string[] = [];
	for (const part of content) {
		if (!isRecord(part)) continue;
		if (part.type === "text" && typeof part.text === "string") {
			const text = preview(part.text);
			if (text !== "") lines.push(`${clock} assistant: ${text}`);
		} else if (part.type === "toolCall") {
			lines.push(`${clock} tool: ${toolSummary(part)}`);
		}
	}
	return lines;
}

/** Bytes `[from, to)` of `file`, read through a read-only descriptor. */
export function readRange(file: string, from: number, to: number): Buffer {
	const buffer = Buffer.alloc(to - from);
	const fd = openSync(file, "r");
	try {
		let done = 0;
		while (done < buffer.length) {
			const n = readSync(fd, buffer, done, buffer.length - done, from + done);
			if (n === 0) break;
			done += n;
		}
		return buffer.subarray(0, done);
	} finally {
		closeSync(fd);
	}
}

/** The offset just after the file's last newline (0 when it has none): where `follow` starts. The window doubles
 * from the tail-read size, so one huge last line costs its own length, not the whole file. */
function afterLastNewline(file: string, size: number): number {
	let window = Math.min(size, TAIL_WINDOW_BYTES);
	for (;;) {
		const chunk = readRange(file, size - window, size);
		const at = chunk.lastIndexOf(0x0a);
		if (at !== -1) return size - window + at + 1;
		if (window >= size) return 0;
		window = Math.min(size, window * 2);
	}
}

/**
 * The last `backlog` display lines of `file` plus the offset where `follow` starts (just after the last newline).
 * Read from the tail, never the whole file: the window doubles until it covers `backlog` lines. A complete but
 * unterminated last record stays out — `follow` prints it once its newline lands — and its lines are asked for too,
 * so the backlog is still `backlog` lines long. Unparseable lines are dropped, as the dashboard's tail reader does.
 */
export function tailBacklog(
	file: string,
	size: number,
	backlog: number,
	timezone: string,
): { lines: string[]; start: number } {
	const start = afterLastNewline(file, size);
	if (backlog <= 0) return { lines: [], start };
	const lastLine = readRange(file, start, size).toString("utf8");
	let lastRecord: unknown;
	try {
		lastRecord = JSON.parse(lastLine);
	} catch {
		lastRecord = undefined;
	}
	const extra = isRecord(lastRecord) ? summarizeEntry(lastRecord, timezone).length : 0;
	const { records } = readTailJsonlRecordsUntil(
		file,
		(found) => found.flatMap((record) => summarizeEntry(record, timezone)).length >= backlog + extra,
	);
	const shown = isRecord(lastRecord) ? records.slice(0, -1) : records;
	return { lines: shown.flatMap((record) => summarizeEntry(record, timezone)).slice(-backlog), start };
}
