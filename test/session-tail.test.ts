import { afterAll, describe, expect, test } from "bun:test";
import {
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readWrites } from "../src/dashboard/edit-overlap";
import {
	iterJsonlRecords as iterJsonlRecordsFromJsonl,
	readJsonlRecordsCounted,
	readJsonlRecords as readJsonlRecordsFromJsonl,
	readTailJsonlRecords,
} from "../src/dashboard/jsonl";
import { iterJsonlRecords, readBrief, readJsonlRecords } from "../src/dashboard/trace-transcript";
import { herdrAgentStatus, realProcessRunner } from "../src/dispatch/omp";
import {
	readRemoteLastAssistant,
	SESSION_TAIL_STDOUT_CAP,
	SESSION_TAIL_TIMEOUT_MS,
} from "../src/dispatch/remote-session-tail";
import type { RunProcessOptions } from "../src/omp/process-runner-types";
import { healSessionModelFile, newestSessionFile } from "../src/omp/session-heal";
import { LINE_GATE_MIN_BYTES, rawNeedle, skipsLine } from "../src/omp/session-line-gate";
import {
	endsWithQuestion,
	findToolCallResult,
	type JsonRecord,
	lastAnswerOf,
	questionOf,
	readLastAssistant,
	SESSION_TAIL_MAX_BYTES,
} from "../src/omp/session-tail";
import { scanLinesBackward } from "../src/omp/tail-scan";
import { isRecord } from "../src/omp/type-guards";
import { readSessionTailLines, readSessionTailLinesSync } from "../src/turn/session-tail";
import { jsonlRecords, num, summarizeSessionFiles, USAGE_NEEDLE, usageOf } from "../src/turn/usage";

