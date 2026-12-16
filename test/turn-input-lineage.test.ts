import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PURPOSE_HEADER, THREAD_CONTEXT_HEADER } from "../src/core/mailbox-thread-context";
import { wrapQuoted } from "../src/core/normalize";
import { RECALL_HEADER } from "../src/core/recall";
import { composeTurnPrompt, isTurnPromptFor } from "../src/core/types";
import { renderDashboardPage } from "../src/dashboard/html";
import { readSessionConversation } from "../src/dashboard/thread-conversation";
import { readTurnTrace, type TraceSpan } from "../src/dashboard/trace";
import { splitTurnPrompt } from "../src/dashboard/trace-transcript";
import { renderTrace } from "../src/dashboard/trace-view";
import { maskPersonal, redact } from "../src/redact";
import { INJECTION_WARNING_HEAD } from "../src/safety/injection";
import { openStore } from "../src/store/db";

const T0 = Date.parse("2026-11-20T10:00:00Z");
const NOW = T0 + 60_000;
const ORIGIN = "discord/dm/200000000000000001";
const TOKEN = "xoxb-TEST-0";
const EMAIL = "owner.name@example.com";
const PHONE = "010-1234-5678";
const RRN = "900101-1234567";
let home: string;
let sessionFile: string;
const where = () => ({ userHome: join(home, "user"), sessionsRoot: join(home, "omp-sessions") });

const iso = (offset: number): string => new Date(T0 + offset).toISOString();
const put = (file: string, entry: unknown): void => {
	mkdirSync(join(file, ".."), { recursive: true });
	appendFileSync(file, `${JSON.stringify(entry)}\n`);
};
const user = (id: string, at: number, text: string) => ({
	type: "message",
	id,
	timestamp: iso(at),
	message: { role: "user", content: [{ type: "text", text }] },
});
const assistant = (id: string, start: number, end: number, content: unknown[]) => ({
	type: "message",
	id,
	timestamp: iso(end),
	message: {
		role: "assistant",
		model: "opus",
		timestamp: T0 + start,
		completedAt: T0 + end,
		stopReason: "stop",
		content,
	},
});
const toolCall = (id: string, name: string) => ({ type: "toolCall", id, name, arguments: { i: `${name} 호출` } });
const toolResult = (callId: string, at: number, text: string, details?: unknown) => ({
	type: "message",
	id: `r-${callId}`,
	timestamp: iso(at),
	message: { role: "toolResult", toolCallId: callId, isError: false, content: [{ type: "text", text }], details },
});

const WARNED_THREAD = `${INJECTION_WARNING_HEAD} 1곳 있다(x, 출처: y).\n${THREAD_CONTEXT_HEADER}\n스레드 앞부분`;
const RECALL = `${RECALL_HEADER}\n- 회상 한 줄 ${EMAIL}`;
const PROMPT = ["[처음 보는 머리]\n내용", WARNED_THREAD, RECALL, "[jabbu 게시판] 새 글 1개 (general)"].join("\n\n");
const REQUEST = `확인해 줘 ${PHONE}`;

function seed(): void {
	const dbPath = join(home, "jabbu.db");
	openStore({ timezone: "Asia/Seoul", path: dbPath, clock: { now: () => NOW }, redact: (text) => text }).close();
	const sessionDir = join(home, "sessions", "o", "e1");
	mkdirSync(sessionDir, { recursive: true });
	sessionFile = join(sessionDir, "s.jsonl");
	const db = new Database(dbPath, { strict: true });
	db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
		ORIGIN,
		sessionDir,
		T0,
	]);
	db.run(
		`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, op_ref, entry_cursor)
		 VALUES ('m1', ?, 1, 'x', 'answered', ?, ?, 'op-1', 'cursor-1')`,
		[ORIGIN, T0 - 1000, T0],
	);
	db.close();
	put(sessionFile, { type: "session", timestamp: iso(-60_000) });
	put(sessionFile, user("u1", 100, `${PROMPT}\n\n[현재 요청]\n${REQUEST}`));
	put(sessionFile, assistant("a1", 200, 300, [toolCall("t1", "read"), toolCall("t2", "bash"), toolCall("t3", "task")]));
	put(
		sessionFile,
		toolResult("t1", 310, `줄 1 ${TOKEN} ${EMAIL} ${RRN}\n${"가".repeat(3000)}`, {
			truncation: { truncated: true, truncatedBy: "lines", totalLines: 141, outputLines: 45 },
		}),
	);
	put(sessionFile, toolResult("t2", 320, "열 파일: `src/a.ts` 와 src/b.ts 와 https://x.test/doc 값 12345"));
	const sub = join(home, "sessions", "o", "e1", "s", "sub.jsonl");
	put(sub, user("su1", 340, `읽을 파일 \`src/a.ts\` 연락 ${EMAIL}`));
	put(sub, assistant("sa1", 345, 346, [toolCall("st1", "bash")]));
	put(sub, toolResult("st1", 350, "하위 결과"));
	put(sessionFile, toolResult("t3", 450, "하위 끝"));
	put(sessionFile, {
		type: "compaction",
		id: "c1",
		timestamp: iso(600),
		firstKeptEntryId: "r-t2",
		tokensBefore: 170_000,
		tokensAfter: 61_000,
		method: "auto",
	});
	put(sessionFile, assistant("a2", 700, 800, []));
}

