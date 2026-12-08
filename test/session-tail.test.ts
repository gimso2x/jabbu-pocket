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
import { readRemoteNewestSessionFile, readRemoteToolCallResult } from "../src/dispatch/omp-remote-read";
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
	parseToolCallOutput,
	toolCallProgram,
} from "../src/omp/session-tail-remote";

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

	test("an empty newest .jsonl is skipped for the older non-empty one (r69 F1)", async () => {
		const sessions = join(dir, "sessions-empty-newest");
		mkdirSync(sessions, { recursive: true });
		const oldPath = join(sessions, "a.jsonl");
		const emptyPath = join(sessions, "b.jsonl");
		writeFileSync(oldPath, "{}\n");
		writeFileSync(emptyPath, "");
		const now = new Date();
		utimesSync(oldPath, now, new Date(now.getTime() - 60_000));
		expect(await viaNewest(sessions)).toBe(oldPath);
	});

	test("a .jsonl symlink out of the dir is not returned (r69 F1)", async () => {
		const sessions = join(dir, "sessions-link-out");
		mkdirSync(sessions, { recursive: true });
		const outside = join(dir, "outside.jsonl");
		writeFileSync(outside, "{}\n");
		symlinkSync(outside, join(sessions, "link.jsonl"));
		const inside = join(sessions, "real.jsonl");
		writeFileSync(inside, "{}\n");
		const now = new Date();
		utimesSync(inside, now, new Date(now.getTime() - 60_000));
		utimesSync(outside, now, new Date(now.getTime() + 60_000));
		expect(await viaNewest(sessions)).toBe(inside);
	});

	test("a hard-linked .jsonl is not returned (r69 F1)", async () => {
		const sessions = join(dir, "sessions-hard-link");
		mkdirSync(sessions, { recursive: true });
		const oldPath = join(sessions, "a.jsonl");
		const linked = join(sessions, "b.jsonl");
		writeFileSync(oldPath, "{}\n");
		writeFileSync(linked, "{}\n");
		linkSync(linked, join(sessions, "hard.jsonl"));
		const now = new Date();
		utimesSync(oldPath, now, new Date(now.getTime() - 60_000));
		expect(await viaNewest(sessions)).toBe(oldPath);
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
