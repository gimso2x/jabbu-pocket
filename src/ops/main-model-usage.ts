// The live turn cap's view of a turn's own `model_usage` spend: auto-compaction and extension model calls write
// priced `model_usage` records to the main session file mid-turn, which `#accrueTurnCost` never sees (it only counts
// assistant `message_end` usage). The ledger charges these records at turn end (`sessionWindowCost`), so the live
// total must count them too, windowed by the turn, or the cap judges a smaller spend than the ledger will charge.
import { readFile } from "node:fs/promises";
import { usageOf } from "./usage";

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/**
 * The priced `model_usage` records of the main session file whose `timestamp` falls inside `[from, to]`. Assistant
 * messages are excluded, so adding this to the live `costUsd` never double-counts them; records outside the window
 * (an earlier turn's compaction) never leak into this turn's live total. A missing file reads as no spend — the
 * turn's own assistant calls are already accrued live — and a bad line is skipped like the other readers here.
 */
export async function mainModelUsageCost(input: {
	sessionFile: string;
	from: number;
	to: number;
}): Promise<{ cost: number; calls: number }> {
	let text: string;
	try {
		text = await readFile(input.sessionFile, "utf8");
	} catch {
		return { cost: 0, calls: 0 };
	}
	const totals = { cost: 0, calls: 0 };
	for (const line of text.split("\n")) {
		if (line.trim() === "") continue;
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
		if (!Number.isFinite(at) || at < input.from || at > input.to) continue;
		totals.calls += 1;
		totals.cost += num(usage.cost?.total);
	}
	return totals;
}
