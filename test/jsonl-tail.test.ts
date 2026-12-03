import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTailJsonlRecords } from "../src/dashboard/jsonl";

function sessionFile(lines: string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "jabbu-jsonl-tail-"));
	const file = join(dir, "session.jsonl");
	writeFileSync(file, lines.join("\n"));
	return file;
}

describe("readTailJsonlRecords", () => {
	test("a window covering the file reads every record and says so", () => {
		const file = sessionFile([JSON.stringify({ n: 1 }), JSON.stringify({ n: 2 }), JSON.stringify({ n: 3 })]);
		try {
			const { records, wholeFile } = readTailJsonlRecords(file, 1 << 20);
			expect(records.map((r) => r.n)).toEqual([1, 2, 3]);
			expect(wholeFile).toBe(true);
		} finally {
			rmSync(join(file, ".."), { recursive: true, force: true });
		}
	});

	test("a small window reads only the tail and drops the torn first line", () => {
		const lines = Array.from({ length: 10 }, (_, i) => JSON.stringify({ n: i, pad: "x".repeat(20) }));
		const file = sessionFile(lines);
		try {
			const { records, wholeFile } = readTailJsonlRecords(file, 60);
			expect(wholeFile).toBe(false);
			expect(records.length).toBeGreaterThan(0);
			expect(records.length).toBeLessThan(10);
			const last = records[records.length - 1];
			expect(last?.n).toBe(9);
			for (const record of records) expect(typeof record.n).toBe("number");
		} finally {
			rmSync(join(file, ".."), { recursive: true, force: true });
		}
	});

	test("a torn last line is skipped and an empty file reads nothing", () => {
		const file = sessionFile([JSON.stringify({ n: 1 }), '{"n": 2']);
		try {
			const { records, wholeFile } = readTailJsonlRecords(file, 1 << 20);
			expect(records.map((r) => r.n)).toEqual([1]);
			expect(wholeFile).toBe(true);
		} finally {
			rmSync(join(file, ".."), { recursive: true, force: true });
		}
		const empty = sessionFile([]);
		try {
			expect(readTailJsonlRecords(empty, 1 << 20)).toEqual({ records: [], wholeFile: true, droppedLines: 0 });
		} finally {
			rmSync(join(empty, ".."), { recursive: true, force: true });
		}
	});
});
