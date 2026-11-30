import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findToolCallResult, type JsonRecord } from "../src/omp/session-tail";
import { scanLinesBackward } from "../src/omp/tail-scan";

const dir = mkdtempSync(join(tmpdir(), "tail-scan-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const line = (message: JsonRecord): string => JSON.stringify({ type: "message", message });
const user = (text: string) => line({ role: "user", content: [{ type: "text", text }] });
const assistant = (text: string) => line({ role: "assistant", content: [{ type: "text", text }] });
const call = (id: string, name: string) => line({ role: "assistant", content: [{ type: "toolCall", id, name }] });
const result = (id: string, text: string, toolName?: string) =>
	line({
		role: "toolResult",
		toolCallId: id,
		...(toolName === undefined ? {} : { toolName }),
		content: [{ type: "text", text }],
	});

function sessionFile(name: string, content: string): string {
	const path = join(dir, name);
	writeFileSync(path, content);
	return path;
}

/** A filler line of exactly 100 bytes (plus the newline), so visit counts stay exact. */
const filler: string = (() => {
	const base = user("");
	return user("x".repeat(100 - base.length));
})();

describe("scanLinesBackward (round-26 perf F3)", () => {
	test("stops at the first match from the end: 2000 visits of a 200,000-line file", () => {
		const marker = assistant("마지막 답변");
		const path = sessionFile(
			"big.jsonl",
			`${Array(198_000).fill(filler).join("\n")}\n${marker}\n${Array(1_999).fill(filler).join("\n")}\n`,
		);
		let visits = 0;
		let found: string | undefined;
		scanLinesBackward(path, (visited) => {
			visits += 1;
			if (visited === marker) {
				found = visited;
				return false;
			}
			return true;
		});
		expect(found).toBe(marker);
		expect(visits).toBe(2_000);
	});

	test("a line longer than one chunk arrives whole, exactly once", () => {
		const huge = `x`.repeat(300 * 1024);
		const path = sessionFile("huge.jsonl", `first\n${huge}\nlast\n`);
		const seen: string[] = [];
		scanLinesBackward(path, (visited) => {
			seen.push(visited);
			return true;
		});
		expect(seen).toEqual(["last", huge, "first"]);
	});

	test("an empty file visits nothing; a file without a trailing newline still yields its last line", () => {
		const empty = sessionFile("empty.jsonl", "");
		let visits = 0;
		scanLinesBackward(empty, () => {
			visits += 1;
			return true;
		});
		expect(visits).toBe(0);
		const noTrailing = sessionFile("no-trailing.jsonl", `a\nb`);
		const seen: string[] = [];
		scanLinesBackward(noTrailing, (visited) => {
			seen.push(visited);
			return true;
		});
		expect(seen).toEqual(["b", "a"]);
	});
});

describe("findToolCallResult on the tail reader (round-26 perf F3)", () => {
	test("the last result and the last call win over earlier duplicates", () => {
		const path = sessionFile(
			"dup.jsonl",
			[call("c1", "old-tool"), result("c1", "old"), call("c1", "new-tool"), result("c1", "new")].join("\n"),
		);
		expect(findToolCallResult(path, "c1")).toEqual({ tool: "new-tool", isError: false, text: "new" });
		// A retried call: the newest result is found first, but the scan must keep going for the tool name
		// without letting the earlier result overwrite it.
		const retried = sessionFile(
			"dup-result.jsonl",
			[call("c1", "the-tool"), result("c1", "first"), result("c1", "second")].join("\n"),
		);
		expect(findToolCallResult(retried, "c1")).toEqual({ tool: "the-tool", isError: false, text: "second" });
		// Two calls after the result: the last call in file order names the tool.
		const twiceCalled = sessionFile(
			"dup-call.jsonl",
			[result("c1", "x"), call("c1", "first-name"), call("c1", "second-name")].join("\n"),
		);
		expect(findToolCallResult(twiceCalled, "c1")).toEqual({
			tool: "second-name",
			isError: false,
			text: "x",
		});
	});

	test("the call may sit far before the result: the scan continues past the result to find its name", () => {
		const path = sessionFile(
			"far.jsonl",
			[call("c1", "far-tool"), ...Array(1_000).fill(filler), result("c1", "found")].join("\n"),
		);
		expect(findToolCallResult(path, "c1")).toEqual({ tool: "far-tool", isError: false, text: "found" });
	});

	test("no result is undefined; a result without a call names its tool unknown", () => {
		const noResult = sessionFile("no-result.jsonl", [call("c1", "t")].join("\n"));
		expect(findToolCallResult(noResult, "c1")).toBeUndefined();
		const noCall = sessionFile("no-call.jsonl", [result("c1", "only")].join("\n"));
		expect(findToolCallResult(noCall, "c1")).toEqual({ tool: "unknown", isError: false, text: "only" });
	});

	test("a result near the end of a big file is found without the whole file", () => {
		const path = sessionFile(
			"big-result.jsonl",
			[...Array(50_000).fill(filler), call("c9", "big-tool"), result("c9", "big")].join("\n"),
		);
		expect(findToolCallResult(path, "c9")).toEqual({ tool: "big-tool", isError: false, text: "big" });
	});
});
