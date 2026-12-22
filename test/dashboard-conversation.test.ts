import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LiveView } from "../src/core/live-turn";
import { agyTranscriptFile, readAgyConversation, readThreadLive } from "../src/dashboard/agy-conversation";
import { closeReadDbs } from "../src/dashboard/read-db";
import {
	type ChunkReader,
	createSessionModelReader,
	type SessionModelOrigin,
	TAIL_BYTES,
} from "../src/dashboard/session-model";
import { readSessionConversation, readThreadConversation } from "../src/dashboard/thread-conversation";
import { readSessionTrace } from "../src/dashboard/trace";
import { openSeeded } from "./helpers/dashboard-db";
import { useDashboardServers } from "./helpers/dashboard-server";
import { jsonl, skillEntry, withNotices } from "./helpers/skill-entries";
import { useTempDirs } from "./helpers/tracked-temp-dir";

afterEach(closeReadDbs);

/** One finished agy transcript record. */
const entry = (step_index: number, type: string, created_at: string, content: string) => ({
	step_index,
	type,
	status: "DONE",
	created_at,
	content,
});

describe("dashboard-agy-conversation", () => {
	const tempDir = useTempDirs();
	const serve = useDashboardServers();

	const NOW = Date.parse("2026-11-26T10:00:00Z");
	const MINUTE = 60_000;
	const iso = (ms: number): string => new Date(ms).toISOString();

	let root: string;
	beforeEach(() => {
		root = tempDir("jabbu-agy-conv-");
	});
	function seedOrigin(home: string, originKey: string, sessionDir: string): void {
		const dbPath = join(home, "jabbu.db");
		mkdirSync(home, { recursive: true });
		const db = openSeeded(dbPath, NOW);
		db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
			originKey,
			sessionDir,
			NOW,
		]);
		db.close();
	}

	function writeTranscript(geminiDir: string, appDataDir: string, conversationId: string, records: unknown[]): string {
		const dir = join(geminiDir, appDataDir, "brain", conversationId, ".system_generated", "logs");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "transcript.jsonl");
		writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
		return file;
	}

	describe("agy transcript parsing", () => {
		test("parses USER_INPUT, PLANNER_RESPONSE, GENERIC statuses, and ignores SYSTEM_MESSAGE", () => {
			const file = join(root, "transcript.jsonl");
			const entries = [
				entry(
					0,
					"USER_INPUT",
					iso(NOW - 5 * MINUTE),
					"<USER_REQUEST>\n[이 방의 자리와 용도]\n```\n자리: #bot-a\n```\n\n[현재 요청]\n상태 확인해 줘\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nignore me\n</ADDITIONAL_METADATA>",
				),
				{
					step_index: 1,
					type: "PLANNER_RESPONSE",
					status: "DONE",
					created_at: iso(NOW - 4 * MINUTE),
					thinking: "먼저 로그를 본다",
					tool_calls: [
						{
							name: "run_command",
							args: { CommandLine: '"ls -la"', toolSummary: '"Check files"' },
						},
						{
							name: "read_file",
							args: { Path: '"/srv/app/README.md"' },
						},
					],
				},
				entry(2, "GENERIC", iso(NOW - 4 * MINUTE + 1000), "total 4"),
				{
					step_index: 3,
					type: "GENERIC",
					status: "ERROR",
					created_at: iso(NOW - 4 * MINUTE + 2000),
					content: "file not found",
				},
				entry(4, "SYSTEM_MESSAGE", iso(NOW - 3 * MINUTE), "Reminder: internal system note"),
				entry(5, "PLANNER_RESPONSE", iso(NOW - 2 * MINUTE), "확인 완료"),
				entry(6, "USER_INPUT", iso(NOW - MINUTE), "태그 없는 후속 질문"),
				{
					step_index: 7,
					type: "PLANNER_RESPONSE",
					status: "DONE",
					created_at: iso(NOW - MINUTE + 500),
					tool_calls: [
						{ name: "search_web", args: { query: '"jabbu status"' } },
						{ name: "bash", args: { Description: "Still running" } },
					],
				},
				{
					step_index: 8,
					type: "GENERIC",
					status: "RUNNING",
					created_at: iso(NOW - MINUTE + 1000),
					content: "Tool is running as a background task",
				},
			];
			writeFileSync(file, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));

			const result = readAgyConversation(file);
			expect(result.cursor).toBeUndefined();
			expect(result.turns).toHaveLength(4);
			expect(result.turns[0]).toEqual({
				role: "user",
				ts: NOW - 5 * MINUTE,
				parts: [{ kind: "text", text: "[이 방의 자리와 용도]\n```\n자리: #bot-a\n```\n\n[현재 요청]\n상태 확인해 줘" }],
			});
			expect(result.turns[1]).toEqual({
				role: "assistant",
				ts: NOW - 4 * MINUTE,
				parts: [
					{ kind: "thinking", text: "먼저 로그를 본다" },
					{ kind: "tool", name: "run_command", summary: "Check files", output: "total 4", error: false },
					{ kind: "tool", name: "read_file", summary: "/srv/app/README.md", output: "file not found", error: true },
					{ kind: "text", text: "확인 완료" },
				],
			});
			expect(result.turns[2]).toEqual({
				role: "user",
				ts: NOW - MINUTE,
				parts: [{ kind: "text", text: "태그 없는 후속 질문" }],
			});
			expect(result.turns[3]).toEqual({
				role: "assistant",
				ts: NOW - MINUTE + 500,
				parts: [
					{
						kind: "tool",
						name: "search_web",
						summary: "jabbu status",
						output: "Tool is running as a background task",
						error: false,
						running: true,
					},
					{ kind: "tool", name: "bash", summary: "Still running", output: "", error: false, running: true },
				],
			});
		});

		test("a summary or output cut inside an emoji drops only the orphaned half", () => {
			const file = join(root, "transcript.jsonl");
			const at = iso(NOW);
			const records = [
				entry(0, "USER_INPUT", at, "<USER_REQUEST>\n[현재 요청]\nx\n</USER_REQUEST>"),
				{
					step_index: 1,
					type: "PLANNER_RESPONSE",
					status: "DONE",
					created_at: at,
					tool_calls: [{ name: "run_command", args: { CommandLine: `"${"a".repeat(119)}😀tail"` } }],
				},
				entry(2, "GENERIC", at, `${"b".repeat(3999)}😀tail`),
			];
			writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
			const result = readAgyConversation(file);
			if (!result.ok) throw new Error("expected ok");
			const tool = result.turns.flatMap((turn) => turn.parts).find((part) => part.kind === "tool");
			if (tool?.kind !== "tool") throw new Error("expected a tool part");
			expect(tool.summary).toBe("a".repeat(119));
			expect(tool.output).toBe("b".repeat(3999));
		});

		test("paginates 25 user turns into last 20 with cursor then first 5 without one", () => {
			const file = join(root, "paged.jsonl");
			let step = 0;
			for (let n = 1; n <= 25; n += 1) {
				appendFileSync(
					file,
					`${JSON.stringify(entry(step++, "USER_INPUT", iso(NOW - (60 - n) * MINUTE), `<USER_REQUEST>질문 ${n}</USER_REQUEST>`))}\n`,
				);
				appendFileSync(
					file,
					`${JSON.stringify(entry(step++, "PLANNER_RESPONSE", iso(NOW - (60 - n) * MINUTE + 1000), `답 ${n}`))}\n`,
				);
			}
			const first = readAgyConversation(file);
			expect(first.turns.filter((t) => t.role === "user").map((t) => t.parts[0])).toEqual(
				Array.from({ length: 20 }, (_, i) => ({ kind: "text", text: `질문 ${i + 6}` })),
			);
			expect(first.cursor).toBe("s10");

			const rest = readAgyConversation(file, first.cursor);
			expect(rest.cursor).toBeUndefined();
			expect(rest.turns.filter((t) => t.role === "user").map((t) => t.parts[0])).toEqual([
				{ kind: "text", text: "질문 1" },
				{ kind: "text", text: "질문 2" },
				{ kind: "text", text: "질문 3" },
				{ kind: "text", text: "질문 4" },
				{ kind: "text", text: "질문 5" },
			]);
			expect(rest.turns).toHaveLength(10);
		});

		test("masks fake secrets and PII before truncation across all fields", () => {
			const file = join(root, "masked.jsonl");
			const token = "xoxb-TEST-0";
			const email = "owner@example.test";
			const phone = "010-1234-5678";
			const longSummary = `${"A".repeat(115)}${token}`;
			const longOutput = `${"B".repeat(3995)}${token}`;
			const entries = [
				entry(0, "USER_INPUT", iso(NOW - 2 * MINUTE), `<USER_REQUEST>질문 ${token} ${email} ${phone}</USER_REQUEST>`),
				{
					step_index: 1,
					type: "PLANNER_RESPONSE",
					status: "DONE",
					created_at: iso(NOW - MINUTE),
					thinking: `생각 ${token} ${phone}`,
					content: `답변 ${email}`,
					tool_calls: [{ name: `tool-${token}`, args: { toolSummary: longSummary } }],
				},
				{
					step_index: 2,
					type: "GENERIC",
					status: "DONE",
					created_at: iso(NOW - MINUTE + 1000),
					content: longOutput,
				},
			];
			writeFileSync(file, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));

			const result = readAgyConversation(file);
			const json = JSON.stringify(result);
			expect(json).not.toContain(token);
			expect(json).not.toContain("xoxb-TEST");
			expect(json).not.toContain(email);
			expect(json).not.toContain(phone);
			expect(json).toContain("[REDACTED]");
			expect(json).toContain("[PII]");
		});
	});

	describe("agy transcript path resolution & traversal guards", () => {
		test("resolves default prefix, custom appDataPrefix from config.json, and account-less antigravity-cli", () => {
			const geminiDir = join(root, "gemini");
			const homeDefault = join(root, "home-default");
			const sessDefault = join(homeDefault, "sessions", "s1");
			mkdirSync(sessDefault, { recursive: true });
			writeFileSync(
				join(sessDefault, "agy-conversation.json"),
				JSON.stringify({ conversationId: "conv-12345678", account: "acct1" }),
			);
			const expectedDefault = writeTranscript(geminiDir, "antigravity-cli-acct-acct1", "conv-12345678", []);
			expect(agyTranscriptFile(sessDefault, homeDefault, { geminiDir })).toBe(expectedDefault);

			const homeCustom = join(root, "home-custom");
			const sessCustom = join(homeCustom, "sessions", "s1");
			mkdirSync(sessCustom, { recursive: true });
			writeFileSync(
				join(homeCustom, "config.json"),
				JSON.stringify({ agyAccounts: { dir: "/tmp/x", appDataPrefix: "custom-acct-" } }),
			);
			writeFileSync(
				join(sessCustom, "agy-conversation.json"),
				JSON.stringify({ conversationId: "conv-22345678", account: "acct2" }),
			);
			const expectedCustom = writeTranscript(geminiDir, "custom-acct-acct2", "conv-22345678", []);
			expect(agyTranscriptFile(sessCustom, homeCustom, { geminiDir })).toBe(expectedCustom);

			const homeNoAcct = join(root, "home-no-acct");
			const sessNoAcct = join(homeNoAcct, "sessions", "s1");
			mkdirSync(sessNoAcct, { recursive: true });
			writeFileSync(join(sessNoAcct, "agy-conversation.json"), JSON.stringify({ conversationId: "conv-32345678" }));
			const expectedNoAcct = writeTranscript(geminiDir, "antigravity-cli", "conv-32345678", []);
			expect(agyTranscriptFile(sessNoAcct, homeNoAcct, { geminiDir })).toBe(expectedNoAcct);
		});

		test("rejects path traversal in conversationId, account, and appDataPrefix", () => {
			const geminiDir = join(root, "gemini");
			const home = join(root, "home-bad");
			const sess = join(home, "sessions", "s1");
			mkdirSync(sess, { recursive: true });

			writeFileSync(
				join(sess, "agy-conversation.json"),
				JSON.stringify({ conversationId: "../../etc/passwd", account: "ok" }),
			);
			expect(agyTranscriptFile(sess, home, { geminiDir })).toBeUndefined();

			writeFileSync(
				join(sess, "agy-conversation.json"),
				JSON.stringify({ conversationId: "conv-12345678", account: "../evil" }),
			);
			expect(agyTranscriptFile(sess, home, { geminiDir })).toBeUndefined();

			writeFileSync(
				join(sess, "agy-conversation.json"),
				JSON.stringify({ conversationId: "conv-12345678", account: "acct1" }),
			);
			writeTranscript(geminiDir, "antigravity-cli-acct-acct1", "conv-12345678", []);
			expect(agyTranscriptFile(sess, home, { geminiDir, appDataPrefix: "../bad-" })).toBeUndefined();

			writeFileSync(join(home, "config.json"), JSON.stringify({ agyAccounts: { appDataPrefix: "bad..prefix" } }));
			expect(agyTranscriptFile(sess, home, { geminiDir })).toBeUndefined();
		});
	});

	describe("peer routing for conversation and live", () => {
		test("routes peer agy and peer omp conversations, and handles unknown peer or missing db", async () => {
			const mainHome = join(root, "bot-main");
			const peerAgy = join(root, "bot-a");
			const peerOmp = join(root, "bot-b");
			const missingHome = join(root, "missing");
			const geminiDir = join(root, "gemini");

			const ORIGIN = "discord/ch/100/t/200";
			const agySess = join(peerAgy, "sessions", "o1");
			mkdirSync(agySess, { recursive: true });
			seedOrigin(peerAgy, ORIGIN, agySess);
			writeFileSync(
				join(agySess, "agy-conversation.json"),
				JSON.stringify({ conversationId: "conv-abcd1234", account: "acc" }),
			);
			writeTranscript(geminiDir, "antigravity-cli-acct-acc", "conv-abcd1234", [
				entry(0, "USER_INPUT", iso(NOW - MINUTE), "<USER_REQUEST>bot-a 질문</USER_REQUEST>"),
				entry(1, "PLANNER_RESPONSE", iso(NOW), "bot-a 답변"),
			]);

			const ompSess = join(peerOmp, "sessions", "o1");
			mkdirSync(ompSess, { recursive: true });
			seedOrigin(peerOmp, ORIGIN, ompSess);
			writeFileSync(
				join(ompSess, "s.jsonl"),
				[
					{
						type: "message",
						id: "u1",
						timestamp: iso(NOW - MINUTE),
						message: { role: "user", content: [{ type: "text", text: "bot-b 질문" }] },
					},
					{
						type: "message",
						id: "a1",
						timestamp: iso(NOW),
						message: { role: "assistant", content: [{ type: "text", text: "bot-b 답변" }] },
					},
				]
					.map((r) => `${JSON.stringify(r)}\n`)
					.join(""),
			);

			const peers = [
				{ name: "bot-a", home: peerAgy },
				{ name: "bot-b", home: peerOmp },
				{ name: "없음", home: missingHome },
			];

			const botAConv = readThreadConversation(mainHome, `bot-a:${ORIGIN}`, undefined, { peers, geminiDir });
			expect(botAConv.ok).toBe(true);
			if (botAConv.ok) {
				expect(botAConv.turns.map((t) => [t.role, t.parts[0]])).toEqual([
					["user", { kind: "text", text: "bot-a 질문" }],
					["assistant", { kind: "text", text: "bot-a 답변" }],
				]);
			}

			const botBConv = readThreadConversation(mainHome, `bot-b:${ORIGIN}`, undefined, { peers, geminiDir });
			expect(botBConv.ok).toBe(true);
			if (botBConv.ok) {
				expect(botBConv.turns.map((t) => [t.role, t.parts[0]])).toEqual([
					["user", { kind: "text", text: "bot-b 질문" }],
					["assistant", { kind: "text", text: "bot-b 답변" }],
				]);
			}

			expect(readThreadConversation(mainHome, `모르는봇:${ORIGIN}`, undefined, { peers, geminiDir })).toEqual({
				ok: false,
				error: "unknown_origin",
			});
			expect(readThreadConversation(mainHome, `없음:${ORIGIN}`, undefined, { peers, geminiDir })).toEqual({
				ok: false,
				error: "no_database",
			});

			const calls: Array<{ sock: string; req: unknown }> = [];
			const sampleLive: LiveView = {
				seq: 5,
				updatedAt: NOW,
				inboundId: "m1",
				text: "진행 중",
				thinking: "",
				toolCalls: [],
				running: [],
				done: [],
			};
			const ask = async (sock: string, req: unknown) => {
				calls.push({ sock, req });
				return { ok: true, live: sampleLive };
			};
			expect(await readThreadLive(mainHome, `bot-a:${ORIGIN}`, ask, peers)).toEqual(sampleLive);
			expect(await readThreadLive(mainHome, ORIGIN, ask, peers)).toEqual(sampleLive);
			expect(await readThreadLive(mainHome, `모르는봇:${ORIGIN}`, ask, peers)).toBeNull();
			expect(calls).toEqual([
				{ sock: join(peerAgy, "jabbu.sock"), req: { op: "live", origin: ORIGIN } },
				{ sock: join(mainHome, "jabbu.sock"), req: { op: "live", origin: ORIGIN } },
			]);
			await expect(readThreadLive(mainHome, `bot-a:${ORIGIN}`, async () => ({ ok: false }), peers)).rejects.toThrow(
				"daemon live op failed",
			);
		});

		test("readThreadLive carries the daemon's error and the ask() rejection message", async () => {
			const mainHome = join(root, "bot-main");
			// One origin per failure: gatedLive caches a failed read for its (home, origin) while the ledger is still.
			await expect(
				readThreadLive(mainHome, "discord/ch/100/t/200", async () => ({ ok: false, error: "router gone" })),
			).rejects.toThrow("daemon live op failed: router gone");
			await expect(
				readThreadLive(mainHome, "discord/ch/100/t/201", async () => {
					throw new Error("ipc timeout after 800ms");
				}),
			).rejects.toThrow("daemon live op failed: ipc timeout after 800ms");
		});

		test("readThreadLive re-reads a null live view while the daemon says a turn runs, and caches it once idle (r48 W-F2)", async () => {
			const mainHome = join(root, "bot-main");
			seedOrigin(mainHome, "discord/ch/100/t/300", join(mainHome, "sessions", "o1"));
			let asks = 0;
			let running = true;
			const ask = async () => {
				asks++;
				return { ok: true, live: null, running };
			};
			expect(await readThreadLive(mainHome, "discord/ch/100/t/300", ask)).toBeNull();
			expect(await readThreadLive(mainHome, "discord/ch/100/t/300", ask)).toBeNull();
			expect(asks).toBe(2);
			running = false;
			expect(await readThreadLive(mainHome, "discord/ch/100/t/300", ask)).toBeNull();
			expect(await readThreadLive(mainHome, "discord/ch/100/t/300", ask)).toBeNull();
			expect(asks).toBe(3);
		});

		test("HTTP dashboard server serves peer agy conversation and peer live over /api/thread/*", async () => {
			const mainHome = join(root, "bot-main");
			const peerAgy = join(root, "bot-a");
			const geminiDir = join(root, "gemini");
			const ORIGIN = "discord/ch/100/t/300";
			const agySess = join(peerAgy, "sessions", "o1");
			mkdirSync(agySess, { recursive: true });
			seedOrigin(peerAgy, ORIGIN, agySess);
			writeFileSync(
				join(agySess, "agy-conversation.json"),
				JSON.stringify({ conversationId: "conv-http1234", account: "acc" }),
			);
			writeTranscript(geminiDir, "antigravity-cli-acct-acc", "conv-http1234", [
				entry(0, "USER_INPUT", iso(NOW - MINUTE), "<USER_REQUEST>웹 확인</USER_REQUEST>"),
				entry(1, "PLANNER_RESPONSE", iso(NOW), "웹 응답"),
			]);
			const peers = [{ name: "bot-a", home: peerAgy }];
			const liveView: LiveView = {
				seq: 2,
				updatedAt: NOW,
				inboundId: "m2",
				text: "스트리밍",
				thinking: "",
				toolCalls: [],
				running: [],
				done: [],
			};
			const { base } = serve({
				snapshot: async () => {
					throw new Error("unused");
				},
				conversation: (origin, before) => readThreadConversation(mainHome, origin, before, { peers, geminiDir }),
				live: (origin) => readThreadLive(mainHome, origin, async () => ({ ok: true, live: liveView }), peers),
			});
			const convRes = await fetch(`${base}/api/thread/conversation?origin=${encodeURIComponent(`bot-a:${ORIGIN}`)}`);
			expect(convRes.status).toBe(200);
			const convBody = (await convRes.json()) as { turns: Array<{ role: string; parts: Array<{ text?: string }> }> };
			expect(convBody.turns.map((t) => [t.role, t.parts[0]?.text])).toEqual([
				["user", "웹 확인"],
				["assistant", "웹 응답"],
			]);

			const liveRes = await fetch(`${base}/api/thread/live?origin=${encodeURIComponent(`bot-a:${ORIGIN}`)}`);
			expect(liveRes.status).toBe(200);
			expect(await liveRes.json()).toEqual({ live: liveView });

			const eventsRes = await fetch(`${base}/api/thread/live/events?origin=${encodeURIComponent(`bot-a:${ORIGIN}`)}`);
			expect(eventsRes.status).toBe(200);
			expect(eventsRes.headers.get("content-type")).toStartWith("text/event-stream");
			const reader = eventsRes.body?.getReader();
			expect(reader).toBeDefined();
			let sseText = "";
			const decoder = new TextDecoder();
			while (reader !== undefined && !sseText.includes("event: live")) {
				const chunk = await reader.read();
				if (chunk.done) break;
				sseText += decoder.decode(chunk.value, { stream: true });
			}
			expect(sseText).toContain("event: live");
			expect(sseText).toContain(JSON.stringify({ live: liveView }));
			await reader?.cancel();

			const peerMonitorRes = await fetch(
				`${base}/api/thread/live/events?origin=${encodeURIComponent("bot-a:monitor/m1")}`,
			);
			expect(peerMonitorRes.status).toBe(200);
			expect(peerMonitorRes.headers.get("content-type")).toStartWith("text/event-stream");
			await peerMonitorRes.body?.cancel();

			for (const bad of [
				":discord/ch/100",
				"bot-a:discord/ch/abc",
				"a b:discord/ch/100",
				"a/b:discord/ch/100",
				"a:b:discord/ch/100",
				`${"a".repeat(21)}:discord/ch/100`,
				"bot-a:",
			]) {
				const badRes = await fetch(`${base}/api/thread/live/events?origin=${encodeURIComponent(bad)}`);
				expect(badRes.status).toBe(400);
				expect(await badRes.json()).toEqual({ error: "invalid_origin" });
			}
		});
	});
});

