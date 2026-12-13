// Cost ceiling (`costCap` in config): the ledger day totals, read from the session files a turn wrote. The live
// turn-ceiling texts live in `turn-cap.ts`. The numbers are omp's own price conversion (`usage.cost.total`), never
// the provider's bill — an OAuth subscription turn is still priced here, so the ceiling is a runaway brake, not an
// accounting figure.
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { localDay } from "../time";
import { readSessionTailLines } from "./session-tail";
import { jsonlRecords, num, USAGE_NEEDLE, usageOf } from "./usage";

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
	/** Per-transcript charged priced-record counts, when the caller passed `chargedSubAgent`: the next charge
	 * skips these records, so a timestamp-less record is charged once, not every turn (r73 C2 F1). */
	subAgentCharged?: SubAgentCharged;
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
export type DayShare = { cost: number; calls: number };
export const bucketFor = (map: Record<string, DayShare>, day: string): DayShare => (map[day] ??= { cost: 0, calls: 0 });

/** Totals from per-day buckets, earliest first. */
export function daySplitTotals(byDay: Record<string, DayShare>): Omit<WindowCost, "lastEntryId"> {
	const totals: Omit<WindowCost, "lastEntryId"> = { cost: 0, calls: 0, byDay: [] };
	for (const [day, sub] of Object.entries(byDay).sort(([a], [b]) => (a < b ? -1 : 1))) {
		totals.cost += sub.cost;
		totals.calls += sub.calls;
		totals.byDay.push({ day, cost: sub.cost, calls: sub.calls });
	}
	return totals;
}

/** Per-transcript charged priced-record counts: the next charge skips these records (r73 C2 F1). */
type SubAgentCharged = Array<{ file: string; records: number }>;

/** A parsed `charged:<origin>` cursor. */
interface ChargedCursor {
	sessionFile: string;
	entryId: string;
	endOffset?: number;
	subAgentCharged?: SubAgentCharged;
}

/**
 * Key prefix for the last billed session-file entry (`<sessionFile>\t<entryId>`) in `slack_cursors`, so between-turn
 * `model_usage` records (such as idle compaction) are picked up once on the next charge.
 */
const CHARGED_CURSOR_PREFIX = "charged:";

export function chargedCursorKey(originKey: string): string {
	return `${CHARGED_CURSOR_PREFIX}${originKey}`;
}

/** A `charged:<origin>` cursor: `<sessionFile>\t<entryId>`, with a trailing charge (r71 F7) `\t<endOffset>`, and with sub-agent marks (r73 C2 F1) `\t<{"<file>": <records>, ...}>` after the offset (or the id when there is none). Older 2- and 3-field forms still parse. */
export function parseChargedCursor(raw: string | undefined): ChargedCursor | undefined {
	const [file, id, third, fourth, extra] = raw?.split("\t") ?? [];
	if (!file || !id || extra !== undefined) return undefined;
	const marks = (value: string): SubAgentCharged | undefined => {
		try {
			const parsed = JSON.parse(value) as Record<string, unknown>;
			const out = Object.entries(parsed).flatMap(([f, r]) =>
				typeof r === "number" && Number.isInteger(r) && r >= 0 ? [{ file: f, records: r }] : [],
			);
			return out.length > 0 ? out : undefined;
		} catch {
			return undefined;
		}
	};
	if (fourth !== undefined) {
		const endOffset = Number(third);
		if (!Number.isInteger(endOffset) || endOffset <= 0) return undefined;
		const subAgentCharged = marks(fourth);
		if (subAgentCharged === undefined) return undefined;
		return { sessionFile: file, entryId: id, endOffset, subAgentCharged };
	}
	if (third === undefined) return { sessionFile: file, entryId: id };
	const endOffset = Number(third);
	if (Number.isInteger(endOffset) && endOffset > 0) return { sessionFile: file, entryId: id, endOffset };
	const subAgentCharged = marks(third);
	if (subAgentCharged === undefined) return undefined;
	return { sessionFile: file, entryId: id, subAgentCharged };
}

/** The cursor value for a charge: `<file>\t<id>`, plus the trailing offset and the sub-agent marks when any. */
export function formatChargedCursor(
	sessionFile: string,
	entryId: string,
	endOffset?: number,
	subAgentCharged?: SubAgentCharged,
): string {
	const fields = [sessionFile, entryId];
	if (endOffset !== undefined) fields.push(String(endOffset));
	if (subAgentCharged !== undefined && subAgentCharged.length > 0)
		fields.push(JSON.stringify(Object.fromEntries(subAgentCharged.map(({ file, records }) => [file, records]))));
	return fields.join("\t");
}

