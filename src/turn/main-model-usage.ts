// The live turn cap's view of a turn's own `model_usage` spend: auto-compaction and extension model calls write
// priced `model_usage` records to the main session file mid-turn, which `#accrueTurnCost` never sees (it only counts
// assistant `message_end` usage). The ledger charges these records at turn end (`sessionWindowCost`), so the live
// total must count them too, windowed by the turn, or the cap judges a smaller spend than the ledger will charge.
import { open } from "node:fs/promises";
import { skipsLine } from "../omp/session-line-gate";
import { bucketFor, type DayShare, daySplitTotals, ledgerDay, timestampOf, type WindowCost } from "./cost-cap";
import { SESSION_TAIL_GROWTH, SESSION_TAIL_INITIAL_BYTES, tailWindowLines } from "./session-tail";
import { num, usageOf } from "./usage";

const MODEL_USAGE_NEEDLE = ['"model_usage"']; // the record's type as `JSON.stringify` writes it: the text is enough

/** The `timestamp` of one record line as ms, NaN when the line has none or is not JSON. */
function lineTimestamp(line: string): number {
	try {
		return timestampOf(JSON.parse(line)) ?? Number.NaN;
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
async function readTailLinesFrom(
	file: string,
	from: number,
): Promise<{ lines: string[]; firstAt: number; firstIndex: number }> {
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
			let earliestIndex = -1;
			for (const [index, line] of lines.entries()) {
				const at = lineTimestamp(line);
				if (Number.isFinite(at)) {
					earliest = at;
					earliestIndex = index;
					break;
				}
			}
			const tail = { lines, firstAt: earliest, firstIndex: earliestIndex };
			if (Number.isFinite(earliest) && earliest < from) return tail;
			if (start === 0) return tail;
			window *= SESSION_TAIL_GROWTH;
		}
	} finally {
		await handle.close();
	}
}

/**
 * The priced `model_usage` records of the main session file whose `timestamp` falls inside `[from, to]`, split by
 * ledger day in `byDay` like `sessionWindowCost`. Assistant messages are excluded, so adding this to the live
 * `costUsd` never double-counts them; records outside the window (an earlier turn's compaction) never leak into
 * this turn's live total. A record without a parseable timestamp counts too (bucketed on `to`, matching `dayOf`),
 * unless it sits before the tail's first timestamped record and that record predates the window (r73 C2 F2).
 * A missing file (or none) reads as no spend — the turn's own assistant calls are already accrued live — and a bad line
 * is skipped like the other readers here. Only the tail is read (see `readTailLinesFrom`): a long session pays a
 * small tail scan per `message_end`, not a full parse.
 */
export async function mainModelUsageCost(input: {
	sessionFile: string | undefined;
	from: number;
	to: number;
	timezone: string;
}): Promise<Omit<WindowCost, "lastEntryId">> {
	if (input.sessionFile === undefined) return { cost: 0, calls: 0, byDay: [] };
	let tail: { lines: string[]; firstAt: number; firstIndex: number };
	try {
		tail = await readTailLinesFrom(input.sessionFile, input.from);
	} catch {
		return { cost: 0, calls: 0, byDay: [] };
	}
	const byDay: Record<string, DayShare> = {};
	for (const [index, line] of tail.lines.entries()) {
		// Only a `model_usage` record counts here, so a long line without that text needs no parse. `index` stays the
		// line's own index (`continue` does not consume one), which the r73 rule compares with `tail.firstIndex`.
		if (skipsLine(line, MODEL_USAGE_NEEDLE)) continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (typeof record !== "object" || record === null) continue;
		const { type, timestamp } = record as { type?: unknown; timestamp?: unknown };
		if (type !== "model_usage") continue;
		const usage = usageOf(record);
		if (usage === undefined) continue;
		const at = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
		// No parseable timestamp: the record lands on the charge day (`to`), like the ledger's `dayOf` — count
		// it, or the live cap stays blind to spend the ledger will charge at turn end (r71 F2).
		if (Number.isFinite(at) && (at < input.from || at > input.to)) continue;
		// ...unless it sits before the tail's first timestamped record and that record predates `from`: then it
		// is provably an earlier turn's (r73 C2 F2).
		if (!Number.isFinite(at) && tail.firstAt < input.from && index < tail.firstIndex) continue;
		const bucket = bucketFor(byDay, ledgerDay(Number.isFinite(at) ? at : input.to, input.timezone));
		bucket.calls += 1;
		bucket.cost += num(usage.cost?.total);
	}
	return daySplitTotals(byDay);
}