describe("dashboard-tail-reads", () => {
	const tempDir = useTempDirs();

	const T0 = Date.parse("2026-11-20T10:00:00Z");
	const iso = (ms: number): string => new Date(T0 + ms).toISOString();
	const PAD = "x".repeat(100_000);
	let dir = "";
	afterEach(() => {
		if (dir !== "") rmSync(dir, { recursive: true, force: true });
		dir = "";
	});

	const userEntry = (id: string, at: number, text: string) => ({
		type: "message",
		id,
		timestamp: iso(at),
		message: { role: "user", content: [{ type: "text", text }] },
	});
	const assistantEntry = (id: string, at: number, content: unknown[]) => ({
		type: "message",
		id,
		timestamp: iso(at),
		message: {
			role: "assistant",
			model: "opus",
			timestamp: T0 + at,
			completedAt: T0 + at,
			stopReason: "stop",
			content,
		},
	});
	const textPart = (text: string) => ({ type: "text", text });
	const toolCallPart = (id: string) => ({ type: "toolCall", id, name: "read", arguments: { i: "read 호출" } });
	const toolResultEntry = (callId: string, at: number, text: string) => ({
		type: "message",
		id: `r-${callId}`,
		timestamp: iso(at),
		message: { role: "toolResult", toolCallId: callId, isError: false, content: [{ type: "text", text }] },
	});

	/** 60 dialogs, ~100 KiB each: the last page must come from the file's tail, not a whole-file read. */
	function bigSessionFile(): string {
		dir = tempDir("jabbu-tail-reads-");
		const file = join(dir, "s.jsonl");
		const lines: string[] = [];
		for (let n = 1; n <= 60; n += 1) {
			lines.push(JSON.stringify(userEntry(`u${n}`, n * 1000, `user-${n} ${PAD}`)));
			if (n === 60) {
				lines.push(JSON.stringify(assistantEntry(`a${n}`, n * 1000 + 10, [toolCallPart("tc-last")])));
				lines.push(JSON.stringify(toolResultEntry("tc-last", n * 1000 + 20, "tool output")));
			} else {
				lines.push(JSON.stringify(assistantEntry(`a${n}`, n * 1000 + 10, [textPart(`answer-${n}`)])));
			}
		}
		writeFileSync(file, lines.join("\n"));
		return file;
	}

	const userTexts = (result: {
		turns: Array<{ role: string; parts: Array<{ kind: string; text?: string }> }>;
	}): string[] =>
		result.turns.filter((turn) => turn.role === "user").map((turn) => (turn.parts[0]?.text ?? "").slice(0, 7).trim());

	const agyUserTexts = (result: {
		turns: Array<{ role: string; parts: Array<{ kind: string; text?: string }> }>;
	}): string[] =>
		result.turns.filter((turn) => turn.role === "user").map((turn) => (turn.parts[0]?.text ?? "").slice(0, 5));

	describe("tail reads of large session files", () => {
		test("readSessionConversation pages 60 dialogs from the tail, and a tool result in the tail resolves", () => {
			const file = bigSessionFile();
			const first = readSessionConversation(file);
			expect(userTexts(first)).toEqual(Array.from({ length: 20 }, (_, i) => `user-${i + 41}`));
			expect(first.cursor).toBe("u41");
			const lastAssistant = first.turns.filter((turn) => turn.role === "assistant").at(-1);
			expect(lastAssistant?.parts).toEqual([
				{ kind: "tool", name: "read", summary: "read 호출", output: "tool output", error: false },
			]);
			const second = readSessionConversation(file, first.cursor);
			expect(userTexts(second)).toEqual(Array.from({ length: 20 }, (_, i) => `user-${i + 21}`));
			expect(second.cursor).toBe("u21");
			const third = readSessionConversation(file, second.cursor);
			expect(userTexts(third)).toEqual(Array.from({ length: 20 }, (_, i) => `user-${i + 1}`));
			expect(third.cursor).toBeUndefined();
		});

		test("a /skill: request is a dialog of its own showing the sent text; omp notices change nothing", () => {
			dir = tempDir("jabbu-tail-reads-");
			const file = join(dir, "s.jsonl");
			const entries = [
				userEntry("u1", 1000, "첫 요청"),
				assistantEntry("a1", 1010, [textPart("첫 답")]),
				skillEntry("s1", "/skill:deploy 운영", iso(2000)),
				assistantEntry("a2", 2010, [textPart("배포 끝")]),
				skillEntry("s2", undefined, iso(3000)),
				assistantEntry("a3", 3010, [textPart("글 없는 요청의 답")]),
			];
			const turn = (role: string, at: number, text?: string) => ({
				role,
				ts: T0 + at,
				parts: text === undefined ? [] : [{ kind: "text", text }],
			});
			for (const records of [entries, withNotices(entries, (entry) => !entry.id.startsWith("a"))]) {
				writeFileSync(file, jsonl(records));
				expect(readSessionConversation(file).turns as unknown[]).toEqual([
					turn("user", 1000, "첫 요청"),
					turn("assistant", 1010, "첫 답"),
					turn("user", 2000, "/skill:deploy 운영"),
					turn("assistant", 2010, "배포 끝"),
					turn("user", 3000),
					turn("assistant", 3010, "글 없는 요청의 답"),
				]);
				expect(readSessionConversation(file, "s1").turns).toHaveLength(2);
			}
		});

		test("paging counts /skill: requests as dialogs and cursors on them", () => {
			dir = tempDir("jabbu-tail-reads-");
			const file = join(dir, "s.jsonl");
			const entries = Array.from({ length: 30 }, (_, i) =>
				skillEntry(`s${i + 1}`, `/skill:deploy ${i + 1}`, iso(i * 1000)),
			);
			writeFileSync(file, jsonl(withNotices(entries, () => true)));
			const last = readSessionConversation(file);
			expect([last.turns.length, last.cursor]).toEqual([20, "s11"]);
			const first = readSessionConversation(file, last.cursor);
			expect([first.turns.length, first.cursor]).toEqual([10, undefined]);
			expect(first.turns[0]?.parts).toEqual([{ kind: "text", text: "/skill:deploy 1" }]);
		});

		test("readAgyConversation pages 60 turns from the tail", () => {
			dir = tempDir("jabbu-tail-reads-");
			const file = join(dir, "transcript.jsonl");
			const lines: string[] = [];
			let step = 0;
			for (let n = 1; n <= 60; n += 1) {
				lines.push(
					JSON.stringify(entry(step++, "USER_INPUT", iso(n * 1000), `<USER_REQUEST>질문 ${n} ${PAD}</USER_REQUEST>`)),
				);
				lines.push(JSON.stringify(entry(step++, "PLANNER_RESPONSE", iso(n * 1000 + 10), `답 ${n}`)));
			}
			writeFileSync(file, lines.join("\n"));
			const first = readAgyConversation(file);
			expect(agyUserTexts(first)).toEqual(Array.from({ length: 20 }, (_, i) => `질문 ${i + 41}`));
			expect(first.cursor).toBe("s80");
			const rest = readAgyConversation(file, first.cursor);
			expect(agyUserTexts(rest)).toEqual(Array.from({ length: 20 }, (_, i) => `질문 ${i + 21}`));
		});

		test("readSessionTrace traces only the last turn of a large session", () => {
			dir = tempDir("jabbu-tail-reads-");
			const file = join(dir, "s.jsonl");
			const lines: string[] = [];
			for (let n = 1; n <= 60; n += 1) {
				lines.push(JSON.stringify(userEntry(`u${n}`, n * 1000, `user-${n}`)));
				const text = n <= 50 ? `answer-${n} ${PAD}` : `answer-${n}`;
				lines.push(JSON.stringify(assistantEntry(`a${n}`, n * 1000 + 10, [textPart(text)])));
			}
			writeFileSync(file, lines.join("\n"));
			const trace = readSessionTrace(file, T0 + 61_000, false);
			if (!trace.ok) throw new Error(trace.error);
			expect(trace.startedAt).toBe(T0 + 60_000);
			const children = trace.root.children ?? [];
			expect(children).toHaveLength(1);
			expect(children[0]).toMatchObject({ kind: "llm", name: "opus" });
		});

		test("a compaction whose kept entry predates the tail does not inflate compactedTools (r34 F4)", () => {
			// The kept entry sits before the 1 MiB tail; the tool result it kept arrives after it, so a full
			// read counts 0 summarised tools while a tail read must report no count, not the `-1` fallback 1.
			const build = (padded: boolean): string => {
				dir = tempDir("jabbu-tail-reads-");
				const file = join(dir, "s.jsonl");
				const lines: string[] = [JSON.stringify(userEntry("keep-me", 100, "kept"))];
				if (padded) {
					for (let n = 0; n < 12; n += 1)
						lines.push(JSON.stringify({ type: "custom", timestamp: iso(150 + n), pad: PAD }));
				}
				lines.push(JSON.stringify(userEntry("u-turn", 2000, "do the thing")));
				lines.push(
					JSON.stringify(assistantEntry("a-call", 2500, [toolCallPart("c9")])),
					JSON.stringify(toolResultEntry("c9", 3000, "kept result")),
					JSON.stringify({
						type: "compaction",
						id: "comp-1",
						timestamp: iso(4000),
						firstKeptEntryId: "keep-me",
						tokensBefore: 9000,
						tokensAfter: 1000,
					}),
					JSON.stringify(assistantEntry("a-after", 5000, [textPart("done")])),
				);
				writeFileSync(file, lines.join("\n"));
				return file;
			};
			const afterOf = (file: string) => {
				const trace = readSessionTrace(file, T0 + 6000, false);
				if (!trace.ok) throw new Error(trace.error);
				return (trace.root.children ?? []).find((span) => span.id === "a-after");
			};
			expect(afterOf(build(false))?.compactedTools).toBe(0);
			dir = "";
			expect(afterOf(build(true))?.compactedTools).toBeUndefined();
		});

		test("a tool result cut at 4000 units inside an emoji keeps no lone surrogate (r65 fresh-owner-code F4)", () => {
			const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
			dir = tempDir("jabbu-tail-reads-");
			const file = join(dir, "s.jsonl");
			const lines = [
				JSON.stringify(userEntry("u1", 1000, "go")),
				JSON.stringify(assistantEntry("a1", 1010, [toolCallPart("tc1")])),
				JSON.stringify(toolResultEntry("tc1", 1020, `${"x".repeat(3_999)}😀 끝`)),
			];
			writeFileSync(file, lines.join("\n"));
			const result = readSessionConversation(file);
			const tool = result.turns[1]?.parts[0];
			expect(tool?.kind).toBe("tool");
			if (tool?.kind !== "tool") return;
			// The emoji straddles the 4000-unit cut: the raw slice would leave its lone high surrogate behind.
			expect(lone.test(tool.output)).toBe(false);
			expect(tool.output).toBe("x".repeat(3_999));
		});

		test("a session file that is gone reads as no_session, not a throw (r34 F8)", () => {
			dir = tempDir("jabbu-tail-reads-");
			expect(readSessionTrace(join(dir, "gone.jsonl"), T0 + 1000, false)).toEqual({ ok: false, error: "no_session" });
		});
	});
});

