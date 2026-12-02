import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	agyConversationDbPath,
	decodeModelUsageStats,
	peekAgyModelStepIdx,
	readAgyFallbackUsage,
	readAgyModelStepsAfter,
} from "../src/omp/agy-usage-db";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

const tempDirs: string[] = [];
const tempDir = (prefix: string): string => trackedTempDir(tempDirs, prefix);

afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function encodeVarint(value: number): number[] {
	let n = BigInt(value);
	const out: number[] = [];
	while (n >= 0x80n) {
		out.push(Number((n & 0x7fn) | 0x80n));
		n >>= 7n;
	}
	out.push(Number(n));
	return out;
}

function encodeFieldVarint(field: number, value: number): number[] {
	return [...encodeVarint(field << 3), ...encodeVarint(value)];
}

function encodeFieldBytes(field: number, bytes: readonly number[]): number[] {
	return [...encodeVarint((field << 3) | 2), ...encodeVarint(bytes.length), ...bytes];
}

function encodeStepMetadata(usage: {
	input?: number;
	output?: number;
	cacheWrite?: number;
	cacheRead?: number;
	thought?: number;
}): Uint8Array {
	const sub: number[] = [...encodeFieldVarint(1, 1669)];
	if (usage.input !== undefined) sub.push(...encodeFieldVarint(2, usage.input));
	if (usage.output !== undefined) sub.push(...encodeFieldVarint(3, usage.output));
	if (usage.cacheWrite !== undefined) sub.push(...encodeFieldVarint(4, usage.cacheWrite));
	if (usage.cacheRead !== undefined) sub.push(...encodeFieldVarint(5, usage.cacheRead));
	// Include wire-1 (64-bit) and wire-5 (32-bit) skip paths inside submessage too.
	sub.push(...encodeVarint((6 << 3) | 1), 0, 0, 0, 0, 0, 0, 0, 0);
	if (usage.thought !== undefined) sub.push(...encodeFieldVarint(9, usage.thought));
	const outer: number[] = [
		...encodeFieldVarint(1, 42),
		...encodeVarint((2 << 3) | 5),
		1,
		2,
		3,
		4,
		...encodeFieldBytes(9, sub),
	];
	return Uint8Array.from(outer);
}

function createStepsDb(
	dbPath: string,
	rows: Array<{ idx: number; stepType: number; status: number; metadata: Uint8Array | null }>,
): void {
	const db = new Database(dbPath);
	try {
		db.exec(
			"CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, metadata blob)",
		);
		const stmt = db.query("INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)");
		const insertAll = db.transaction(() => {
			for (const row of rows) stmt.run(row.idx, row.stepType, row.status, row.metadata);
		});
		insertAll();
	} finally {
		db.close();
	}
}

const VALID_UUID = "ca5ef612-e872-43d3-8eb6-ba8b1f16a323";