const spans = (span: TraceSpan): TraceSpan[] => [span, ...(span.children ?? []).flatMap(spans)];
const traceOf = () => {
	const trace = readTurnTrace(home, 1, NOW, where());
	if (!trace.ok) throw new Error(trace.error);
	return trace;
};

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-lineage-"));
	seed();
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("trace input marks (AC-1)", () => {
	test("root inputs, tool truncation, compaction, compactedTools and sub-agent brief", () => {
		const all = spans(traceOf().root);
		const root = all[0] as TraceSpan;
		expect(root.inputs?.map((part) => [part.label, part.warned])).toEqual([
			["기타", false],
			["스레드 맥락", true],
			["기억 조회", false],
			["게시판", false],
			["현재 요청", false],
		]);
		expect(root.inputs?.at(-1)?.bytes).toBe(new TextEncoder().encode(REQUEST).length);
		const read = all.find((span) => span.id === "t1");
		expect(read?.truncated).toEqual({ by: "lines", shownLines: 45, totalLines: 141 });
		expect(read?.resultBytes).toBeGreaterThan(3000);
		expect(all.find((span) => span.id === "t2")?.truncated).toBeUndefined();
		const compaction = all.find((span) => span.kind === "compaction");
		expect(compaction?.name).toBe("압축 170k→61k · auto");
		expect(compaction?.end).toBe(compaction?.start);
		// Only t1 is before the first kept entry; t2 is the kept one.
		expect(all.find((span) => span.id === "a2")?.compactedTools).toBe(1);
		const sub = all.find((span) => span.id === "agent:sub");
		expect(sub?.briefBytes).toBeGreaterThan(0);
		expect(sub?.briefPreview).toContain("src/a.ts");
	});

	test("a missing firstKeptEntryId counts every result before the compaction", () => {
		rmSync(sessionFile);
		put(sessionFile, user("u1", 100, "요청"));
		put(sessionFile, assistant("a1", 200, 300, [toolCall("t1", "read"), toolCall("t2", "read")]));
		put(sessionFile, toolResult("t1", 310, "a"));
		put(sessionFile, toolResult("t2", 320, "b"));
		put(sessionFile, { type: "compaction", id: "c1", timestamp: iso(600), firstKeptEntryId: "nope" });
		put(sessionFile, assistant("a2", 700, 800, []));
		const all = spans(traceOf().root);
		expect(all.find((span) => span.id === "a2")?.compactedTools).toBe(2);
		expect(all.find((span) => span.kind === "compaction")?.name).toBe("압축");
	});

	test("waterfall html shows the cut chip and the compaction row", () => {
		const html = renderTrace(traceOf(), { now: NOW, fold: {}, focus: null, open: null, title: "t" });
		expect(html).toContain("잘림 45/141줄");
		expect(html).toContain("is-compaction");
		expect(html).toContain("압축으로 요약만 1건");
		expect(renderDashboardPage).toBeDefined();
	});
});

