// The raw-text gate's contract: a reader that wants only some records skips the long lines it cannot want, and gets
// the same records and the same corrupt-line counts as the full-parse reader it replaced. The corpus below is the
// input set AC-1 names: whitespace variants, escapes, a torn line, corrupt lines, duplicate keys, and payloads far
// past the gate.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWrites } from "../src/dashboard/edit-overlap";
import { iterJsonlRecords, readJsonlRecords } from "../src/dashboard/jsonl";
import { healSessionModelFile } from "../src/omp/session-heal";
import { LINE_GATE_MIN_BYTES, rawNeedle, skipsLine } from "../src/omp/session-line-gate";
import { isRecord } from "../src/omp/type-guards";
import { readSessionTailLines, readSessionTailLinesSync } from "../src/turn/session-tail";
import { jsonlRecords, num, summarizeSessionFiles, USAGE_NEEDLE, usageOf } from "../src/turn/usage";

const root = mkdtempSync(join(tmpdir(), "jabbu-line-gate-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PAD = "가".repeat(20_000); // 60 KB of multibyte text: far past the gate
const AT = "2026-11-25T02:00:00.000Z";
const MODEL_CHANGE = ['"model_change"'];
const WRITE = ['"toolCall"'];

/** One session's lines: short and long records, the shapes AC-1 names, and lines that are not records at all. */
const CORPUS: readonly string[] = [
	JSON.stringify({ type: "session", id: "s1", timestamp: AT }),
	JSON.stringify({ type: "message", id: "u1", timestamp: AT, message: { role: "user", content: "질문" } }),
	JSON.stringify({ type: "toolResult", id: "t1", timestamp: AT, output: PAD }),
	// escapes inside a long payload: quotes, a backslash, and control characters
	JSON.stringify({ type: "toolResult", id: "t2", timestamp: AT, output: `"인용" \\ 역슬래시\n\t\u001b[0m ${PAD}` }),
	// a whitespace variant of the record the heal scan wants
	`{ "type" : "model_change" , "id" : "m1" , "model" : "provider/dead" , "role" : "default" , "pad" : ${JSON.stringify(PAD)} }`,
	JSON.stringify({
		type: "message",
		id: "a1",
		timestamp: AT,
		message: {
			role: "assistant",
			usage: { input: 100, output: 5, cacheRead: 7, cacheWrite: 3, cost: { total: 0.25, cacheWrite: 1 } },
		},
	}),
	// a long assistant message: it carries usage, so the gate has to keep it
	JSON.stringify({
		type: "message",
		id: "a2",
		timestamp: AT,
		message: {
			role: "assistant",
			content: [{ type: "text", text: PAD }],
			usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
		},
	}),
	// duplicate keys stay last-wins, as JSON.parse has it
	`{"type":"toolResult","id":"d1","output":"a","output":"b","pad":${JSON.stringify(PAD)}}`,
	JSON.stringify({
		type: "message",
		id: "w1",
		timestamp: AT,
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "c1", name: "edit", arguments: { path: "/repo/a.ts" } }],
		},
	}),
	// not records, and the corrupt and torn lines
	`["a","b"]`,
	`{"type":"corrupt`,
	`{"type":"toolResult","id":"trunc","output":${JSON.stringify(PAD)}`,
	"",
];

const TEXT = CORPUS.join("\n");

function fileOf(name: string, text: string): string {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "s.jsonl");
	writeFileSync(file, text);
	return file;
}

/** The pre-gate reader: every non-empty line parsed, the corrupt ones counted. */
function referenceRecords(text: string): { records: Record<string, unknown>[]; bad: number } {
	const records: Record<string, unknown>[] = [];
	let bad = 0;
	for (const line of text.split("\n")) {
		if (line.trim() === "") continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			bad += 1;
			continue;
		}
		if (isRecord(record)) records.push(record);
	}
	return { records, bad };
}

function referenceCursor(text: string, cursorId: string): string[] {
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	const at = lines.findIndex((line) => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return false;
		}
		return isRecord(parsed) && parsed.id === cursorId;
	});
	return at === -1 ? [] : lines.slice(at);
}

describe("skipsLine", () => {
	const long = `{"type":"toolResult","output":"${PAD}"}`;
	test("skips only a long, closed line that holds none of the needles", () => {
		expect(skipsLine(long, MODEL_CHANGE)).toBe(true);
		expect(skipsLine(`{"type":"model_change","model":"a","pad":"${PAD}"}`, MODEL_CHANGE)).toBe(false);
		expect(skipsLine(long, [])).toBe(false);
	});
	test("parses a short line, an unclosed line and a whitespace variant", () => {
		expect(skipsLine(`{"type":"toolResult"}`, MODEL_CHANGE)).toBe(false);
		expect(skipsLine(`{"type":"toolResult","output":"${PAD}"`, MODEL_CHANGE)).toBe(false);
		expect(skipsLine(`{ "type" : "model_change" , "pad" : "${PAD}" }`, MODEL_CHANGE)).toBe(false);
		expect(skipsLine(long, ['"toolResult"'])).toBe(false);
	});
	test("a CRLF line still counts as closed, and the gate is shorter than these lines", () => {
		expect(skipsLine(`${long}\r`, MODEL_CHANGE)).toBe(true);
		expect(LINE_GATE_MIN_BYTES).toBeLessThan(long.length);
	});
});

describe("rawNeedle", () => {
	test("a plain id is its own needle, an id JSON must escape has none", () => {
		expect(rawNeedle("e-12ab")).toEqual(["e-12ab"]);
		expect(rawNeedle('a"b')).toEqual([]);
		expect(rawNeedle("줄\n바꿈")).toEqual([]);
	});
});

