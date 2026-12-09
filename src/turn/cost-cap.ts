// Cost ceiling (`costCap` in config): the ledger day totals, read from the session files a turn wrote. The live
// turn-ceiling texts live in `turn-cap.ts`. The numbers are omp's own price conversion (`usage.cost.total`), never
// the provider's bill — an OAuth subscription turn is still priced here, so the ceiling is a runaway brake, not an
// accounting figure.
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { localDay } from "../time";
import { readSessionTailLines } from "./session-tail";
import { jsonlRecords, num, usageOf } from "./usage";

/** Sub-agents of sub-agents are read this deep for a turn's transcript cost (the dashboard trace uses the same). */
const SUB_AGENT_DEPTH = 2;

/** One turn's priced model calls, read from the session files the turn wrote. */
export interface WindowCost {
	cost: number;
	calls: number;
	/** Last entry id read in the main session file, when any entry carries one. */
	lastEntryId?: string;
	/** The same totals split by ledger day (`timezone`), earliest first — empty when the window spent nothing. */
	byDay: Array<{ day: string; cost: number; calls: number }>;
	/** Set when `chargeTrailing` settled usage past the last id-bearing record: how many parsed records sit
	 * after that record's line, so the caller can move the charged cursor to the file end (`lastEntryId` plus
	 * this offset) and the settled usage is never charged twice. */
	endOffset?: number;
}

/** `sessionWindowCost` could not find `afterEntryId` inside an existing session file. */
export class EntryNotFoundError extends Error {
	constructor(entryId: string, sessionFile: string) {
		super(`entry ${entryId} not in ${sessionFile}`);
		this.name = "EntryNotFoundError";
	}
}

function entryIdOf(record: unknown): string | undefined {
	if (typeof record !== "object" || record === null) return undefined;
	const { type, id } = record as { type?: unknown; id?: unknown };
	return type === "session" || typeof id !== "string" || id === "" ? undefined : id;
}

/**
 * The `usage_daily` key of `ms`: the calendar day (`YYYYMMDD`) in the bot's zone (`config.timezone`). The daily
 * ceiling keys on it, so that zone's midnight clears the day's spend.
 */
export function ledgerDay(ms: number, timezone: string): string {
	return localDay(ms, timezone);
}

/** One day's share of a window's cost, keyed by ledger day; `bucketFor` returns a day's bucket, creating it when first seen. */
type DayShare = { cost: number; calls: number };
const bucketFor = (map: Record<string, DayShare>, day: string): DayShare => {
	const bucket = map[day] ?? { cost: 0, calls: 0 };
	map[day] = bucket;
	return bucket;
};

/**
 * The cost of one turn, from the session files it wrote (`src/turn/usage.ts` rules: assistant `message.usage` plus
 * `model_usage` records). The turn's own session counts the entries after `afterEntryId` (the leaf read right before
 * the prompt), so an earlier turn's spend never repeats; sub-agent transcripts (`<stem>/<name>.jsonl`, the files omp
 * writes beside a session) count the records whose `timestamp` falls inside the turn window. Without a cursor (an
 * empty session) the turn's own records are windowed by `timestamp` too.
 *
 * `byDay` splits the same totals by ledger day (`timezone`): each record lands on the day of its own `timestamp`,
 * so a turn straddling midnight charges each day its own spend instead of all of it to the new day.
 *
 * Rejects when the session file is gone or holds no such entry: the caller answers with the live turn total and logs
 * `usage_daily_failed` rather than counting a guess.
 *
 * `cache` is the turn's `SubAgentCostCache`: a transcript whose `(size, mtimeMs)` did not change is not parsed
 * again (the live total already read it through `subAgentWindowCost`); without one every transcript is read again.
 * A transcript that cannot be read is reported to `onReadError` and counts 0 — the caller logs it, so a failed
 * final-charge read leaves a trace instead of silently under-charging the day.
 *
 * `chargeTrailing` settles usage past the last id-bearing record instead of holding it for a later id that may
 * never come (r71 F7); `endOffset` then reports how many parsed records sit after that record, so the caller can
 * move the charged cursor to the file end. `afterEntryOffset` skips that many already-settled records after the
 * cursor line on the next read. Without a cursor the trailing settle is skipped: the timestamp window bounds the
 * re-read there instead.
 */
