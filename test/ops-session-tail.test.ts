import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSessionTailLines, readSessionTailLinesSync } from "../src/turn/session-tail";

let tmpDir: string;

beforeEach(() => {
	tmpDir = mkdtempSync(join(tmpdir(), "jabbu-ops-session-tail-"));
});

afterEach(() => {
	rmSync(tmpDir, { recursive: true, force: true });
});

function writeLines(path: string, lines: readonly string[]): void {
	writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
}

test("finds the cursor line and returns only the lines from it, sync and async", async () => {
	const file = join(tmpDir, "small.jsonl");
	const lines = [
		JSON.stringify({ id: "e1", type: "session" }),
		JSON.stringify({ id: "e2", type: "message" }),
		JSON.stringify({ id: "e3", type: "message" }),
	];
	writeLines(file, lines);
	expect(readSessionTailLinesSync(file, "e2")).toEqual({ found: true, lines: lines.slice(1) });
	expect(await readSessionTailLines(file, "e2")).toEqual({ found: true, lines: lines.slice(1) });
	expect(readSessionTailLinesSync(file, "e1")).toEqual({ found: true, lines });
	expect(readSessionTailLinesSync(file, "missing")).toEqual({ found: false, lines: [] });
	expect(await readSessionTailLines(file, "missing")).toEqual({ found: false, lines: [] });
});

test("empty file reports the cursor as missing; a file without a trailing newline still finds it", () => {
	const empty = join(tmpDir, "empty.jsonl");
	writeFileSync(empty, "", "utf8");
	expect(readSessionTailLinesSync(empty, "e1")).toEqual({ found: false, lines: [] });

	const noNewline = join(tmpDir, "no-newline.jsonl");
	writeFileSync(noNewline, JSON.stringify({ id: "e1", type: "message" }), "utf8");
	expect(readSessionTailLinesSync(noNewline, "e1")).toEqual({
		found: true,
		lines: [JSON.stringify({ id: "e1", type: "message" })],
	});
});

test("grows the window until a deep cursor is found, skipping the partial line at each chunk boundary", async () => {
	const file = join(tmpDir, "deep.jsonl");
	// Fixed 39-char lines (+ newline) so a 32-byte first window starts mid-line.
	const pad = (line: string): string => line.padEnd(39, " ");
	const filler = (i: number): string => pad(JSON.stringify({ id: `f${String(i).padStart(4, "0")}`, type: "x" }));
	const fillers = Array.from({ length: 30 }, (_, i) => filler(i));
	const cursor = pad(JSON.stringify({ id: "cursor", type: "message" }));
	const tail = [pad(JSON.stringify({ id: "t1", type: "message" })), pad(JSON.stringify({ id: "t2", type: "message" }))];
	writeLines(file, [...fillers, cursor, ...tail]);
	for (const line of [...fillers, cursor, ...tail]) expect(line.length).toBe(39);

	// A 32-byte first window starts inside a filler line and misses the cursor before growing to it.
	const sync = readSessionTailLinesSync(file, "cursor", { initialBytes: 32 });
	expect(sync).toEqual({ found: true, lines: [cursor, ...tail] });
	const async = await readSessionTailLines(file, "cursor", { initialBytes: 32 });
	expect(async).toEqual({ found: true, lines: [cursor, ...tail] });
	// The default 64 KiB window covers this whole file, so it finds the cursor without growing.
	expect(readSessionTailLinesSync(file, "cursor")).toEqual({ found: true, lines: [cursor, ...tail] });
});

test("a chunk boundary inside the cursor line itself does not lose or fake the cursor", () => {
	// The first window starts mid-cursor-line, so its first line is a non-JSON suffix of that line; it is
	// dropped, the search grows, and the whole cursor line is found in the next window.
	const file = join(tmpDir, "prefix.jsonl");
	const filler = JSON.stringify({ id: "x".repeat(100), type: "message" });
	const cursor = JSON.stringify({ id: "cursor", type: "message", note: "padding to push the cut point" });
	const tailLine = JSON.stringify({ id: "t1", type: "message" });
	writeLines(file, [filler, cursor, tailLine]);
	const head = `${[filler, cursor].join("\n")}\n`;
	const cutAt = head.indexOf(cursor) + JSON.stringify({ id: "cursor" }).length;
	const initialBytes = head.length + tailLine.length + 1 - cutAt;
	expect(readSessionTailLinesSync(file, "cursor", { initialBytes })).toEqual({
		found: true,
		lines: [cursor, tailLine],
	});
});