describe("agy-usage-db", () => {
	test("decodes protobuf field 9 usage counters and rejects malformed blobs", () => {
		const blob = encodeStepMetadata({ input: 2580, output: 195, cacheWrite: 12, cacheRead: 313176, thought: 91 });
		expect(decodeModelUsageStats(blob)).toEqual({
			inputTokens: 2580,
			outputTokens: 195,
			cachedWriteTokens: 12,
			cachedReadTokens: 313176,
			thoughtTokens: 91,
		});
		// Missing field 9 -> undefined; truncated length -> undefined; invalid wire type -> undefined.
		expect(decodeModelUsageStats(Uint8Array.from(encodeFieldVarint(1, 7)))).toBeUndefined();
		expect(decodeModelUsageStats(blob.subarray(0, blob.length - 3))).toBeUndefined();
		expect(decodeModelUsageStats(Uint8Array.from([(9 << 3) | 6]))).toBeUndefined();
	});

	test("validates UUID session ids and safe appDataDir components", () => {
		const root = tempDir("jabbu-agy-path-");
		expect(agyConversationDbPath(VALID_UUID, "antigravity-cli-acct-sgkim", { geminiDir: root })).toBe(
			join(root, "antigravity-cli-acct-sgkim", "conversations", `${VALID_UUID}.db`),
		);
		expect(agyConversationDbPath(VALID_UUID, undefined, { baseEnv: { GEMINI_HOME: join(root, "custom-gem") } })).toBe(
			join(root, "custom-gem", "antigravity-cli", "conversations", `${VALID_UUID}.db`),
		);
		expect(agyConversationDbPath(`fake-${VALID_UUID}`, undefined, { geminiDir: root })).toBeUndefined();
		expect(agyConversationDbPath(`../${VALID_UUID}`, undefined, { geminiDir: root })).toBeUndefined();
		expect(agyConversationDbPath(VALID_UUID, "../escape", { geminiDir: root })).toBeUndefined();
		expect(agyConversationDbPath(VALID_UUID, "bad/dir", { geminiDir: root })).toBeUndefined();
	});

	test("reads step cursors and aggregates multi-batch steps read-only without creating missing DBs", () => {
		const root = tempDir("jabbu-agy-db-");
		const missingPath = join(root, "missing", "conversations", `${VALID_UUID}.db`);
		expect(peekAgyModelStepIdx(missingPath)).toBe(-1);
		expect(readAgyModelStepsAfter(missingPath, -1)).toBeUndefined();
		expect(readAgyFallbackUsage(missingPath, -1)).toBeUndefined();
		expect(existsSync(missingPath)).toBe(false);

		const dbDir = join(root, "antigravity-cli", "conversations");
		mkdirSync(dbDir, { recursive: true });
		const dbPath = join(dbDir, `${VALID_UUID}.db`);
		const rows: Array<{ idx: number; stepType: number; status: number; metadata: Uint8Array | null }> = [
			// Prior turn step + non-model step + incomplete step + malformed row after cursor.
			{ idx: 1, stepType: 15, status: 3, metadata: encodeStepMetadata({ input: 500, output: 50, cacheRead: 100 }) },
			{ idx: 2, stepType: 132, status: 3, metadata: encodeStepMetadata({ input: 999, output: 99 }) },
			{ idx: 3, stepType: 15, status: 2, metadata: encodeStepMetadata({ input: 888, output: 88 }) },
			{ idx: 4, stepType: 15, status: 3, metadata: Uint8Array.from([0xff, 0xff]) },
		];
		// > 256 completed model steps after idx=1 to exercise BATCH_SIZE paging.
		for (let i = 0; i < 260; i++) {
			rows.push({
				idx: 10 + i,
				stepType: 15,
				status: 3,
				metadata: encodeStepMetadata({ input: 10, output: 2, cacheWrite: i === 0 ? 5 : 0, cacheRead: 20, thought: 1 }),
			});
		}
		createStepsDb(dbPath, rows);

		expect(peekAgyModelStepIdx(dbPath)).toBe(269);
		const batch = readAgyModelStepsAfter(dbPath, 1);
		expect(batch).toEqual({
			maxIdx: 269,
			calls: 260,
			usage: {
				inputTokens: 2600,
				outputTokens: 520,
				cachedWriteTokens: 5,
				cachedReadTokens: 5200,
				thoughtTokens: 260,
			},
		});
		expect(readAgyFallbackUsage(dbPath, 1)).toEqual({
			input: 2600,
			output: 520,
			cacheRead: 5200,
			cacheWrite: 5,
		});
		expect(readAgyFallbackUsage(dbPath, 269)).toBeUndefined();

		const unreadable = join(dbDir, "unreadable.db");
		writeFileSync(unreadable, "not-sqlite");
		expect(peekAgyModelStepIdx(unreadable)).toBeUndefined();
		expect(readAgyModelStepsAfter(unreadable, -1)).toBeUndefined();
	});
});