export async function sessionWindowCost(input: {
	sessionFile: string;
	afterEntryId: string | null;
	/** Parsed records after `afterEntryId`'s line already settled by a trailing charge (`lastEntryId` plus this
	 * many): skipped on the next read, so settled usage is never charged twice. The file is append-only, so the
	 * prefix parses identically on every read. */
	afterEntryOffset?: number;
	from: number;
	to: number;
	timezone: string;
	cache?: SubAgentCostCache;
	onReadError?: (file: string, error: unknown) => void;
	/** Settle usage past the last id-bearing record instead of holding it (r71 F7): without a later id the hold
	 * would drop it for good, so the charge that sees the file end takes it and reports `endOffset`. */
	chargeTrailing?: boolean;
}): Promise<WindowCost> {
	// 커서가 있으면 꼬리부터 읽는다: 커서 줄부터 끝까지만 파싱한다(보통 마지막 64 KiB 안). 커서가 없으면
	// 전체를 읽어야 한다(타임스탬프 창은 파일 어디에나 있을 수 있다). 꼬리 레코드는 커서 줄이 0번이라
	// `start = 1`이며, 아래 루프의 `index >= start - 1` 조건이 커서 줄부터의 id를 그대로 본다.
	let records: unknown[];
	let start = 0;
	if (input.afterEntryId !== null) {
		const tail = await readSessionTailLines(input.sessionFile, input.afterEntryId);
		if (!tail.found) throw new EntryNotFoundError(input.afterEntryId, input.sessionFile);
		records = [...jsonlRecords(tail.lines.join("\n"))];
		start = 1;
		// A trailing charge already settled the records after the cursor line up to `afterEntryOffset`:
		// drop them (cursor line included) so the next charge starts at the first unsettled record.
		if (input.afterEntryOffset !== undefined && input.afterEntryOffset > 0) {
			records = records.slice(input.afterEntryOffset + 1);
			start = 0;
		}
	} else {
		records = [...jsonlRecords(await readFile(input.sessionFile, "utf8"))];
	}
	const inWindow = (record: unknown): boolean => {
		if (typeof record !== "object" || record === null || !("timestamp" in record)) return false;
		const at: unknown = record.timestamp;
		if (typeof at !== "string") return false;
		const ms = Date.parse(at);
		return Number.isFinite(ms) && ms >= input.from && ms <= input.to;
	};
	// The ledger day of one record's own timestamp; a record without a parseable timestamp lands on the charge
	// day (`to`), as a single-day charge does today.
	const dayOf = (record: unknown): string => {
		const raw = typeof record === "object" && record !== null && "timestamp" in record ? record.timestamp : undefined;
		const at = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
		return ledgerDay(Number.isFinite(at) ? at : input.to, input.timezone);
	};
	const totals: WindowCost = { cost: 0, calls: 0, byDay: [] };
	let lastEntryId: string | undefined;
	let lastEntryIndex = -1;
	// Usage past the last id-bearing record in range is not covered by the cursor the charge advances to, so it
	// would be charged again on the next turn: hold it until an id-bearing record covers it (its own id covers
	// its own usage), and let the next charge pick up what is still held then. Held usage keeps its own day, so
	// a record written before midnight and covered after it still charges to the old day.
	let pendingDays: Record<string, DayShare> = {};
	const byDay: Record<string, DayShare> = {};
	for (const [index, record] of records.entries()) {
		const usage = usageOf(record);
		if (usage !== undefined && index >= start && (input.afterEntryId === null ? inWindow(record) : true)) {
			const day = dayOf(record);
			const bucket = bucketFor(pendingDays, day);
			bucket.cost += num(usage.cost?.total);
			bucket.calls += 1;
		}
		const id = entryIdOf(record);
		if (id !== undefined && (input.afterEntryId !== null ? index >= start - 1 : inWindow(record))) {
			lastEntryId = id;
			lastEntryIndex = index;
			for (const [day, sub] of Object.entries(pendingDays)) {
				const bucket = bucketFor(byDay, day);
				bucket.cost += sub.cost;
				bucket.calls += sub.calls;
			}
			pendingDays = {};
		}
	}
	// Boundary mode (r71 F7): usage past the last id-bearing record has no later id to cover it, so holding it
	// would drop it for good when the session ends there. Settle it now; `endOffset` tells the caller how far
	// past the last id the charge consumed, so the cursor moves to the file end. Only the cursor path can move
	// the cursor — without one the timestamp window bounds the re-read instead.
	if (input.chargeTrailing === true && input.afterEntryId !== null && lastEntryId !== undefined) {
		const held = Object.entries(pendingDays);
		if (held.length > 0) {
			for (const [day, sub] of held) {
				const bucket = bucketFor(byDay, day);
				bucket.cost += sub.cost;
				bucket.calls += sub.calls;
			}
			pendingDays = {};
			totals.endOffset = records.length - 1 - lastEntryIndex;
		}
	}
	if (lastEntryId !== undefined) totals.lastEntryId = lastEntryId;

	const stem = input.sessionFile.replace(/\.jsonl$/, "");
	if (stem !== input.sessionFile && existsSync(stem)) {
		for (const sub of subAgentFiles(stem, 0)) {
			for (const call of (await cachedSubAgentCalls(sub, input.cache, input.onReadError)) ?? []) {
				if (!inWindowAt(call.at, input.from, input.to)) continue;
				const bucket = bucketFor(byDay, ledgerDay(Number.isFinite(call.at) ? call.at : input.to, input.timezone));
				bucket.cost += call.cost;
				bucket.calls += 1;
			}
		}
	}
	for (const [day, sub] of Object.entries(byDay).sort(([a], [b]) => (a < b ? -1 : 1))) {
		totals.cost += sub.cost;
		totals.calls += sub.calls;
		totals.byDay.push({ day, cost: sub.cost, calls: sub.calls });
	}
	return totals;
}

