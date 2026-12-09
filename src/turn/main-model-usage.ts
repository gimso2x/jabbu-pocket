// The live turn cap's view of a turn's own `model_usage` spend: auto-compaction and extension model calls write
// priced `model_usage` records to the main session file mid-turn, which `#accrueTurnCost` never sees (it only counts
// assistant `message_end` usage). The ledger charges these records at turn end (`sessionWindowCost`), so the live
// total must count them too, windowed by the turn, or the cap judges a smaller spend than the ledger will charge.
import { open } from "node:fs/promises";
import { SESSION_TAIL_GROWTH, SESSION_TAIL_INITIAL_BYTES } from "./session-tail";
import { jsonlRecords, num, usageOf } from "./usage";

/** The lines of a tail window: the trailing empty line is not a line, and a window starting mid-file drops its first (split) line. */
function tailWindowLines(text: string, start: number): string[] {
	const lines = text.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	return start === 0 ? lines : lines.slice(1);
}

/** The `timestamp` of one record line as ms, NaN when the line has none or is not JSON. */
function lineTimestamp(line: string): number {
	try {
		const record: unknown = JSON.parse(line);
		if (typeof record !== "object" || record === null || !("timestamp" in record)) return Number.NaN;
		const timestamp: unknown = record.timestamp;
		return typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
	} catch {
		return Number.NaN;
	}
}

/**
 * The session file's lines from the first record at or after `from` to the end, read tail-first in growing
 * windows. Session files are append-only with non-decreasing timestamps, so once a window's first timestamped
 * record precedes `from`, no earlier line can fall inside the window; the window then holds every record the
 * caller can count. When no such record shows up the window grows to the whole file, which is the full read.
 * A window whose first complete record is at or after `from` grows: the in-window records may start before it.
 */
async function readTailLinesFrom(file: string, from: number): Promise<string[]> {
	const handle = await open(file, "r");
	try {
		const size = (await handle.stat()).size;
		let window = SESSION_TAIL_INITIAL_BYTES;
		for (;;) {
			const start = Math.max(0, size - window);
			const buffer = Buffer.alloc(size - start);
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
			const lines = tailWindowLines(buffer.subarray(0, bytesRead).toString("utf8"), start);
			let earliest = Number.NaN;
			for (const line of lines) {
				const at = lineTimestamp(line);
				if (Number.isFinite(at)) {
					earliest = at;
					break;
				}
			}
			if (Number.isFinite(earliest) && earliest < from) return lines;
			if (start === 0) return lines;
			window *= SESSION_TAIL_GROWTH;
		}
	} finally {
		await handle.close();
	}
}

/**
 * The priced `model_usage` records of the main session file whose `timestamp` falls inside `[from, to]`. Assistant
 * messages are excluded, so adding this to the live `costUsd` never double-counts them; records outside the window
 * (an earlier turn's compaction) never leak into this turn's live total. A record without a parseable timestamp
 * counts too: the ledger charges it at turn end (`dayOf` in cost-cap.ts drops it onto the charge day), so the live
 * total must see the same spend or the cap judges less than the ledger will charge. A missing file reads as no spend — the
 * turn's own assistant calls are already accrued live — and a bad line is skipped like the other readers here.
 * Only the tail is read (see `readTailLinesFrom`): a long session pays a small tail scan per `message_end`,
 * not a full parse.
 */
export async function mainModelUsageCost(input: {
	sessionFile: string;
	from: number;
	to: number;
}): Promise<{ cost: number; calls: number }> {
	let lines: string[];
	try {
		lines = await readTailLinesFrom(input.sessionFile, input.from);
	} catch {
		return { cost: 0, calls: 0 };
	}
	const totals = { cost: 0, calls: 0 };
	for (const record of jsonlRecords(lines.join("\n"))) {
		if (typeof record !== "object" || record === null) continue;
		const { type, timestamp } = record as { type?: unknown; timestamp?: unknown };
		if (type !== "model_usage") continue;
		const usage = usageOf(record);
		if (usage === undefined) continue;
		const at = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
		// No parseable timestamp: the record lands on the charge day (`to`), like the ledger's `dayOf` — count
		// it, or the live cap stays blind to spend the ledger will charge at turn end (r71 F2).
		if (Number.isFinite(at) && (at < input.from || at > input.to)) continue;
		totals.calls += 1;
		totals.cost += num(usage.cost?.total);
	}
	return totals;
}