describe("equivalence with the full parse", () => {
	test("the gated reader yields the full parse's records in order, minus the long lines it cannot want", () => {
		const file = fileOf("records", TEXT);
		const ungated = readJsonlRecords(file);
		const gated = [...iterJsonlRecords(file, { needles: WRITE })];
		const text = (record: Record<string, unknown>): string => JSON.stringify(record);
		const kept = new Set(gated.map(text));
		// A subsequence of the full parse, same order and same records, and every dropped record is one no write can
		// be counted from.
		expect(gated.map(text)).toEqual(ungated.map(text).filter((record) => kept.has(record)));
		expect(gated.length).toBeLessThan(ungated.length);
		for (const record of ungated.filter((entry) => !kept.has(text(entry))))
			expect(text(record)).not.toContain('"toolCall"');
		expect(gated.some((record) => record.id === "w1")).toBe(true);
	});

	test("jsonlRecords without needles parses every line, so a record's index is still its line", () => {
		const parsed = TEXT.split("\n").filter((line) => {
			if (line.trim() === "") return false;
			try {
				JSON.parse(line);
				return true;
			} catch {
				return false;
			}
		});
		const every = [...jsonlRecords(TEXT)];
		expect(every.length).toBe(parsed.length);
		expect(every.map((record) => JSON.stringify(record))).toEqual(
			parsed.map((line) => JSON.stringify(JSON.parse(line))),
		);
		expect([...jsonlRecords(TEXT, { needles: USAGE_NEEDLE })].length).toBeLessThan(every.length);
	});

	test("a counted read passes no needles and keeps every corrupt line", () => {
		const file = fileOf("counted", TEXT);
		expect(referenceRecords(TEXT).bad).toBe(2); // the truncated and the torn line; the array and duplicate-key lines parse
		expect([...iterJsonlRecords(file, { needles: WRITE })].length).toBeLessThan([...iterJsonlRecords(file)].length);
	});
});

describe("readers that skip unusable lines", () => {
	test("summarizeSessionFiles adds the same usage as the full parse", async () => {
		const file = fileOf("usage", TEXT);
		const totals = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0, badLines: 0 };
		for (const record of referenceRecords(TEXT).records) {
			const usage = usageOf(record);
			if (usage === undefined) continue;
			totals.calls += 1;
			totals.input += num(usage.input);
			totals.output += num(usage.output);
			totals.cacheRead += num(usage.cacheRead);
			totals.cacheWrite += num(usage.cacheWrite);
			totals.costTotal += num(usage.cost?.total);
		}
		totals.badLines = referenceRecords(TEXT).bad;
		expect(await summarizeSessionFiles([file])).toEqual({ ...totals, files: 1 });
		expect(totals.calls).toBe(2);
	});

	test("the cursor search finds the same line as the full parse, both readers", async () => {
		const file = fileOf("cursor", TEXT);
		for (const id of ["s1", "u1", "a2", "nope", 'a"b']) {
			const expected = referenceCursor(TEXT, id);
			expect(readSessionTailLinesSync(file, id)).toEqual({ found: expected.length > 0, lines: expected });
			expect(await readSessionTailLines(file, id)).toEqual({ found: expected.length > 0, lines: expected });
		}
	});

	test("readWrites keeps the one write call of a long corpus", () => {
		const file = fileOf("writes", TEXT);
		expect(readWrites(file, 0)).toEqual([{ path: "/repo/a.ts", at: Date.parse(AT) }]);
	});
});

describe("healSessionModelFile picks the record the full parse names", () => {
	function healOf(name: string, text: string): { dir: string; file: string; from: string | undefined } {
		const dir = join(root, name);
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "s.jsonl");
		writeFileSync(file, text);
		const result = healSessionModelFile(file, "provider/live", join(dir, "backup"), new Date("2026-11-25T00:00:00Z"));
		return { dir, file, from: result?.from };
	}
	function changesOf(text: string): Array<{ index: number; model: string; role: string }> {
		const changes: Array<{ index: number; model: string; role: string }> = [];
		for (const [index, line] of text.split("\n").entries()) {
			let record: unknown;
			try {
				record = JSON.parse(line);
			} catch {
				continue;
			}
			if (!isRecord(record) || record.type !== "model_change" || typeof record.model !== "string") continue;
			changes.push({ index, model: record.model, role: typeof record.role === "string" ? record.role : "default" });
		}
		return changes;
	}

	test("the corpus line is found and swapped, every other line left as it was", () => {
		const { dir, from } = healOf("heal-corpus", TEXT);
		const target = changesOf(TEXT).at(-1);
		expect(from).toBe(target?.model);
		expect(from).toBe("provider/dead");
		expect(existsSync(join(dir, "backup"))).toBe(true);
		const before = TEXT.split("\n");
		const healed = readFileSync(join(dir, "s.jsonl"), "utf8").split("\n");
		for (const [index, line] of healed.entries()) {
			if (index === target?.index) expect(JSON.parse(line)).toMatchObject({ model: "provider/live" });
			else expect(line).toBe(before[index] as string);
		}
	});

	test("the last default-role record wins when the newest is a fallback hop", () => {
		const text = [
			JSON.stringify({ type: "model_change", model: "p/keep", role: "default" }),
			JSON.stringify({ type: "model_change", model: "p/hop", role: "fallback" }),
			JSON.stringify({ type: "toolResult", output: PAD }),
		].join("\n");
		expect(healOf("heal-fallback", text).from).toBe("p/keep");
	});
});
