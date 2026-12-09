import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAgyConversation } from "../src/dashboard/agy-conversation";
import { readSessionConversation } from "../src/dashboard/thread-conversation";
import { readSessionTrace } from "../src/dashboard/trace";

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
	message: { role: "assistant", model: "opus", timestamp: T0 + at, completedAt: T0 + at, stopReason: "stop", content },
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
	dir = mkdtempSync(join(tmpdir(), "jabbu-tail-reads-"));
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

	test("readAgyConversation pages 60 turns from the tail", () => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-tail-reads-"));
		const file = join(dir, "transcript.jsonl");
		const lines: string[] = [];
		let step = 0;
		for (let n = 1; n <= 60; n += 1) {
			lines.push(
				JSON.stringify({
					step_index: step++,
					type: "USER_INPUT",
					status: "DONE",
					created_at: iso(n * 1000),
					content: `<USER_REQUEST>질문 ${n} ${PAD}</USER_REQUEST>`,
				}),
			);
			lines.push(
				JSON.stringify({
					step_index: step++,
					type: "PLANNER_RESPONSE",
					status: "DONE",
					created_at: iso(n * 1000 + 10),
					content: `답 ${n}`,
				}),
			);
		}
		writeFileSync(file, lines.join("\n"));
		const first = readAgyConversation(file);
		expect(agyUserTexts(first)).toEqual(Array.from({ length: 20 }, (_, i) => `질문 ${i + 41}`));
		expect(first.cursor).toBe("s80");
		const rest = readAgyConversation(file, first.cursor);
		expect(agyUserTexts(rest)).toEqual(Array.from({ length: 20 }, (_, i) => `질문 ${i + 21}`));
	});

	test("readSessionTrace traces only the last turn of a large session", () => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-tail-reads-"));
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
			dir = mkdtempSync(join(tmpdir(), "jabbu-tail-reads-"));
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
		rmSync(dir, { recursive: true, force: true });
		dir = "";
		expect(afterOf(build(true))?.compactedTools).toBeUndefined();
	});

	test("a tool result cut at 4000 units inside an emoji keeps no lone surrogate (r65 fresh-owner-code F4)", () => {
		const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
		dir = mkdtempSync(join(tmpdir(), "jabbu-tail-reads-"));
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
		dir = mkdtempSync(join(tmpdir(), "jabbu-tail-reads-"));
		expect(readSessionTrace(join(dir, "gone.jsonl"), T0 + 1000, false)).toEqual({
			ok: false,
			error: "no_session",
		});
	});
});
