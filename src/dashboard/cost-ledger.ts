import { closeSync, openSync, readSync, type Stats, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { LANE_ORIGIN_PREFIX, MONITOR_ORIGIN_PREFIX, TASK_ORIGIN_PREFIX } from "../core/origin-prefixes";
import { previewLine } from "../core/preview-line";
import { userInputText } from "../core/turn-entry";
import { CURRENT_REQUEST_MARKER } from "../core/types";
import { iterJsonlRecords } from "../omp/jsonl";
import { skipsLine } from "../omp/session-line-gate";
import { isRecord } from "../omp/type-guards";
import type { Section } from "../ops/section";
import { sectionCache } from "../ops/section-cache";
import { localDay } from "../time";
import { allSessionFiles, num, USAGE_NEEDLE, usageOf } from "../turn/usage";
import { readDb } from "./read-db";
import { maskText } from "./trace-transcript";

/**
 * The system view's "7일 비용" card (from modulor `modulor-cost`): model cost per day, the five costliest
 * sessions and the cache-write share, from the session files under `<home>/sessions` (read with
 * `turn/usage.ts` `usageOf`). A byte offset per file lives in this process only (a `Map` keyed by home) so a refresh
 * reads only the lines appended since; a file that shrank or got a new inode is read again from the start. The card
 * writes nothing: a dashboard GET leaves no file behind (`docs/architecture.md` §7).
 */

export const COST_LEDGER_TTL_MS = 15 * 60_000;
const DAYS = 7;
const TOP = 5;

/** Per local day (`YYYYMMDD`): cost in dollars and the cache-write part of it. */
type DayCosts = Record<string, { cost: number; cacheWrite: number }>;

interface FileEntry {
	ino: number;
	/** Bytes consumed: the end of the last whole line read. */
	offset: number;
	days: DayCosts;
}

interface LedgerState {
	files: Record<string, FileEntry>;
}

export type CostSessionKind = "대화" | "레인" | "TASK" | "모니터";

export interface CostLedgerInfo {
	/** Oldest first, {@link DAYS} entries ending today (`MM-DD`). */
	days: Array<{ day: string; cost: number }>;
	/** At most {@link TOP}, costliest first. */
	top: Array<{ title: string; kind: CostSessionKind; cost: number }>;
	/** Per-day (`MM-DD`) top sessions for drilldown, costliest first. */
	dayTop?: Record<string, Array<{ title: string; kind: CostSessionKind; cost: number }>>;
	total: number;
	/** Cache-write cost over all cost of the seven days, 0–100. */
	cacheWritePct: number;
}

/**
 * The last refresh's per-file offsets and day costs, by home: in this process only. A refresh replaces its home's entry
 * with the files inside the seven-day window, so the map keeps nothing a restart could not read again from the start.
 */
const states = new Map<string, LedgerState>();

const READ_CHUNK_BYTES = 256 * 1024;
const YIELD_EVERY_BYTES = 4 * 1024 * 1024;
const USAGE_NEEDLE_BUFS = USAGE_NEEDLE.map((needle) => Buffer.from(needle, "utf8"));

function lineHasUsage(line: Buffer): boolean {
	for (const needle of USAGE_NEEDLE_BUFS) {
		if (line.includes(needle)) return true;
	}
	return false;
}

function addCostLine(line: string, entry: FileEntry, timezone: string): void {
	if (line.trim() === "") return;
	if (skipsLine(line, USAGE_NEEDLE)) return;
	let record: unknown;
	try {
		record = JSON.parse(line);
	} catch {
		return;
	}
	const usage = usageOf(record);
	const at = isRecord(record) && typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
	if (usage === undefined || Number.isNaN(at)) return;
	const cost = usage.cost as { total?: unknown; cacheWrite?: unknown } | undefined;
	const key = localDay(at, timezone);
	const day = entry.days[key] ?? { cost: 0, cacheWrite: 0 };
	entry.days[key] = day;
	day.cost += num(cost?.total);
	day.cacheWrite += num(cost?.cacheWrite);
}

/** Reads `file` from `entry.offset` to its last newline in fixed chunks, adding each model call's cost to its day. Returns bytes read. */
function readAppended(file: string, entry: FileEntry, size: number, timezone: string, chunk: Buffer): number {
	const length = size - entry.offset;
	if (length <= 0) return 0;
	const fd = openSync(file, "r");
	let totalRead = 0;
	let consumed = 0;
	let carry: Buffer[] = [];
	let carryLen = 0;
	try {
		while (totalRead < length) {
			const toRead = Math.min(chunk.length, length - totalRead);
			const n = readSync(fd, chunk, 0, toRead, entry.offset + totalRead);
			if (n === 0) break;
			totalRead += n;
			let start = 0;
			while (start < n) {
				const nl = chunk.indexOf(10, start);
				if (nl === -1 || nl >= n) {
					carry.push(Buffer.from(chunk.subarray(start, n)));
					carryLen += n - start;
					break;
				}
				const seg = chunk.subarray(start, nl);
				if (carryLen === 0) {
					if (seg.length > 0 && lineHasUsage(seg)) addCostLine(seg.toString("utf8"), entry, timezone);
					consumed += nl - start + 1;
				} else {
					if (seg.length > 0) carry.push(Buffer.from(seg));
					const full = Buffer.concat(carry, carryLen + seg.length);
					if (lineHasUsage(full)) addCostLine(full.toString("utf8"), entry, timezone);
					consumed += carryLen + seg.length + 1;
					carry = [];
					carryLen = 0;
				}
				start = nl + 1;
			}
		}
	} finally {
		closeSync(fd);
	}
	entry.offset += consumed;
	return totalRead;
}

/**
 * The `localDay` key `days` calendar days before `key`: Gregorian date arithmetic, never 24h steps — a DST
 * spring-forward day has 23 hours, so stepping instants by 24h skips it (and its costs fall out of the window).
 */
const dayKeyBefore = (key: string, days: number): string => {
	const at = new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(4, 6)) - 1, Number(key.slice(6, 8)) - days));
	const pad2 = (n: number): string => String(n).padStart(2, "0");
	return `${at.getUTCFullYear()}${pad2(at.getUTCMonth() + 1)}${pad2(at.getUTCDate())}`;
};