/**
 * The live half of a turn's total: the priced calls of its sub-agent transcripts (`<stem>/<name>.jsonl`, down to
 * `SUB_AGENT_DEPTH`) whose `timestamp` falls inside `[from, to]`. A missing sub-agent directory is a turn without
 * sub-agents (cost 0, no error) — unless the session file itself is missing too: then the file is gone or lives
 * elsewhere, so the {0,0} is unknown, not spent 0, and is reported to `onReadError`.
 * `cache` keeps each transcript's `(size, mtimeMs)` and its calls, so a file that did not change is not parsed
 * again; a transcript that cannot be read is reported to `onReadError` and counts 0.
 */
export async function subAgentWindowCost(input: {
	sessionFile: string;
	from: number;
	to: number;
	cache?: SubAgentCostCache;
	onReadError?: (file: string, error: unknown) => void;
}): Promise<{ cost: number; calls: number }> {
	const totals = { cost: 0, calls: 0 };
	const stem = input.sessionFile.replace(/\.jsonl$/, "");
	if (stem === input.sessionFile || !existsSync(stem)) {
		if (stem !== input.sessionFile && !existsSync(input.sessionFile))
			input.onReadError?.(stem, new Error(`sub-agent session dir missing: ${stem}`));
		return totals;
	}
	for (const file of subAgentFiles(stem, 0)) {
		const calls = await cachedSubAgentCalls(file, input.cache, input.onReadError);
		for (const call of calls ?? []) {
			if (!inWindowAt(call.at, input.from, input.to)) continue;
			totals.calls += 1;
			totals.cost += call.cost;
		}
	}
	return totals;
}

/** One priced call of a sub-agent transcript: `at` is `Date.parse` of its `timestamp` (NaN when it has none). */
interface SubAgentCall {
	at: number;
	cost: number;
}

/**
 * What a turn keeps between sub-agent reads: each transcript's `(size, mtimeMs)` and the calls read from it. An
 * unchanged file is not parsed again, and a growing window re-applies to the calls already read.
 */
export interface SubAgentCostCache {
	files: Map<string, { size: number; mtimeMs: number; calls: SubAgentCall[] }>;
}

export function createSubAgentCostCache(): SubAgentCostCache {
	return { files: new Map() };
}

/** In-window when `at` falls in `[from, to]`; a timestamp-less call falls back to the charge day (`to`), like the main file's `dayOf` — it is charged, never silently dropped. */
const inWindowAt = (at: number, from: number, to: number): boolean => {
	const ms = Number.isFinite(at) ? at : to;
	return ms >= from && ms <= to;
};

/**
 * The `<stem>/<name>.jsonl` files of a session, down to `SUB_AGENT_DEPTH`: one level per call, then each
 * transcript's own `<name>/` directory one level deeper, so every file is listed exactly once.
 */
function subAgentFiles(dir: string, depth: number): string[] {
	if (depth >= SUB_AGENT_DEPTH || !existsSync(dir)) return [];
	const out: string[] = [];
	for (const rel of new Bun.Glob("*.jsonl").scanSync({ cwd: dir })) {
		const file = join(dir, rel);
		out.push(file);
		const nested = file.replace(/\.jsonl$/, "");
		if (existsSync(nested)) out.push(...subAgentFiles(nested, depth + 1));
	}
	return out;
}

/** One transcript's priced calls, through `cache` when given: an unchanged `(size, mtimeMs)` skips the read. */
async function cachedSubAgentCalls(
	file: string,
	cache: SubAgentCostCache | undefined,
	onReadError: ((file: string, error: unknown) => void) | undefined,
): Promise<SubAgentCall[] | undefined> {
	let size: number;
	let mtimeMs: number;
	try {
		const stat = statSync(file);
		size = stat.size;
		mtimeMs = stat.mtimeMs;
	} catch (error) {
		// Gone between listing and reading (gc, a rotated transcript): report it like a failed read, so the
		// charge path can log the miss instead of silently counting $0 for this transcript.
		onReadError?.(file, error);
		return undefined;
	}
	const cached = cache?.files.get(file);
	if (cached !== undefined && cached.size === size && cached.mtimeMs === mtimeMs) return cached.calls;
	const calls = await subAgentCalls(file, onReadError);
	if (calls !== undefined) cache?.files.set(file, { size, mtimeMs, calls });
	return calls;
}

/** The priced calls of one sub-agent transcript; undefined when it could not be read (`onReadError` hears why). */
async function subAgentCalls(
	file: string,
	onReadError?: (file: string, error: unknown) => void,
): Promise<SubAgentCall[] | undefined> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		onReadError?.(file, error);
		return undefined;
	}
	const calls: SubAgentCall[] = [];
	for (const record of jsonlRecords(text)) {
		const usage = usageOf(record);
		if (usage === undefined) continue;
		let at = Number.NaN;
		if (typeof record === "object" && record !== null && "timestamp" in record) {
			const timestamp: unknown = record.timestamp;
			if (typeof timestamp === "string") at = Date.parse(timestamp);
		}
		calls.push({ at, cost: num(usage.cost?.total) });
	}
	return calls;
}