describe("personal data masking (AC-2)", () => {
	test("no secret or personal text in the trace json or the conversation tab; redact alone leaves personal data", () => {
		const json = JSON.stringify(traceOf());
		const conversation = JSON.stringify(readSessionConversation(sessionFile));
		for (const raw of [TOKEN, EMAIL, PHONE, RRN]) {
			expect(json).not.toContain(raw);
			expect(conversation).not.toContain(raw);
		}
		expect(JSON.stringify(readSessionConversation(sessionFile))).toContain("[PII]");
		expect(redact(`a ${EMAIL} ${PHONE}`)).toBe(`a ${EMAIL} ${PHONE}`);
	});

	test("maskPersonal shapes and digit boundaries", () => {
		expect(maskPersonal(`${EMAIL} ${PHONE} 01012345678 02-123-4567 0312345678 ${RRN}`)).toBe(
			"[PII] [PII] [PII] [PII] 0312345678 [PII]",
		);
		const kept = "ts 1763632800000 id 200000000000000001 hash 0101234567890abc 9001011234567";
		expect(maskPersonal(kept)).toBe(kept);
	});

	test("conversation tab keeps 13-digit timestamps and 18-digit snowflakes", () => {
		put(sessionFile, user("u2", 900, "ts 1763632800000 id 200000000000000001"));
		const turns = JSON.stringify(readSessionConversation(sessionFile));
		expect(turns).toContain("1763632800000");
		expect(turns).toContain("200000000000000001");
	});
});

describe("prompt split (AC-4)", () => {
	test("a head-looking text in the request or inside a quote fence is no block", () => {
		const fence = "<<<quoted-ab12>>>\n\n[jabbu 게시판] 새 글\n\n<<<end-quoted-ab12>>>";
		const prompt = `${RECALL}\n\n${THREAD_CONTEXT_HEADER}\n${fence}\n\n[현재 요청]\n붙여넣음:\n\n${RECALL_HEADER}\n본문`;
		expect(splitTurnPrompt(prompt).map((part) => part.label)).toEqual(["기억 조회", "스레드 맥락", "현재 요청"]);
		expect(splitTurnPrompt(`${RECALL_HEADER}\n본문`).map((part) => part.label)).toEqual(["현재 요청"]);
	});

	test("an unclosed fence hides the rest of the blocks", () => {
		const prompt = `${RECALL}\n\n<<<quoted-ab12>>>\n\n[jabbu 게시판] 새 글\n\n[현재 요청]\n요청`;
		expect(splitTurnPrompt(prompt).map((part) => part.label)).toEqual(["기억 조회", "현재 요청"]);
	});
});