/**
 * The cost of one turn, from the session files it wrote (`src/turn/usage.ts` rules: assistant `message.usage` plus
 * `model_usage` records). The turn's own session counts the entries after `afterEntryId` (the leaf read right before
 * the prompt), so an earlier turn's spend never repeats; sub-agent transcripts (`<stem>/<name>.jsonl`, the files omp
 * writes beside a session) count the records after the cursor entry's own `timestamp` — the cursor predates the
 * turn, so a retry re-reading from the kept cursor with the retrying turn's `from` still recovers the failed
 * window's sub-agent spend instead of dropping it (r72 F1). Without a cursor (an empty session) the turn's own
 * records are windowed by `timestamp` too, and so are the sub-agent transcripts, from `from`. A timestamp-less
 * sub-agent record counts once: `chargedSubAgent` carries the per-transcript charged record counts, and the new
 * counts come back in `subAgentCharged` for the charged cursor (r73 C2 F1).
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
	/** Priced records of each sub-agent transcript already charged: skipped, and the new counts come back in
	 * `subAgentCharged` (r73 C2 F1). */
	chargedSubAgent?: ReadonlyMap<string, number>;
	onReadError?: (file: string, error: unknown) => void;
	/** Settle usage past the last id-bearing record instead of holding it (r71 F7): without a later id the hold
	 * would drop it for good, so the charge that sees the file end takes it and reports `endOffset`. */
	chargeTrailing?: boolean;
}): Promise<WindowCost> {
	// 커서가 있으면 꼬리부터 읽는다: 커서 줄부터 끝까지만 파싱한다(보통 마지막 64 KiB 안). 커서가 없으면
	// 전체를 읽어야 한다(타임스탬프 창은 파일 어디에나 있을 수 있다). 꼬리 레코드는 커서 줄이 0번이라
	// `start = 1`이며, 아래 루프의 `index >= start - 1` 조건이 커서 줄부터의 id를 그대로 본다.
	let records: unknown[];
	let start = 0,
		cursorAt: number | undefined;
	if (input.afterEntryId !== null) {
		const tail = await readSessionTailLines(input.sessionFile, input.afterEntryId);
		if (!tail.found) throw new EntryNotFoundError(input.afterEntryId, input.sessionFile);
		// No needles: `start`, `lastEntryIndex` and `endOffset` count records by line, so every line has to be parsed.
		records = [...jsonlRecords(tail.lines.join("\n"))];
		start = 1;
		// A trailing charge already settled the records after the cursor line up to `afterEntryOffset`:
		// drop them (cursor line included) so the next charge starts at the first unsettled record.
		if (input.afterEntryOffset !== undefined && input.afterEntryOffset > 0) {
			// The slice drops the cursor line itself: keep its timestamp, or the sub-agent window below
			// falls back to the retrying turn's `from` and drops the failed window's sub-agent spend (r73 F1).
			cursorAt = timestampOf(records[0]);
			records = records.slice(input.afterEntryOffset + 1);
			start = 0;
		}
	} else {
		// Without a cursor no offset is counted (the timestamp window bounds the read), so the usage gate may skip.
		records = [...jsonlRecords(await readFile(input.sessionFile, "utf8"), { needles: USAGE_NEEDLE })];
	}
	const inWindow = (record: unknown): boolean => {
		const at = timestampOf(record);
		return at !== undefined && at >= input.from && at <= input.to;
	};
	// The ledger day of one record's own timestamp; a record without a parseable timestamp lands on the charge
	// day (`to`), as a single-day charge does today.
	const dayOf = (record: unknown): string => ledgerDay(timestampOf(record) ?? input.to, input.timezone);
	let lastEntryId: string | undefined;
	let lastEntryIndex = -1;
	// Usage past the last id-bearing record in range is not covered by the cursor the charge advances to, so it
	// would be charged again on the next turn: hold it until an id-bearing record covers it (its own id covers
	// its own usage), and let the next charge pick up what is still held then. Held usage keeps its own day, so
	// a record written before midnight and covered after it still charges to the old day.
	let pendingDays: Record<string, DayShare> = {};
	const byDay: Record<string, DayShare> = {};
	const releasePending = (): void => {
		for (const [day, sub] of Object.entries(pendingDays)) {
			const bucket = bucketFor(byDay, day);
			bucket.cost += sub.cost;
			bucket.calls += sub.calls;
		}
		pendingDays = {};
	};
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
			releasePending();
		}
	}
	let endOffset: number | undefined;
	if (input.chargeTrailing === true && input.afterEntryId !== null && lastEntryId !== undefined) {
		if (Object.keys(pendingDays).length > 0) {
			releasePending();
			endOffset = records.length - 1 - lastEntryIndex;
		}
	}
	cursorAt ??= input.afterEntryId === null ? undefined : timestampOf(records[start - 1]);
	const sub = await subAgentWindowCost({
		sessionFile: input.sessionFile,
		from: cursorAt ?? input.from,
		to: input.to,
		timezone: input.timezone,
		cache: input.cache,
		chargedSubAgent: input.chargedSubAgent,
		onReadError: input.onReadError,
	});
	for (const day of sub.byDay) {
		const bucket = bucketFor(byDay, day.day);
		bucket.cost += day.cost;
		bucket.calls += day.calls;
	}
	const totals: WindowCost = {
		...daySplitTotals(byDay),
		...(lastEntryId === undefined ? {} : { lastEntryId }),
		...(endOffset === undefined ? {} : { endOffset }),
		...(sub.subAgentCharged === undefined ? {} : { subAgentCharged: sub.subAgentCharged }),
	};
	return totals;
}

