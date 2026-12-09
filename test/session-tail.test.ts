import { afterAll, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	herdrAgentStatus,
	type RunProcessOptions,
	readRemoteLastAssistant,
	realProcessRunner,
	SESSION_TAIL_STDOUT_CAP,
	SESSION_TAIL_TIMEOUT_MS,
} from "../src/dispatch/omp";
import {
	readRemoteNewestSessionFile,
	readRemoteSessionTotals,
	readRemoteToolCallResult,
} from "../src/dispatch/omp-remote-read";
import {
	endsWithQuestion,
	type JsonRecord,
	lastAnswerOf,
	questionOf,
	readLastAssistant,
	SESSION_TAIL_MAX_BYTES,
} from "../src/omp/session-tail";
import {
	newestSessionProgram,
	parseNewestSessionOutput,
	parseSummarizeSessionsOutput,
	parseToolCallOutput,
	type SummarizeSessionsOptions,
	summarizeSessionsProgram,
	toolCallProgram,
} from "../src/omp/session-tail-remote";
import { conversationSessionFiles, summarizeSessionFiles } from "../src/turn/usage";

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
});

describe("herdrAgentStatus: the agent's session path", () => {
	const list = (session: unknown) =>
		herdrAgentStatus("t-1", {
			run: async () => ({
				code: 0,
				stdout: JSON.stringify({ result: { agents: [{ name: "t-1", agent_status: "idle", agent_session: session }] } }),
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

describe("AC-3: the remote tool-call lookup (r63 remote-primitives F1)", () => {
	const resultLine = (id: string, text: string, toolName?: string, isError = false) =>
		line({
			role: "toolResult",
			toolCallId: id,
			...(toolName === undefined ? {} : { toolName }),
			isError,
			content: [{ type: "text", text }],
		});
	const callLine = (id: string, name: string) =>
		line({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: {} }] });

	/** The remote tool-call reader run against this machine: the fake ssh runs the stdin program with local `python3 -`. */
	async function viaToolCall(path: string, id: string) {
		const seen: Array<{ cmd: string[]; opts: RunProcessOptions }> = [];
		const found = await readRemoteToolCallResult("wsl", path, id, async (cmd, opts) => {
			seen.push({ cmd, opts });
			return realProcessRunner(["python3", "-"], {
				stdin: opts.stdin,
				stdoutCap: opts.stdoutCap,
				timeoutMs: 30_000,
			});
		});
		return { found, seen };
	}

	test("the latest result wins, and the tool name prefers the result over the assistant's call", async () => {
		const path = sessionFile("toolcall.jsonl", [
			callLine("c1", "bash"),
			resultLine("c1", "old"),
			callLine("c1", "grep"),
			resultLine("c1", "new", "read"),
		]);
		expect(await viaToolCall(path, "c1").then(({ found }) => found)).toEqual({
			tool: "read",
			text: "new",
			isError: false,
		});
	});

	test("without a result toolName the assistant's call names the tool; without a result there is none", async () => {
		const path = sessionFile("toolcall-fallback.jsonl", [
			callLine("c2", "grep"),
			resultLine("c2", "3 hits"),
			callLine("c3", "bash"),
		]);
		expect((await viaToolCall(path, "c2")).found).toEqual({ tool: "grep", text: "3 hits", isError: false });
		expect((await viaToolCall(path, "c3")).found).toBeUndefined();
		expect((await viaToolCall(path, "nope")).found).toBeUndefined();
	});

	test("an old call past the 4MB tail cap is still found: the lookup scans to the file's start", async () => {
		const filler = user("x".repeat(1_000_000));
		const path = sessionFile("toolcall-old.jsonl", [
			callLine("old", "bash"),
			resultLine("old", "done long ago", "bash"),
			...Array(Math.ceil(SESSION_TAIL_MAX_BYTES / 1_000_000) + 1).fill(filler),
		]);
		expect((await viaToolCall(path, "old")).found).toEqual({
			tool: "bash",
			text: "done long ago",
			isError: false,
		});
	});

	test("the remote read passes the path and id on stdin only, with a 5MB stdout cap and a 20s timeout", async () => {
		const path = sessionFile("it's a $(path).jsonl", [callLine("c4", "bash"), resultLine("c4", "ok", "bash")]);
		const { found, seen } = await viaToolCall(path, "c4");
		expect(found).toEqual({ tool: "bash", text: "ok", isError: false });
		expect(seen).toHaveLength(1);
		const [{ cmd, opts }] = seen as [(typeof seen)[0]];
		expect(cmd).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", "wsl", "'python3'", "'-'"]);
		expect(cmd.join(" ")).not.toContain("jsonl");
		expect(opts.stdin).toContain("def main():");
		expect(opts.stdin).not.toContain(path);
		expect(opts.stdin).not.toContain("c4");
		expect(opts.stdoutCap).toBe(SESSION_TAIL_STDOUT_CAP);
		expect(opts.timeoutMs).toBe(SESSION_TAIL_TIMEOUT_MS);
	});

	test("a failed remote read throws: ssh exit, timeout, or the program's own error", async () => {
		await expect(
			readRemoteToolCallResult("wsl", "/x.jsonl", "c1", async () => ({
				code: 255,
				stdout: "",
				stderr: "no route",
				timedOut: false,
			})),
		).rejects.toThrow("no route");
		await expect(
			readRemoteToolCallResult("wsl", "/x.jsonl", "c1", async () => ({
				code: null,
				stdout: "",
				timedOut: true,
			})),
		).rejects.toThrow("timed out");
		await expect(viaToolCall(join(dir, "missing.jsonl"), "c1")).rejects.toThrow("No such file");
	});

	test("parseToolCallOutput: a program error throws, a null result is no call", () => {
		expect(() => parseToolCallOutput(JSON.stringify({ error: "boom" }))).toThrow("boom");
		expect(() => parseToolCallOutput("not json")).toThrow();
		expect(parseToolCallOutput(JSON.stringify({ result: null }))).toBeUndefined();
		expect(toolCallProgram("/s/a.jsonl", "c1")).toContain("def main():");
		expect(toolCallProgram("/s/a.jsonl", "c1")).not.toContain("/s/a.jsonl");
	});
});

describe("AC-4: the newest remote session file (r63 remote-primitives F1)", () => {
	/** The remote newest-session reader run against this machine: the fake ssh runs the stdin program with local `python3 -`. */
	async function viaNewest(dirPath: string) {
		return readRemoteNewestSessionFile("wsl", dirPath, async (_cmd, opts) =>
			realProcessRunner(["python3", "-"], { stdin: opts.stdin, stdoutCap: opts.stdoutCap, timeoutMs: 30_000 }),
		);
	}

	test("the newest .jsonl by mtime comes back; other files are ignored", async () => {
		const sessions = join(dir, "sessions");
		mkdirSync(sessions, { recursive: true });
		const oldPath = join(sessions, "a.jsonl");
		const newPath = join(sessions, "b.jsonl");
		writeFileSync(oldPath, "{}\n");
		writeFileSync(newPath, "{}\n");
		writeFileSync(join(sessions, "notes.txt"), "not a session\n");
		const now = new Date();
		utimesSync(oldPath, now, new Date(now.getTime() - 60_000));
		expect(await viaNewest(sessions)).toBe(newPath);
	});

	test("a symlinked .jsonl is never the newest session, even when it is newer (r70 F5)", async () => {
		const sessions = join(dir, "sessions-link");
		mkdirSync(sessions, { recursive: true });
		const real = join(sessions, "real.jsonl");
		writeFileSync(real, "{}\n");
		const outside = join(dir, "outside.jsonl");
		writeFileSync(outside, "{}\n");
		symlinkSync(outside, join(sessions, "evil.jsonl"));
		const now = new Date();
		utimesSync(real, now, new Date(now.getTime() - 60_000));
		utimesSync(outside, now, now);
		expect(await viaNewest(sessions)).toBe(real);
		// Only the symlink left: no session file at all, not the target's.
		rmSync(real);
		expect(await viaNewest(sessions)).toBeUndefined();
	});

	test("a hard-linked .jsonl is never the newest session (r70 F5)", async () => {
		const sessions = join(dir, "sessions-hard");
		mkdirSync(sessions, { recursive: true });
		const real = join(sessions, "real.jsonl");
		writeFileSync(real, "{}\n");
		const outside = join(dir, "outside-hard.jsonl");
		writeFileSync(outside, "{}\n");
		linkSync(outside, join(sessions, "hard.jsonl"));
		const now = new Date();
		utimesSync(real, now, new Date(now.getTime() - 60_000));
		utimesSync(outside, now, now);
		expect(await viaNewest(sessions)).toBe(real);
	});

	test("an empty dir and a missing dir are no session file, not an error", async () => {
		const empty = join(dir, "empty-sessions");
		mkdirSync(empty, { recursive: true });
		expect(await viaNewest(empty)).toBeUndefined();
		expect(await viaNewest(join(dir, "no-such-dir"))).toBeUndefined();
	});

	test("parseNewestSessionOutput: a program error throws, a null path is no file", () => {
		expect(() => parseNewestSessionOutput(JSON.stringify({ error: "boom" }))).toThrow("boom");
		expect(() => parseNewestSessionOutput("not json")).toThrow();
		expect(parseNewestSessionOutput(JSON.stringify({ path: null }))).toBeUndefined();
		expect(parseNewestSessionOutput(JSON.stringify({ path: "/s/a.jsonl" }))).toBe("/s/a.jsonl");
		expect(newestSessionProgram("/srv/sessions")).toContain("def main():");
		expect(newestSessionProgram("/srv/sessions")).not.toContain("/srv/sessions");
	});
});

describe("AC-5: the remote session summarizer (r63 remote-primitives F2)", () => {
	const usageRec = (cost: number, extra: Record<string, unknown> = {}) =>
		JSON.stringify({
			type: "message",
			timestamp: "2026-12-08T03:00:00Z",
			message: { role: "assistant", usage: { cost: { total: cost }, input: 100, output: 50, ...extra } },
		});
	const modelUsageRec = (cost: number, ts = "2026-12-08T03:00:00Z") =>
		JSON.stringify({ type: "model_usage", timestamp: ts, usage: { cost: { total: cost }, input: 10, output: 5 } });

	/** The remote summarizer run against this machine: the fake ssh runs the stdin program with local `python3 -`. */
	async function viaSummarize(dir: string, options: SummarizeSessionsOptions = {}) {
		return readRemoteSessionTotals("wsl", dir, options, async (_cmd, opts) =>
			realProcessRunner(["python3", "-"], { stdin: opts.stdin, stdoutCap: opts.stdoutCap, timeoutMs: 30_000 }),
		);
	}

	function sessionDir(name: string): string {
		const originDir = join(dir, name);
		mkdirSync(join(originDir, "e1"), { recursive: true });
		writeFileSync(
			join(originDir, "e1", "session.jsonl"),
			[usageRec(0.15), modelUsageRec(0.25), "not json", "", usageRec(0.1, { cacheRead: 20 })].join("\n"),
		);
		return originDir;
	}

	test("sums the same totals as the local reader over the same files", async () => {
		const originDir = sessionDir("sum-origin");
		writeFileSync(join(originDir, "e1", "sub.jsonl"), `${modelUsageRec(0.5)}\n`);
		const local = await summarizeSessionFiles(conversationSessionFiles(originDir));
		const remote = await viaSummarize(originDir);
		expect(remote.calls).toBe(local.calls);
		expect(remote.costTotal).toBeCloseTo(local.costTotal, 10);
		expect(remote.input).toBe(local.input);
		expect(remote.files).toBe(local.files);
		expect(remote.badLines).toBe(1);
		expect(remote.byDay).toEqual([]);
		expect(remote.mainModelUsage).toBeNull();
	});

	test("an empty dir is true zeros, not a failure", async () => {
		const empty = join(dir, "sum-empty");
		mkdirSync(empty, { recursive: true });
		const totals = await viaSummarize(empty);
		expect(totals.calls).toBe(0);
		expect(totals.costTotal).toBe(0);
		expect(totals.files).toBe(0);
	});

	test("from/to keeps records inside the window plus timestamp-less ones, which land on the to day (r70 F5 + scheduler F2)", async () => {
		const originDir = join(dir, "sum-window");
		mkdirSync(join(originDir, "e1"), { recursive: true });
		writeFileSync(
			join(originDir, "e1", "session.jsonl"),
			[
				modelUsageRec(1, "2026-12-07T12:00:00Z"),
				modelUsageRec(2, "2026-12-08T12:00:00Z"),
				modelUsageRec(4, "2026-12-09T12:00:00Z"),
				JSON.stringify({ type: "model_usage", usage: { cost: { total: 8 }, input: 1, output: 1 } }),
				usageRec(16),
			].join("\n"),
		);
		const from = Date.parse("2026-12-08T00:00:00Z");
		const to = Date.parse("2026-12-08T23:59:59Z");
		const totals = await viaSummarize(originDir, { from, to });
		expect(totals.calls).toBe(3);
		expect(totals.costTotal).toBeCloseTo(26, 10);
		const days = await viaSummarize(originDir, { from, to, timezone: "Asia/Seoul" });
		expect(days.calls).toBe(3);
		expect(days.costTotal).toBeCloseTo(26, 10);
		expect(days.byDay).toEqual([
			{ day: "20261208", cost: 18, calls: 2 },
			{ day: "20261209", cost: 8, calls: 1 },
		]);
		const all = await viaSummarize(originDir);
		expect(all.calls).toBe(5);
		expect(all.costTotal).toBeCloseTo(31, 10);
	});

	test("a symlinked .jsonl — or a symlinked dir holding one — is not summed (r70 F5)", async () => {
		const originDir = join(dir, "sum-link");
		mkdirSync(join(originDir, "e1"), { recursive: true });
		writeFileSync(join(originDir, "e1", "session.jsonl"), `${usageRec(1)}\n`);
		const outside = join(dir, "outside-sum.jsonl");
		writeFileSync(outside, `${usageRec(100)}\n`);
		symlinkSync(outside, join(originDir, "e1", "evil.jsonl"));
		const outsideDir = join(dir, "outside-dir");
		mkdirSync(outsideDir, { recursive: true });
		writeFileSync(join(outsideDir, "deep.jsonl"), `${usageRec(1000)}\n`);
		symlinkSync(outsideDir, join(originDir, "e1", "linkdir"));
		const totals = await viaSummarize(originDir);
		expect(totals.calls).toBe(1);
		expect(totals.costTotal).toBeCloseTo(1, 10);
		expect(totals.files).toBe(1);
	});

	test("a symlinked main file is a failure, not a read of the target (r70 F5)", async () => {
		const originDir = join(dir, "sum-main-link");
		const e1Dir = join(originDir, "e1");
		mkdirSync(e1Dir, { recursive: true });
		const target = join(dir, "outside-main.jsonl");
		writeFileSync(target, `${usageRec(1)}\n`);
		const main = join(e1Dir, "session.jsonl");
		symlinkSync(target, main);
		await expect(viaSummarize(originDir, { mainFile: main })).rejects.toThrow("not found");
	});

	test("a symlinked sub-agent transcript is not summed (r70 F5)", async () => {
		const originDir = join(dir, "sum-sub-link");
		const e1Dir = join(originDir, "e1");
		mkdirSync(e1Dir, { recursive: true });
		const main = join(e1Dir, "session.jsonl");
		writeFileSync(main, [usageRec(1)].join("\n"));
		const stem = join(e1Dir, "session");
		mkdirSync(stem, { recursive: true });
		writeFileSync(join(stem, "real.jsonl"), [usageRec(2)].join("\n"));
		const outside = join(dir, "outside-sub.jsonl");
		writeFileSync(outside, [usageRec(100)].join("\n"));
		symlinkSync(outside, join(stem, "evil.jsonl"));
		const totals = await viaSummarize(originDir, { mainFile: main });
		expect(totals.calls).toBe(2);
		expect(totals.costTotal).toBeCloseTo(3, 10);
		expect(totals.files).toBe(2);
	});

	test("mainFile with model_usage counts only model_usage from the main file, sub-agents fully", async () => {
		const originDir = join(dir, "sum-main");
		const e1Dir = join(originDir, "e1");
		mkdirSync(e1Dir, { recursive: true });
		const main = join(e1Dir, "session.jsonl");
		writeFileSync(main, [usageRec(1), modelUsageRec(2), usageRec(4)].join("\n"));
		const stem = join(e1Dir, "session");
		mkdirSync(stem, { recursive: true });
		writeFileSync(join(stem, "sub.jsonl"), [usageRec(8), modelUsageRec(16)].join("\n"));
		const totals = await viaSummarize(originDir, { mainFile: main, mainMode: "model_usage" });
		expect(totals.calls).toBe(3);
		expect(totals.costTotal).toBeCloseTo(26, 10);
		expect(totals.mainModelUsage).toEqual({ cost: 2, calls: 1 });
		expect(totals.files).toBe(2);
	});

	test("a missing main file is a failure, not zero", async () => {
		await expect(viaSummarize(dir, { mainFile: join(dir, "nope.jsonl") })).rejects.toThrow("not found");
	});

	test("timezone splits the same totals by ledger day", async () => {
		const originDir = join(dir, "sum-days");
		mkdirSync(join(originDir, "e1"), { recursive: true });
		writeFileSync(
			join(originDir, "e1", "session.jsonl"),
			[
				modelUsageRec(1, "2026-12-07T14:00:00Z"),
				modelUsageRec(2, "2026-12-07T15:00:00Z"),
				modelUsageRec(4, "2026-12-07T20:00:00Z"),
			].join("\n"),
		);
		const totals = await viaSummarize(originDir, { timezone: "Asia/Seoul" });
		expect(totals.calls).toBe(3);
		expect(totals.costTotal).toBeCloseTo(7, 10);
		expect(totals.byDay).toEqual([
			{ day: "20261207", cost: 1, calls: 1 },
			{ day: "20261208", cost: 6, calls: 2 },
		]);
	});

	test("a failed remote read throws: ssh exit, timeout, or an unknown zone", async () => {
		await expect(
			readRemoteSessionTotals("wsl", "/x", {}, async () => ({
				code: 255,
				stdout: "",
				stderr: "no route",
				timedOut: false,
			})),
		).rejects.toThrow("no route");
		await expect(
			readRemoteSessionTotals("wsl", "/x", {}, async () => ({ code: null, stdout: "", timedOut: true })),
		).rejects.toThrow("timed out");
		await expect(viaSummarize(dir, { timezone: "Not/AZone" })).rejects.toThrow();
	});

	test("parseSummarizeSessionsOutput: a program error throws, a null result is no call", () => {
		expect(() => parseSummarizeSessionsOutput(JSON.stringify({ error: "boom" }))).toThrow("boom");
		expect(() => parseSummarizeSessionsOutput("not json")).toThrow();
		expect(parseSummarizeSessionsOutput(JSON.stringify({ calls: 1, costTotal: 0.5, files: 1, badLines: 0 }))).toEqual({
			calls: 1,
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			costTotal: 0.5,
			files: 1,
			badLines: 0,
			byDay: [],
			mainModelUsage: null,
		});
		expect(summarizeSessionsProgram("/srv/sessions")).toContain("def main():");
		expect(summarizeSessionsProgram("/srv/sessions")).not.toContain("/srv/sessions");
	});
});