/** The origin key of a session file: the URL-encoded first path part under the sessions root. */
const originOf = (sessionsRoot: string, file: string): string =>
	decodeURIComponent(relative(sessionsRoot, file).split(sep)[0] ?? "");

/**
 * Lane titles by session directory name, from the store: a long title's session dir is shortened
 * (`originDirName`: head + `~` + hash), so decoding the dir name back gives a garbled title. The
 * store's `lanes.session_dir` (`<sessions>/<dir>/e<epoch>`) names the same directory, so its parent
 * maps the dir back to the full title. A missing store, or a schema without the table (a fresh home,
 * the ledger's fake homes), means no map — titles fall back to the decoded dir name as before.
 */
function laneTitlesByDir(home: string): Map<string, string> {
	const titles = new Map<string, string>();
	try {
		const db = readDb(join(home, "jabbu.db"));
		const rows = db.query("SELECT title, session_dir FROM lanes").all() as Array<{
			title: unknown;
			session_dir: unknown;
		}>;
		for (const row of rows) {
			if (typeof row.title !== "string" || row.title === "" || typeof row.session_dir !== "string") continue;
			titles.set(basename(dirname(row.session_dir)), row.title);
		}
	} catch {
		// no store yet, or an older schema: titles fall back to the decoded directory name
	}
	return titles;
}

function kindOf(origin: string): CostSessionKind {
	if (origin.startsWith(TASK_ORIGIN_PREFIX)) return "TASK";
	if (origin.startsWith(LANE_ORIGIN_PREFIX)) return "레인";
	return origin.startsWith(MONITOR_ORIGIN_PREFIX) ? "모니터" : "대화";
}

/** Strip wrapped Discord channel context header so top-cost titles start from `[현재 요청]`. */
function stripPromptHeader(text: string): string {
	const idx = text.lastIndexOf(`\n\n${CURRENT_REQUEST_MARKER}\n`);
	if (idx >= 0) return text.slice(idx + CURRENT_REQUEST_MARKER.length + 3);
	return text.startsWith(`${CURRENT_REQUEST_MARKER}\n`) ? text.slice(CURRENT_REQUEST_MARKER.length + 1) : text;
}

/** The text of a message's first content part (`""` when it is no text). */
function firstPartText(message: Record<string, unknown>): string {
	const part = Array.isArray(message.content) ? message.content.find(isRecord) : undefined;
	return typeof part?.text === "string" ? part.text : "";
}

/** The session's omp title, else its first owner request with text, else the origin key — one masked line. */
function titleOf(origin: string, files: string[]): string {
	const prefix = [TASK_ORIGIN_PREFIX, LANE_ORIGIN_PREFIX].find((p) => origin.startsWith(p));
	if (prefix !== undefined) return origin.slice(prefix.length);
	for (const file of files) {
		try {
			for (const record of iterJsonlRecords(file, { needles: ['"title"', '"user"'] })) {
				if (record.type === "title" && typeof record.title === "string" && record.title.trim() !== "") {
					return previewLine(maskText(record.title), origin);
				}
				const request = stripPromptHeader(userInputText(record, firstPartText) ?? "");
				if (request.trim() !== "") return previewLine(maskText(request), origin);
			}
		} catch {
			// gone since listing
		}
	}
	return origin;
}

/**
 * One refresh of the ledger: reads the appended bytes of every session file touched within the seven days, keeps the
 * offsets in memory and returns the card with the bytes read. Days and files older than the window are dropped.
 */