describe("dashboard-session-model", () => {
	const tempDir = useTempDirs();

	let dir: string;
	let read: ReturnType<typeof createSessionModelReader>;
	beforeEach(() => {
		dir = tempDir("jabbu-session-model-");
		read = createSessionModelReader();
	});
	const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
	const modelChange = (model: string, fallback: boolean, role?: string): string =>
		line({ type: "model_change", model, resolvedModelIsFallback: fallback, ...(role === undefined ? {} : { role }) });
	const thinking = (level: string): string =>
		line({ type: "thinking_level_change", thinkingLevel: level, configured: null });
	const assistant = (provider: string, model: string): string =>
		line({ type: "message", message: { role: "assistant", provider, model, content: [{ type: "text", text: "답" }] } });
	const user = (text: string): string => line({ type: "message", message: { role: "user", content: text } });

	const origin = (over: Partial<SessionModelOrigin> = {}): SessionModelOrigin => ({
		sessionDir: dir,
		sessionFile: null,
		model: null,
		thinking: null,
		...over,
	});

	function session(name: string, body: string): string {
		const file = join(dir, name);
		writeFileSync(file, body);
		return file;
	}

	const BASE =
		modelChange("anthropic/claude-opus-5-5", false) +
		thinking("high") +
		user("요청") +
		assistant("anthropic", "claude-opus-5-5");

	describe("session model", () => {
		const OPUS = { model: "anthropic/claude-opus-5-5", thinking: "high", fallback: false };
		test.each([
			[
				"AC-1: model, thinking and fallback from model_change, thinking_level_change and the last assistant",
				BASE,
				OPUS,
			],
			[
				"AC-1: a later fallback model_change makes it a fallback",
				BASE + modelChange("zai/glm-5.3", true, "fallback") + assistant("zai", "glm-5.3"),
				{ model: "zai/glm-5.3", thinking: "high", fallback: true },
			],
			[
				"AC-1: a !model change before any new assistant reply is not a fallback",
				BASE + modelChange("zai/glm-5.3", false),
				OPUS,
			],
		])("%s", (_name, body, expected) => {
			session("a.jsonl", body);
			expect(read(origin())).toEqual(expected);
		});

		test("AC-2: a file past 300KB with model_change at the start and the assistant at the end", () => {
			const filler = user("x".repeat(1000)).repeat(320);
			const body =
				modelChange("anthropic/claude-opus-5-5", false) +
				thinking("high") +
				filler +
				assistant("anthropic", "claude-opus-5-5");
			expect(body.length).toBeGreaterThan(300 * 1024);
			session("big.jsonl", body);
			expect(read(origin())).toEqual({ model: "anthropic/claude-opus-5-5", thinking: "high", fallback: false });
		});

		test("AC-2: a file of at most 256KB keeps its first-line model_change", () => {
			const body =
				modelChange("anthropic/claude-opus-5-5", false) + thinking("high") + user("y".repeat(1000)).repeat(200);
			expect(body.length).toBeLessThanOrEqual(TAIL_BYTES);
			expect(body.length).toBeGreaterThan(64 * 1024);
			session("mid.jsonl", body);
			expect(read(origin())).toEqual({ model: "anthropic/claude-opus-5-5", thinking: "high", fallback: false });
		});

		test("AC-2: the origin's own model and thinking win when not on a fallback", () => {
			session("a.jsonl", BASE);
			expect(read(origin({ model: "zai/glm-5.3", thinking: "low" }))).toEqual({
				model: "zai/glm-5.3",
				thinking: "low",
				fallback: false,
			});
			session("b.jsonl", BASE + modelChange("inferhub/cb/deepseek-v4.1-flash", true, "fallback"));
			utimesSync(join(dir, "b.jsonl"), new Date(), new Date(Date.now() + 60_000));
			expect(read(origin({ model: "zai/glm-5.3", thinking: "low" }))).toEqual({
				model: "anthropic/claude-opus-5-5",
				thinking: "high",
				fallback: true,
			});
		});

		test("AC-2: session_file is preferred over the newest file of session_dir; sub-agent directories are not read", () => {
			const own = session("own.jsonl", BASE);
			session("newer.jsonl", modelChange("zai/glm-5.3", false));
			utimesSync(join(dir, "newer.jsonl"), new Date(), new Date(Date.now() + 60_000));
			mkdirSync(join(dir, "newer"));
			writeFileSync(join(dir, "newer", "sub.jsonl"), assistant("openai", "gpt-sub"));
			expect(read(origin({ sessionFile: own }))?.model).toBe("anthropic/claude-opus-5-5");
			expect(read(origin())?.model).toBe("zai/glm-5.3");
		});

		test("AC-2: broken lines, a missing file and an empty directory are undefined without a throw", () => {
			expect(read(origin())).toBeUndefined();
			expect(read(origin({ sessionDir: join(dir, "absent"), sessionFile: join(dir, "absent.jsonl") }))).toBeUndefined();
			session("broken.jsonl", '{"type":"model_change","model":\n{not json\n');
			expect(read(origin())).toBeUndefined();
		});

		test("AC-2: the same (path, size, mtime) is not read again; a change is", () => {
			let reads = 0;
			const counting: ChunkReader = (file, offset, length) => {
				reads += 1;
				return readFileSync(file)
					.subarray(offset, offset + length)
					.toString("utf8");
			};
			const read = createSessionModelReader(counting);
			const file = session("a.jsonl", BASE);
			const first = read(origin());
			expect(read(origin())).toEqual(first);
			expect(reads).toBe(1);
			writeFileSync(file, BASE + modelChange("zai/glm-5.3", true, "fallback"));
			expect(read(origin())?.fallback).toBe(true);
			expect(reads).toBe(2);
		});
	});
});
