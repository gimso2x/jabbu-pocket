/*
 * Read-only SQLite fallback for completed `agy` model step tokens (`conversations/<uuid>.db`).
 * Adapted from `omp-antigravity-acp-provider` `usage-db.ts` (MIT).
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OmpUsage } from "./driver";

const ACP_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SAFE_APP_DATA = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BATCH_SIZE = 256;

export interface AgyStepUsage {
	inputTokens: number;
	outputTokens: number;
	cachedWriteTokens: number;
	cachedReadTokens: number;
	thoughtTokens: number;
}

export interface AgyStepUsageBatch {
	maxIdx: number;
	calls: number;
	usage: AgyStepUsage;
}

export interface AgyDbPathOptions {
	geminiDir?: string | undefined;
	env?: Record<string, string | undefined> | undefined;
	baseEnv?: Record<string, string | undefined> | undefined;
}

/** Resolves `<geminiDir>/<appDataDir>/conversations/<uuid>.db` only when both id and subdir are safe. */
export function agyConversationDbPath(
	sessionId: string | undefined,
	appDataDir: string | undefined,
	options?: AgyDbPathOptions,
): string | undefined {
	if (sessionId === undefined || !ACP_UUID.test(sessionId)) return undefined;
	const dir = appDataDir ?? "antigravity-cli";
	if (!SAFE_APP_DATA.test(dir) || dir.includes("..")) return undefined;
	const geminiHome = options?.env?.GEMINI_HOME?.trim() || options?.baseEnv?.GEMINI_HOME?.trim();
	const home = options?.env?.HOME || options?.baseEnv?.HOME || process.env.HOME || homedir();
	const geminiDir = options?.geminiDir ?? (geminiHome || join(home, ".gemini"));
	return join(geminiDir, dir, "conversations", `${sessionId}.db`);
}

function readVarint(buf: Uint8Array, offset: number): { value: bigint; next: number } | undefined {
	let value = 0n;
	let shift = 0n;
	for (let index = 0; index < 10; index++) {
		const byte = buf[offset + index];
		if (byte === undefined) return undefined;
		value |= BigInt(byte & 0x7f) << shift;
		if ((byte & 0x80) === 0) return { value, next: offset + index + 1 };
		shift += 7n;
	}
	return undefined;
}

function countInt(raw: bigint): number {
	const signed = BigInt.asIntN(64, raw);
	if (signed <= 0n) return 0;
	return signed > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(signed);
}

function parseUsageSubmessage(buf: Uint8Array, target: AgyStepUsage): boolean {
	let position = 0;
	while (position < buf.length) {
		const tag = readVarint(buf, position);
		if (tag === undefined) return false;
		position = tag.next;
		const field = Number(tag.value >> 3n);
		const wire = Number(tag.value & 7n);
		if (field <= 0) return false;
		if (wire === 0) {
			const value = readVarint(buf, position);
			if (value === undefined) return false;
			position = value.next;
			const decoded = countInt(value.value);
			if (field === 2) target.inputTokens = decoded;
			else if (field === 3) target.outputTokens = decoded;
			else if (field === 4) target.cachedWriteTokens = decoded;
			else if (field === 5) target.cachedReadTokens = decoded;
			else if (field === 9) target.thoughtTokens = decoded;
		} else if (wire === 1) {
			if (position + 8 > buf.length) return false;
			position += 8;
		} else if (wire === 2) {
			const length = readVarint(buf, position);
			if (length === undefined) return false;
			const bytes = Number(length.value);
			if (length.value < 0n || !Number.isSafeInteger(bytes) || length.next + bytes > buf.length) return false;
			position = length.next + bytes;
		} else if (wire === 5) {
			if (position + 4 > buf.length) return false;
			position += 4;
		} else {
			return false;
		}
	}
	return true;
}

/** Decodes protobuf field 9 usage counters from an `agy` `steps.metadata` blob. */
export function decodeModelUsageStats(metadata: Uint8Array): AgyStepUsage | undefined {
	let position = 0;
	let found = false;
	const stats: AgyStepUsage = {
		inputTokens: 0,
		outputTokens: 0,
		cachedWriteTokens: 0,
		cachedReadTokens: 0,
		thoughtTokens: 0,
	};
	while (position < metadata.length) {
		const tag = readVarint(metadata, position);
		if (tag === undefined) return undefined;
		position = tag.next;
		const field = Number(tag.value >> 3n);
		const wire = Number(tag.value & 7n);
		if (field <= 0) return undefined;
		if (wire === 0) {
			const value = readVarint(metadata, position);
			if (value === undefined) return undefined;
			position = value.next;
		} else if (wire === 1) {
			if (position + 8 > metadata.length) return undefined;
			position += 8;
		} else if (wire === 2) {
			const length = readVarint(metadata, position);
			if (length === undefined) return undefined;
			const bytes = Number(length.value);
			if (length.value < 0n || !Number.isSafeInteger(bytes) || length.next + bytes > metadata.length) return undefined;
			if (field === 9) {
				if (!parseUsageSubmessage(metadata.subarray(length.next, length.next + bytes), stats)) return undefined;
				found = true;
			}
			position = length.next + bytes;
		} else if (wire === 5) {
			if (position + 4 > metadata.length) return undefined;
			position += 4;
		} else {
			return undefined;
		}
	}
	return found ? stats : undefined;
}