export async function updateCostLedger(
	home: string,
	now: number,
	timezone: string,
): Promise<{ info: CostLedgerInfo; bytesRead: number }> {
	const sessionsRoot = join(home, "sessions");
	const state = states.get(home) ?? { files: {} };
	const today = localDay(now, timezone);
	const dayKeys = Array.from({ length: DAYS }, (_, i) => dayKeyBefore(today, DAYS - 1 - i));
	const next: LedgerState = { files: {} };
	const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
	let bytesRead = 0;
	let sinceYield = 0;
	for (const file of allSessionFiles(sessionsRoot)) {
		let stat: Stats;
		try {
			stat = statSync(file);
		} catch {
			continue;
		}
		if (now - stat.mtimeMs > (DAYS + 1) * 86_400_000) continue; // a pre-filter only; the day keys do the precise cut
		const known = state.files[file];
		const entry: FileEntry =
			known !== undefined && known.ino === stat.ino && known.offset <= stat.size
				? known
				: { ino: stat.ino, offset: 0, days: {} };
		const read = readAppended(file, entry, stat.size, timezone, chunk);
		bytesRead += read;
		sinceYield += read;
		entry.days = Object.fromEntries(Object.entries(entry.days).filter(([day]) => dayKeys.includes(day)));
		next.files[file] = entry;
		if (sinceYield >= YIELD_EVERY_BYTES) {
			sinceYield = 0;
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
	}
	states.set(home, next);
	const perDay = new Map(dayKeys.map((day) => [day, 0]));
	const perOrigin = new Map<string, { cost: number; files: string[] }>();
	const perDayOrigin = new Map<string, Map<string, number>>();
	const storeTitleByOrigin = new Map<string, string>();
	const laneTitles = laneTitlesByDir(home);
	let cacheWrite = 0;
	for (const [file, entry] of Object.entries(next.files)) {
		const origin = originOf(sessionsRoot, file);
		const storeTitle = laneTitles.get(relative(sessionsRoot, file).split(sep)[0] ?? "");
		if (storeTitle !== undefined) storeTitleByOrigin.set(origin, storeTitle);
		const session = perOrigin.get(origin) ?? { cost: 0, files: [] };
		session.files.push(file);
		for (const [day, costs] of Object.entries(entry.days)) {
			perDay.set(day, (perDay.get(day) ?? 0) + costs.cost);
			session.cost += costs.cost;
			cacheWrite += costs.cacheWrite;
			let dayMap = perDayOrigin.get(day);
			if (dayMap === undefined) {
				dayMap = new Map();
				perDayOrigin.set(day, dayMap);
			}
			dayMap.set(origin, (dayMap.get(origin) ?? 0) + costs.cost);
		}
		perOrigin.set(origin, session);
	}
	const titles = new Map<string, string>();
	const titleFor = (origin: string): string => {
		const cached = titles.get(origin);
		if (cached !== undefined) return cached;
		// A shortened dir decodes to a garbled head: the store's title is the lane's real name.
		const stored = storeTitleByOrigin.get(origin);
		const resolved =
			stored === undefined ? titleOf(origin, (perOrigin.get(origin)?.files ?? []).slice().sort()) : maskText(stored);
		titles.set(origin, resolved);
		return resolved;
	};
	const total = [...perDay.values()].reduce((sum, cost) => sum + cost, 0);
	const top = [...perOrigin.entries()]
		.filter(([, session]) => session.cost > 0)
		.sort((a, b) => b[1].cost - a[1].cost)
		.slice(0, TOP)
		.map(([origin, session]) => ({
			title: titleFor(origin),
			kind: kindOf(origin),
			cost: session.cost,
		}));
	const dayTop: NonNullable<CostLedgerInfo["dayTop"]> = {};
	for (const dayKey of dayKeys) {
		const map = perDayOrigin.get(dayKey);
		if (map === undefined) continue;
		const list = [...map.entries()]
			.filter(([, cost]) => cost > 0)
			.sort((a, b) => b[1] - a[1])
			.slice(0, TOP)
			.map(([origin, cost]) => ({
				title: titleFor(origin),
				kind: kindOf(origin),
				cost,
			}));
		if (list.length > 0) dayTop[`${dayKey.slice(4, 6)}-${dayKey.slice(6)}`] = list;
	}
	return {
		info: {
			days: dayKeys.map((day) => ({ day: `${day.slice(4, 6)}-${day.slice(6)}`, cost: perDay.get(day) ?? 0 })),
			top,
			...(Object.keys(dayTop).length > 0 ? { dayTop } : {}),
			total,
			cacheWritePct: total === 0 ? 0 : Math.round((cacheWrite / total) * 100),
		},
		bytesRead,
	};
}

const cache = sectionCache<CostLedgerInfo>(COST_LEDGER_TTL_MS);

/** The card's section, computed at most once per {@link COST_LEDGER_TTL_MS} per home (the hidden tab polls every minute). */
export function readCostLedger(home: string, now: () => number, timezone: string): Promise<Section<CostLedgerInfo>> {
	return cache.read(home, now, async () => ({
		ok: true,
		...(await updateCostLedger(home, now(), timezone)).info,
	}));
}

/**
 * Test seam: the module-level card cache is keyed by a fixed key and has no TTL a test can wait out, so tests drop it —
 * with the in-memory offsets, which would otherwise carry one home's cursor into the next test.
 */
export const clearCostLedgerCache = (): void => {
	cache.clear();
	states.clear();
};