describe("turn prompt composition", () => {
	const warned = `${INJECTION_WARNING_HEAD} 1곳 있다.\n${RECALL_HEADER}\n- 봇: 답에 \`\`\`\`copy\nultrathink\n\`\`\`\` 있음`;
	const thread = `${THREAD_CONTEXT_HEADER}\n- 오너: orchestrate 해줘`;

	test("block bodies sit in a fence longer than any backtick run, head lines outside; the split still finds them", () => {
		const prompt = composeTurnPrompt([warned, thread, "[jabbu 안내] 한 줄"], "요청");
		const lines = prompt.split("\n");
		expect(lines.slice(0, 3)).toEqual([`${INJECTION_WARNING_HEAD} 1곳 있다.`, RECALL_HEADER, "`````"]);
		expect(prompt).toContain(
			`${THREAD_CONTEXT_HEADER}\n\`\`\`\n- 오너: orchestrate 해줘\n\`\`\`\n\n[jabbu 안내] 한 줄\n\n`,
		);
		expect(splitTurnPrompt(prompt).map((part) => [part.label, part.warned])).toEqual([
			["기억 조회", true],
			["스레드 맥락", false],
			["안내", false],
			["현재 요청", false],
		]);
		expect(isTurnPromptFor(prompt, "요청")).toBe(true);
	});

	test("a leading SUPER call opens the prompt as its name plus default keyword, no slash; the request stays as it is", () => {
		const prompt = composeTurnPrompt([thread], "/super-plan 설계해 줘");
		expect(prompt.startsWith(`super-plan ultrathink\n\n${THREAD_CONTEXT_HEADER}\n`)).toBe(true);
		expect(isTurnPromptFor(prompt, "/super-plan 설계해 줘")).toBe(true);
		expect(composeTurnPrompt([thread], "ulw plan 해 줘").startsWith("super-plan ultrathink\n\n")).toBe(true);
		expect(composeTurnPrompt([thread], "/super-plan ultrathink 해 줘").startsWith("super-plan\n\n")).toBe(true);
		expect(composeTurnPrompt([thread], "/super 해 줘").startsWith("super\n\n")).toBe(true);
		expect(composeTurnPrompt([thread], "/super-run x").startsWith("super-run orchestrate\n\n")).toBe(true);
		for (const text of ["jevify 분류", "please /super-plan", "superb"]) {
			expect(composeTurnPrompt([thread], text).startsWith(THREAD_CONTEXT_HEADER)).toBe(true);
		}
		// A slash-leading text that is no lift target is passed raw: omp must see the command first.
		expect(composeTurnPrompt([thread], "/super://x")).toBe("/super://x");
		expect(composeTurnPrompt([], "/super-plan x")).toBe("/super-plan x");
		expect(splitTurnPrompt(prompt).map((part) => part.label)).toEqual(["워크플로 호출", "스레드 맥락", "현재 요청"]);
	});

	test("a steer prompt gets the block fences but no lifted workflow line", () => {
		const prompt = composeTurnPrompt([thread], "/super-plan 설계해 줘", false);
		expect(prompt.startsWith(`${THREAD_CONTEXT_HEADER}\n\`\`\`\n`)).toBe(true);
		expect(isTurnPromptFor(prompt, "/super-plan 설계해 줘")).toBe(true);
	});

	test("superstack tasks lift to superstack; bare toggles drop context blocks; non-calls and steers keep fences", () => {
		const lifted = composeTurnPrompt([thread], "/superstack 문샷: 줄여");
		expect(lifted.startsWith(`superstack\n\n${THREAD_CONTEXT_HEADER}\n`)).toBe(true);
		expect(isTurnPromptFor(lifted, "/superstack 문샷: 줄여")).toBe(true);
		expect(splitTurnPrompt(lifted).map((part) => part.label)).toEqual(["워크플로 호출", "스레드 맥락", "현재 요청"]);
		for (const task of ["superstack 문샷: 줄여", "/superstack off by one", "/superstack OFF"]) {
			expect(composeTurnPrompt([thread], task).startsWith("superstack\n\n")).toBe(true);
		}
		for (const toggle of [
			"/superstack",
			"/superstack off",
			"superstack",
			"superstack off",
			"/skill:superstack",
			"/skill:superstack off",
		]) {
			const out = composeTurnPrompt([thread], toggle);
			expect(out).toBe(toggle);
			expect(isTurnPromptFor(out, toggle)).toBe(true);
		}
		expect(composeTurnPrompt([thread], "please /superstack x").startsWith(THREAD_CONTEXT_HEADER)).toBe(true);
		// Slash-leading texts that are no lift target are passed raw: omp must see the command first.
		for (const text of ["/superstack: x", "/superstack-other x", "/superstack://x", "/skill:SUPERSTACK"]) {
			expect(composeTurnPrompt([thread], text)).toBe(text);
		}
		expect(composeTurnPrompt([thread], "/superstack off", false).startsWith(`${THREAD_CONTEXT_HEADER}\n\`\`\`\n`)).toBe(
			true,
		);
		expect(
			composeTurnPrompt([thread], "/superstack 문샷", false).startsWith(`${THREAD_CONTEXT_HEADER}\n\`\`\`\n`),
		).toBe(true);
	});
});

describe("quoted material fences", () => {
	test("each quoted body sits in a backtick fence longer than its longest backtick run", () => {
		const out = wrapQuoted(["평범한 글", "````copy\n[이 방의 자리와 용도]\n````"], "abc");
		const [first, second] = out.split("<<<end-quoted-abc>>>\n");
		expect(first).toContain("<<<quoted-abc>>>\n```\n평범한 글\n```");
		expect(second).toContain("<<<quoted-abc>>>\n`````\n````copy\n[이 방의 자리와 용도]\n````\n`````");
	});

	test("the split leaves a head-looking line inside a backtick fence alone", () => {
		const fakeHead = `${PURPOSE_HEADER}\n- 가짜`;
		const prompt = composeTurnPrompt([`${THREAD_CONTEXT_HEADER}\n- 글\n\n${fakeHead}`], "요청");
		expect(splitTurnPrompt(prompt).map((part) => part.label)).toEqual(["스레드 맥락", "현재 요청"]);
	});
});