describe("session-tail", () => {
	const dir = mkdtempSync(join(tmpdir(), "session-tail-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	const line = (message: JsonRecord): string => JSON.stringify({ type: "message", message });
	const user = (text: string) => line({ role: "user", content: [{ type: "text", text }] });
	const assistant = (text: string, over: JsonRecord = {}, extra: JsonRecord[] = []) =>
		line({ role: "assistant", content: [{ type: "text", text }, ...extra], ...over });
	const toolResult = (id: string) => line({ role: "toolResult", toolCallId: id, content: [] });

	function sessionFile(name: string, lines: string[]): string {
		const path = join(dir, name);
		writeFileSync(path, `${lines.join("\n")}\n`);
		return path;
	}

	/** The remote reader run against this machine: the fake ssh runs the stdin program with the local `python3 -`. */
	async function viaPython(path: string) {
		const seen: Array<{ cmd: string[]; opts: RunProcessOptions }> = [];
		const found = await readRemoteLastAssistant("wsl", path, async (cmd, opts) => {
			seen.push({ cmd, opts });
			return realProcessRunner(["python3", "-"], { stdin: opts.stdin, stdoutCap: opts.stdoutCap, timeoutMs: 30_000 });
		});
		return { found, seen };
	}

	describe("AC-1: endsWithQuestion (lanes and tasks share it)", () => {
		test.each([
			["A로 할까요, B로 할까요?", true],
			["설명\n…?  \n\n", true],
			["질문？", true],
			["끝났습니다.", false],
			["`a?b`", false],
			["", false],
			["  \n\n", false],
		])("%p → %p", (text, expected) => {
			expect(endsWithQuestion(text)).toBe(expected);
		});
	});

	describe("AC-2: the last assistant answer of a session file, local and remote alike", () => {
		test("a 1.5MB assistant line: the local reader and the python3 program give the same answer", async () => {
			const thinking = "생각".repeat(375_000); // 1.5M characters, multi-byte across chunk edges
			const path = sessionFile("big.jsonl", [
				user("시작"),
				assistant("앞 답"),
				user("다음"),
				assistant("두 안이 있습니다.\nA로 할까요?", {}, [{ type: "thinking", thinking }]),
				JSON.stringify({ type: "custom", data: "tail" }),
			]);
			const local = readLastAssistant(path);
			const { found: remote } = await viaPython(path);
			expect(local).toBeDefined();
			expect(remote).toEqual(local);
			const answer = lastAnswerOf(local as NonNullable<typeof local>);
			expect(answer.text).toBe("두 안이 있습니다.\nA로 할까요?");
			expect(questionOf(answer)).toBe("두 안이 있습니다.\nA로 할까요?");
		});

		test("a file under 4MB keeps its first line: the only assistant there is found by both readers", async () => {
			const filler = Array.from({ length: 3_000 }, (_, i) => user(`줄 ${i} ${"x".repeat(200)}`));
			const path = sessionFile("first.jsonl", [assistant("처음 답이 질문입니까?"), ...filler]);
			const local = readLastAssistant(path);
			const { found: remote } = await viaPython(path);
			expect(local?.message.content).toEqual([{ type: "text", text: "처음 답이 질문입니까?" }]);
			expect(remote).toEqual(local);
		});

		test("no assistant within the byte cap is none for both readers", async () => {
			const filler = user("y".repeat(1_000_000));
			const path = sessionFile("none.jsonl", [
				assistant("너무 앞"),
				...Array(Math.ceil(SESSION_TAIL_MAX_BYTES / 1_000_000) + 1).fill(filler),
			]);
			expect(readLastAssistant(path)).toBeUndefined();
			expect((await viaPython(path)).found).toBeUndefined();
		});

		test("a tool call without its result, an error end or a later user message is no question", () => {
			const ask = "A로 할까요?";
			const call = { type: "toolCall", id: "c1", name: "bash", arguments: {} };
			const cases: Array<[string, string[], boolean]> = [
				["plain", [assistant(ask)], true],
				["pending tool call", [assistant(ask, {}, [call])], false],
				["answered tool call", [assistant(ask, {}, [call]), toolResult("c1")], true],
				["stopReason error", [assistant(ask, { stopReason: "error" })], false],
				["errorMessage", [assistant(ask, { errorMessage: "529 overloaded" })], false],
				["user after", [assistant(ask), user("B로 하세요")], false],
			];
			for (const [name, lines, expected] of cases) {
				const found = readLastAssistant(sessionFile(`${name.replaceAll(" ", "-")}.jsonl`, lines));
				const answer = lastAnswerOf(found as NonNullable<typeof found>);
				expect({ name, question: questionOf(answer) !== undefined }).toEqual({ name, question: expected });
			}
		});

		test("the remote read passes the path on stdin only, with a 5MB stdout cap and a 20s timeout", async () => {
			const path = sessionFile("it's a $(path).jsonl", [assistant("끝났나요?")]);
			const { found, seen } = await viaPython(path);
			expect(found?.message.content).toEqual([{ type: "text", text: "끝났나요?" }]);
			expect(seen).toHaveLength(1);
			const [{ cmd, opts }] = seen as [(typeof seen)[0]];
			expect(cmd).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", "wsl", "'python3'", "'-'"]);
			expect(cmd.join(" ")).not.toContain("jsonl");
			expect(opts.stdin).toContain("def main():");
			expect(opts.stdin).not.toContain(path);
			expect(opts.stdoutCap).toBe(SESSION_TAIL_STDOUT_CAP);
			expect(opts.stdoutCap).toBe(5_000_000);
			expect(opts.timeoutMs).toBe(SESSION_TAIL_TIMEOUT_MS);
			expect(opts.timeoutMs).toBe(20_000);
		});

		test("a failed remote read throws: ssh exit, timeout, or the program's own error", async () => {
			await expect(
				readRemoteLastAssistant("wsl", "/x.jsonl", async () => ({
					code: 255,
					stdout: "",
					stderr: "no route",
					timedOut: false,
				})),
			).rejects.toThrow("no route");
			await expect(
				readRemoteLastAssistant("wsl", "/x.jsonl", async () => ({ code: null, stdout: "", timedOut: true })),
			).rejects.toThrow("timed out");
			await expect(viaPython(join(dir, "missing.jsonl"))).rejects.toThrow("No such file");
		});

		test("a reader error never carries a path: the remote home stays on the host (r74 F4)", async () => {
			const missing = join(dir, "missing.jsonl");
			let thrown: unknown;
			try {
				await viaPython(missing);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(Error);
			const message = (thrown as Error).message;
			expect(message).toContain("No such file");
			expect(message).not.toContain(missing);
			expect(message).not.toContain(dir);
		});
	});

	describe("herdrAgentStatus: the agent's session path", () => {
		const list = (session: unknown) =>
			herdrAgentStatus("t-1", {
				run: async () => ({
					code: 0,
					stdout: JSON.stringify({
						result: { agents: [{ name: "t-1", agent_status: "idle", agent_session: session }] },
					}),
					timedOut: false,
				}),
			});

		test("an absolute .jsonl path comes back; anything else is left out", async () => {
			expect(await list({ kind: "path", value: "/s/a.jsonl" })).toEqual({
				ok: true,
				status: "idle",
				sessionPath: "/s/a.jsonl",
			});
			for (const bad of [
				undefined,
				null,
				{ kind: "path", value: "rel.jsonl" },
				{ kind: "path", value: "/s/a.txt" },
				{ kind: "id", value: "/s/a.jsonl" },
			]) {
				expect(await list(bad)).toEqual({ ok: true, status: "idle" });
			}
		});
	});
});

describe("jsonl-tail", () => {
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
});

describe("tail-scan", () => {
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
});

describe("trace-jsonl-stream", () => {
	function sessionFile(lines: string[]): string {
		const file = join(mkdtempSync(join(tmpdir(), "jabbu-jsonl-")), "s.jsonl");
		writeFileSync(file, lines.join("\n"));
		return file;
	}

	const tempDirs: string[] = [];

	afterAll(() => {
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	const user = (text: string) => JSON.stringify({ type: "message", message: { role: "user", content: text } });

	test("records across chunk boundaries and multibyte text stay whole, torn last line is skipped", () => {
		const big = "가".repeat(700_000); // > 1 MiB of UTF-8, so a chunk edge falls inside a line and inside a character
		const file = sessionFile(
			[user("첫 요청"), JSON.stringify({ type: "x", big }), user("둘째"), '{"type":"torn'].map((l) => l),
		);
		tempDirs.push(dirname(file));
		const records = readJsonlRecords(file);
		expect(records.length).toBe(3);
		expect((records[1] as { big: string }).big.length).toBe(700_000);
	});

	test("iterJsonlRecords can stop early and readBrief returns the first non-empty user message", () => {
		const file = sessionFile(["", user("   "), user("처음 할 일"), user("다음")]);
		tempDirs.push(dirname(file));
		expect(readBrief(file)?.text).toBe("처음 할 일");
		const it = iterJsonlRecords(file);
		expect(it.next().done).toBe(false);
		it.return(undefined);
	});

	test("one very long line stays near whole-file read time, not quadratic in its length", () => {
		const file = sessionFile([user("x".repeat(48_000_000))]); // a single ~48MB line: big tool output, base64
		tempDirs.push(dirname(file));
		const wholeFile = () => JSON.parse(readFileSync(file, "utf8"));
		const time = (read: () => unknown) => {
			read(); // warm the cache and the JIT
			const samples = [0, 1, 2].map(() => {
				const start = performance.now();
				read();
				return performance.now() - start;
			});
			samples.sort((a, b) => a - b);
			return samples[1] ?? 0;
		};
		const base = time(wholeFile);
		const streamed = time(() => readJsonlRecords(file));
		expect(streamed).toBeLessThan(Math.max(base * 3, 50));
	});

	test("a tail window starting exactly on a line boundary keeps that line (r34 F3)", () => {
		const first = user("first");
		const second = user("second");
		const file = sessionFile([first, second]);
		tempDirs.push(dirname(file));
		// maxBytes ends exactly at the second line's first byte: start lands on a line boundary, not mid-line.
		const tail = readTailJsonlRecords(file, second.length);
		expect(tail).toEqual({ records: [JSON.parse(second)], wholeFile: false, droppedLines: 0 });
	});

	test("a tail window starting mid-line still drops the torn first line", () => {
		const first = user("first");
		const second = user("second");
		const file = sessionFile([first, second]);
		tempDirs.push(dirname(file));
		// start lands inside the first line, so its torn head is dropped and the whole second line survives.
		const tail = readTailJsonlRecords(file, second.length + 3);
		expect(tail).toEqual({ records: [JSON.parse(second)], wholeFile: false, droppedLines: 0 });
	});

	test("a corrupt mid-file line is counted as dropped, the torn last line is not (r43 F5)", () => {
		const file = sessionFile([user("첫째"), '{"type":"corrupt', user("둘째"), '{"type":"torn']);
		tempDirs.push(dirname(file));
		const counted = readJsonlRecordsCounted(file);
		expect(counted.records.length).toBe(2);
		expect(counted.droppedLines).toBe(1);
		const tail = readTailJsonlRecords(file, 1 << 20);
		expect(tail.records.length).toBe(2);
		expect(tail.droppedLines).toBe(1);
		expect(tail.wholeFile).toBe(true);
	});

	test("a FIFO *.jsonl is never opened: both readers return empty at once (r43 F4)", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-jsonl-fifo-"));
		tempDirs.push(dir);
		const fifo = join(dir, "sub.jsonl");
		const made = Bun.spawnSync(["mkfifo", fifo]);
		expect(made.exitCode).toBe(0);
		expect(readJsonlRecordsCounted(fifo)).toEqual({ records: [], droppedLines: 0 });
		expect(readTailJsonlRecords(fifo, 1 << 20)).toEqual({ records: [], wholeFile: true, droppedLines: 0 });
	});

	test("CRLF empty lines do not count as dropped", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-jsonl-crlf-"));
		tempDirs.push(dir);
		const file = join(dir, "crlf.jsonl");
		writeFileSync(file, `${user("첫째")}\r\n\r\n${user("둘째")}\r\n`);
		const counted = readJsonlRecordsCounted(file);
		expect(counted.records.length).toBe(2);
		expect(counted.droppedLines).toBe(0);
		const tail = readTailJsonlRecords(file, 1 << 20);
		expect(tail.records.length).toBe(2);
		expect(tail.droppedLines).toBe(0);
	});
});

// The raw-text gate's contract: a reader that wants only some records skips the long lines it cannot want, and gets
// the same records and the same corrupt-line counts as the full-parse reader it replaced. The corpus below is the
// input set AC-1 names: whitespace variants, escapes, a torn line, corrupt lines, duplicate keys, and payloads far
// past the gate.
describe("session-line-gate", () => {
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
			const ungated = readJsonlRecordsFromJsonl(file);
			const gated = [...iterJsonlRecordsFromJsonl(file, { needles: WRITE })];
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
			expect([...iterJsonlRecordsFromJsonl(file, { needles: WRITE })].length).toBeLessThan(
				[...iterJsonlRecordsFromJsonl(file)].length,
			);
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
});

describe("session-heal", () => {
	const root = mkdtempSync(join(tmpdir(), "jabbu-session-heal-"));
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	const line = (id: string): string => `{"type":"session","id":"${id}"}\n`;

	function dirOf(name: string): string {
		const dir = join(root, name);
		mkdirSync(dir, { recursive: true });
		return dir;
	}

	function fileAt(dir: string, name: string, mtimeMs: number, content = line(name)): string {
		const file = join(dir, name);
		writeFileSync(file, content);
		utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
		return file;
	}

	describe("newestSessionFile symlink containment (r29 F4)", () => {
		test("a symlink to a session outside the dir is skipped, like listSavedSessions skips it", () => {
			const dir = dirOf("escape");
			const other = dirOf("other-origin");
			const real = fileAt(dir, "a.jsonl", 1_000_000);
			const outside = fileAt(other, "victim.jsonl", 3_000_000);
			symlinkSync(outside, join(dir, "b.jsonl"));
			utimesSync(join(dir, "b.jsonl"), new Date(2_000_000), new Date(2_000_000));
			expect(newestSessionFile(dir)).toBe(real);
		});

		test("a symlink to a session inside the dir is still a session of this dir", () => {
			const dir = dirOf("inside");
			const target = fileAt(dir, "a.jsonl", 1_000_000);
			symlinkSync(target, join(dir, "b.jsonl"));
			utimesSync(join(dir, "b.jsonl"), new Date(2_000_000), new Date(2_000_000));
			expect(newestSessionFile(dir)).toBe(join(dir, "b.jsonl"));
		});

		test("a hard link (nlink > 1) is skipped: it may be another origin's session", () => {
			const dir = dirOf("hardlink");
			const target = fileAt(dir, "t.jsonl", 1_000_000);
			const linked = join(dir, "b.jsonl");
			linkSync(target, linked);
			utimesSync(linked, new Date(2_000_000), new Date(2_000_000));
			const real = fileAt(dir, "a.jsonl", 1_500_000);
			expect(newestSessionFile(dir)).toBe(real);
		});
	});

	describe("newestSessionFile follows omp's continuation chain", () => {
		const header = (id: string, continuationOf?: string, type = "session"): string =>
			JSON.stringify({ type, id, ...(continuationOf === undefined ? {} : { continuationOf }) });
		const sessionAt = (dir: string, name: string, head: string, mtimeSeconds: number): string =>
			fileAt(dir, name, mtimeSeconds * 1000, `${head}\n{"type":"message"}\n`);

		test("an older file whose header continues the newest one is the resumed session, also behind a title line and without a trailing newline", () => {
			const dir = dirOf("chain-basic");
			sessionAt(dir, "a.jsonl", header("sess-a"), 2000);
			const b = sessionAt(dir, "b.jsonl", header("sess-b", "sess-a"), 1000);
			expect(newestSessionFile(dir)).toBe(b);

			const titled = dirOf("chain-title");
			sessionAt(titled, "a.jsonl", header("sess-a"), 2000);
			const tb = fileAt(titled, "b.jsonl", 1_000_000, `{"type":"title","title":"t"}\n${header("sess-b", "sess-a")}\n`);
			expect(newestSessionFile(titled)).toBe(tb);

			const bare = dirOf("chain-no-newline");
			sessionAt(bare, "a.jsonl", header("sess-a"), 2000);
			const bb = fileAt(bare, "b.jsonl", 1_000_000, header("sess-b", "sess-a"));
			expect(newestSessionFile(bare)).toBe(bb);
		});

		test("a multi-hop chain ends at its last link", () => {
			const dir = dirOf("chain-multi");
			sessionAt(dir, "a.jsonl", header("sess-a"), 3000);
			sessionAt(dir, "b.jsonl", header("sess-b", "sess-a"), 2000);
			const c = sessionAt(dir, "c.jsonl", header("sess-c", "sess-b"), 1000);
			expect(newestSessionFile(dir)).toBe(c);
		});

		test("without a usable continuation link the newest file wins; a cycle terminates", () => {
			const gone = dirOf("chain-gone");
			const a = sessionAt(gone, "a.jsonl", header("sess-a"), 2000);
			sessionAt(gone, "b.jsonl", header("sess-b", "sess-gone"), 1000);
			expect(newestSessionFile(gone)).toBe(a);

			const cycle = dirOf("chain-cycle");
			sessionAt(cycle, "a.jsonl", header("sess-a", "sess-b"), 2000);
			sessionAt(cycle, "b.jsonl", header("sess-b", "sess-a"), 1000);
			expect(newestSessionFile(cycle)).toBeDefined();
		});

		test("an invalid header, an empty file and a non-session record never count as a link", () => {
			const dir = dirOf("chain-invalid");
			const a = sessionAt(dir, "a.jsonl", header("sess-a"), 2000);
			sessionAt(dir, "b.jsonl", "not json", 1000);
			fileAt(dir, "c.jsonl", 500_000, "");
			sessionAt(dir, "d.jsonl", header("sess-d", "sess-a", "message"), 800);
			expect(newestSessionFile(dir)).toBe(a);
		});
	});

	describe("healSessionModelFile backup staging (r45 F5)", () => {
		test("a symlink at the backup name is replaced, not written through", () => {
			const dir = dirOf("backup-symlink");
			const file = join(dir, "s.jsonl");
			const original = `{"type":"model_change","model":"dead/m"}\n{"type":"session","id":"x"}\n`;
			writeFileSync(file, original);
			const backupDir = join(dir, "backup");
			mkdirSync(backupDir, { recursive: true });
			const now = new Date("2026-12-03T10:00:00.000Z");
			const stamp = now.toISOString().replaceAll(":", "").replaceAll(".", "");
			const sentinel = join(dir, "sentinel.jsonl");
			writeFileSync(sentinel, "do not touch\n");
			symlinkSync(sentinel, join(backupDir, `${stamp}.jsonl`));
			expect(healSessionModelFile(file, "live/m", backupDir, now)).toEqual({ file, from: "dead/m", to: "live/m" });
			expect(readFileSync(sentinel, "utf8")).toBe("do not touch\n");
			const backup = join(backupDir, `${stamp}.jsonl`);
			expect(lstatSync(backup).isSymbolicLink()).toBe(false);
			expect(readFileSync(backup, "utf8")).toBe(original);
			expect(readFileSync(file, "utf8")).toContain(`"model":"live/m"`);
		});
	});

	describe("healSessionModelFile line endings", () => {
		test("a line re-serialized as a whole keeps its CRLF ending", () => {
			const dir = dirOf("crlf");
			const file = join(dir, "s.jsonl");
			const untouched = `{"type":"model_change","model":"dead/m","note":"dead/m"}`;
			// The needle `"model":"dead/m"` occurs twice in the target line, so the heal re-serializes the whole record.
			const target = `{"type":"model_change","model":"dead/m","meta":{"model":"dead/m"}}`;
			writeFileSync(file, `${untouched}\r\n${target}\r\n`);
			expect(healSessionModelFile(file, "live/m", join(dir, "backup"))).toEqual({ file, from: "dead/m", to: "live/m" });
			const healed = readFileSync(file, "utf8").split("\n");
			// Two lines and the empty text after the final `\n`.
			expect(healed).toHaveLength(3);
			expect(healed[0]).toBe(`${untouched}\r`);
			expect(JSON.parse(healed[1] ?? "")).toEqual({ type: "model_change", model: "live/m", meta: { model: "dead/m" } });
			expect(healed[1]?.endsWith("\r")).toBe(true);
		});
	});
});