function openReadOnly(dbPath: string): Database {
	const db = new Database(dbPath, { readonly: true, strict: true });
	try {
		db.exec("PRAGMA busy_timeout = 100; PRAGMA cache_size = -256; PRAGMA mmap_size = 0;");
	} catch {
		// catch-ok: best-effort read-only pragma
	}
	return db;
}

/** Current highest completed model step index (`-1` when the DB does not exist yet). */
export function peekAgyModelStepIdx(dbPath: string | undefined): number | undefined {
	if (dbPath === undefined) return undefined;
	if (!existsSync(dbPath)) return -1;
	try {
		const db = openReadOnly(dbPath);
		try {
			const row = db
				.query<{ maxIdx: number | bigint }, []>(
					"SELECT COALESCE(MAX(idx), -1) AS maxIdx FROM steps WHERE step_type = 15 AND status = 3",
				)
				.get();
			const raw = row?.maxIdx;
			if (typeof raw === "number" && Number.isFinite(raw)) return raw;
			if (typeof raw === "bigint") return Number(raw);
			return undefined;
		} finally {
			db.close();
		}
	} catch {
		// catch-ok: read-only fallback; unreadable or busy agy DB must not break turn
		return undefined;
	}
}

/** Sums decoded usage stats across completed model steps with `idx > afterIdx`. */
export function readAgyModelStepsAfter(
	dbPath: string | undefined,
	afterIdx: number | undefined,
): AgyStepUsageBatch | undefined {
	if (dbPath === undefined || afterIdx === undefined || !existsSync(dbPath)) return undefined;
	try {
		const db = openReadOnly(dbPath);
		try {
			const stmt = db.query<{ idx: number | bigint; metadata: Uint8Array | null }, [number, number, number]>(
				"SELECT idx, metadata FROM steps WHERE step_type = 15 AND status = 3 AND idx > ? ORDER BY idx ASC LIMIT ? OFFSET ?",
			);
			let cursor = afterIdx;
			let offset = 0;
			let maxIdx = afterIdx;
			let calls = 0;
			const usage: AgyStepUsage = {
				inputTokens: 0,
				outputTokens: 0,
				cachedWriteTokens: 0,
				cachedReadTokens: 0,
				thoughtTokens: 0,
			};
			for (;;) {
				const rows = stmt.all(cursor, BATCH_SIZE, offset);
				if (rows.length === 0) break;
				let lastRowIdx = cursor;
				for (const row of rows) {
					const rawIdx = row.idx;
					const idx =
						typeof rawIdx === "number" && Number.isFinite(rawIdx)
							? rawIdx
							: typeof rawIdx === "bigint"
								? Number(rawIdx)
								: undefined;
					if (idx !== undefined && idx > lastRowIdx) lastRowIdx = idx;
					const rawMeta = row.metadata;
					const metadata = rawMeta instanceof Uint8Array ? rawMeta : undefined;
					if (idx === undefined || metadata === undefined) continue;
					const decoded = decodeModelUsageStats(metadata);
					if (decoded === undefined) continue;
					if (idx > maxIdx) maxIdx = idx;
					calls += 1;
					usage.inputTokens += decoded.inputTokens;
					usage.outputTokens += decoded.outputTokens;
					usage.cachedWriteTokens += decoded.cachedWriteTokens;
					usage.cachedReadTokens += decoded.cachedReadTokens;
					usage.thoughtTokens += decoded.thoughtTokens;
				}
				if (rows.length < BATCH_SIZE) break;
				if (lastRowIdx > cursor) {
					cursor = lastRowIdx;
					offset = 0;
				} else {
					offset += rows.length;
				}
			}
			return calls === 0 ? undefined : { maxIdx, calls, usage };
		} finally {
			db.close();
		}
	} catch {
		// catch-ok: read-only fallback; unreadable or busy agy DB must not break turn
		return undefined;
	}
}

/** Converts SQLite step usage delta after `afterIdx` into `OmpUsage`, or `undefined` when unavailable. */
export function readAgyFallbackUsage(dbPath: string | undefined, afterIdx: number | undefined): OmpUsage | undefined {
	const batch = readAgyModelStepsAfter(dbPath, afterIdx);
	if (batch === undefined) return undefined;
	const { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens } = batch.usage;
	return {
		input: inputTokens,
		output: outputTokens,
		cacheRead: cachedReadTokens,
		...(cachedWriteTokens > 0 ? { cacheWrite: cachedWriteTokens } : {}),
	};
}