/**
 * The live half of a turn's total: the priced calls of its sub-agent transcripts (`<stem>/<name>.jsonl`, down to
 * `SUB_AGENT_DEPTH`) whose `timestamp` falls inside `[from, to]`, split by ledger day in `byDay` like
 * `sessionWindowCost`. A missing sub-agent directory is a turn without sub-agents (cost 0, no error), also when
 * omp has not written the session file yet.
 * `cache` keeps each transcript's `(size, mtimeMs)` and its calls, so a file that did not change is not parsed
 * again; a transcript that cannot be read is reported to `onReadError` and counts 0. `chargedSubAgent` skips the
 * records an earlier charge already took, and the new counts come back in `subAgentCharged` (r73 C2 F1).
 */
export async function subAgentWindowCost(input: {
	sessionFile: string;
	from: number;
	to: number;
	timezone: string;
	cache?: SubAgentCostCache;
	chargedSubAgent?: ReadonlyMap<string, number>;
	onReadError?: (file: string, error: unknown) => void;
}): Promise<Omit<WindowCost, "lastEntryId">> {
	const byDay: Record<string, DayShare> = {};
	const stem = input.sessionFile.replace(/\.jsonl$/, "");
	if (stem === input.sessionFile || !existsSync(stem)) return { cost: 0, calls: 0, byDay: [] };
	const marks: Array<{ file: string; records: number }> = [];
	for (const file of subAgentFiles(stem)) {
		const calls = await cachedSubAgentCalls(file, input.cache, input.onReadError);
		if (calls === undefined) continue;
		const skip = input.chargedSubAgent?.get(file) ?? 0;
		for (const call of calls) {
			if (call.index < skip) continue;
			if (!inWindowAt(call.at, input.from, input.to)) continue;
			const bucket = bucketFor(byDay, ledgerDay(Number.isFinite(call.at) ? call.at : input.to, input.timezone));
			bucket.cost += call.cost;
			bucket.calls += 1;
		}
		// The watermark stops before the first priced record dated after `to`: it is not chargeable yet, so a
		// later charge still sees it. Older records never charge again (`from` only moves forward).
		const future = calls.findIndex((call) => call.index >= skip && Number.isFinite(call.at) && call.at > input.to);
		marks.push({ file, records: future === -1 ? calls.length : future });
	}
	return { ...daySplitTotals(byDay), ...(input.chargedSubAgent === undefined ? {} : { subAgentCharged: marks }) };
}

/** One priced call of a sub-agent transcript: `at` is `Date.parse` of its `timestamp` (NaN when it has none), `index` its number among the transcript's priced calls (r73 C2 F1). */
interface SubAgentCall {
	at: number;
	cost: number;
	index: number;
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

/** The `timestamp` of one record as ms, undefined when it has none or it does not parse. */
export const timestampOf = (record: unknown): number | undefined => {
	if (typeof record !== "object" || record === null || !("timestamp" in record)) return undefined;
	const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
	return Number.isFinite(at) ? at : undefined;
};

/** In-window when `at` falls in `[from, to]`; a timestamp-less call falls back to the charge day (`to`), like the main file's `dayOf` — it is charged, never silently dropped. */
const inWindowAt = (at: number, from: number, to: number): boolean => {
	const ms = Number.isFinite(at) ? at : to;
	return ms >= from && ms <= to;
};

/**
 * The `<stem>/<name>.jsonl` files of a session, down to `SUB_AGENT_DEPTH`: one level per call, then each
 * transcript's own `<name>/` directory one level deeper, so every file is listed exactly once. The status listing
 * (`ops/subagents`) shares it with the cost read, so both see the same files.
 */
export function subAgentFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return [...new Bun.Glob("**/*.jsonl").scanSync({ cwd: dir })]
		.filter((rel) => rel.split(/[\\/]/).length <= SUB_AGENT_DEPTH)
		.map((rel) => join(dir, rel));
}

/** One transcript's priced calls, through `cache` when given: an unchanged `(size, mtimeMs)` skips the read; undefined when it could not be read (`onReadError` hears why). */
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
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		onReadError?.(file, error);
		return undefined;
	}
	const calls: SubAgentCall[] = [];
	for (const record of jsonlRecords(text, { needles: USAGE_NEEDLE })) {
		const usage = usageOf(record);
		if (usage === undefined) continue;
		calls.push({ at: timestampOf(record) ?? Number.NaN, cost: num(usage.cost?.total), index: calls.length });
	}
	cache?.files.set(file, { size, mtimeMs, calls });
	return calls;
}
