import { describe, expect, test } from "bun:test";
import { interimOf, turnAnswerParts } from "../src/omp/answers";
import type { OmpEntry } from "../src/omp/driver";
import { stripToolCallMarkup } from "../src/omp/tool-markup";

// Bodies a gateway handed back as text instead of structured tool calls (jabbu.db deliveries 5023, 5034, 5061).
const FULLWIDTH_NO_END =
	'Check passes on the merged tree. Running the conflicted files\' tests.\n<｜tool▁calls__begin｜>bash{"command":"bun test test/reload.test.ts","i":"Testing conflicted files","timeout":900}';
const STRAY_END_FIRST =
	'<|tool▁call▁end|><|tool▁call▁begin|>bash<|tool▁sep|>{"command":"ls doc/","i":"Locating owner rules doc"}\n\n<|tool▁call▁end|><|tool▁calls▁end|>';
const TWO_CALLS =
	'<|tool▁call▁begin|>bash<|tool▁sep|>{"command":"git status","i":"Checking worktree"}\n\n<|tool▁call▁begin|>read<|tool▁sep|>{"path":"doc/plans/a.md","i":"Reading spec"}\n\n<|tool▁call▁end|>';
const DSML =
	'먼저 상태를 봅니다.\n<｜DSML｜tool_calls>\n<｜DSML｜invoke name="bash">\n<｜DSML｜parameter name="command" string="true">git status</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>';

describe("stripToolCallMarkup", () => {
	test("keeps the prose before a call that has no closing token and drops the rest", () => {
		expect(stripToolCallMarkup(FULLWIDTH_NO_END)).toBe(
			"Check passes on the merged tree. Running the conflicted files' tests.",
		);
	});

	test("a message that is only calls (stray closing token first, several calls) becomes empty", () => {
		expect(stripToolCallMarkup(STRAY_END_FIRST)).toBe("");
		expect(stripToolCallMarkup(TWO_CALLS)).toBe("");
	});

	test("DSML envelopes are cut the same way", () => {
		expect(stripToolCallMarkup(DSML)).toBe("먼저 상태를 봅니다.");
	});

	test("prose after the closing token stays", () => {
		const text = `앞 문장.\n<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>bash<｜tool▁sep｜>{}<｜tool▁call▁end｜><｜tool▁calls▁end｜>\n뒷 문장.`;
		expect(stripToolCallMarkup(text)).toBe("앞 문장.\n\n뒷 문장.");
	});

	test("a command+i JSON trailing prose on the same line is reported as mixed, never cut", () => {
		const kinds: string[] = [];
		const text = '결과: {"command":"bun test","i":1}';
		expect(stripToolCallMarkup(text, ({ kind }) => kinds.push(kind))).toBe(text);
		expect(kinds).toEqual(["mixed"]);
	});

	test("an orphan-cut body whose trailing JSON survives is reported as mixed", () => {
		const kinds: string[] = [];
		const text =
			'tool{"command":"x","i":1}<｜tool▁calls▁end｜> tool{"command":"y","i":2}<｜tool▁calls▁end｜> tail {"command":"z","i":3}';
		expect(stripToolCallMarkup(text, ({ kind }) => kinds.push(kind))).toBe('tail {"command":"z","i":3}');
		expect(kinds).toEqual(["mixed"]);
	});

	test("a trailing __parseError object is mixed, but plain JSON and command-alone are not leaks", () => {
		const kinds = (text: string): string[] => {
			const found: string[] = [];
			stripToolCallMarkup(text, ({ kind }) => found.push(kind));
			return found;
		};
		expect(kinds('결과: {"__parseError":"bad"}')).toEqual(["mixed"]);
		expect(kinds('결과: {"a": 1}')).toEqual([]);
		expect(kinds('결과: {"command":"ls"}')).toEqual([]);
	});

	test("text without tokens is returned unchanged, untrimmed, even when it talks about tool calls", () => {
		const text = "  `tool_calls` 필드와 <tool_call> 태그 설명입니다.\n";
		expect(stripToolCallMarkup(text)).toBe(text);
	});

	test("an orphan closing token cuts its argument JSON and keeps the prose before it", () => {
		expect(stripToolCallMarkup('앞말 {"command":"ls","i":"Locating"}</|tool▁call▁end|>')).toBe("앞말");
		expect(stripToolCallMarkup("앞말<|tool▁call▁end|>")).toBe("앞말");
		expect(stripToolCallMarkup("<|tool▁call▁end|>")).toBe("");
	});

	test("several orphan closing tokens in one body are cut from the right", () => {
		const both = '가{"command":"a","i":1}</|tool▁call▁end|>나{"command":"b","i":2}</|tool▁call▁end|>';
		expect(stripToolCallMarkup(both)).toBe("가나");
	});

	test("#53: many orphan closing tokens cost one pass, not one per brace", () => {
		const braces = "{".repeat(5_000);
		const nasty = braces + "</|tool▁call▁end|>".repeat(1_000);
		const t0 = performance.now();
		expect(stripToolCallMarkup(nasty)).toBe(braces);
		expect(performance.now() - t0).toBeLessThan(200);
	});
});

describe("answers drop leaked tool-call markup", () => {
	const assistant = (text: string): OmpEntry => ({
		id: "e",
		type: "message",
		message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
	});

	test("turnAnswerParts keeps the prose and skips a markup-only message", () => {
		expect(turnAnswerParts([assistant(FULLWIDTH_NO_END), assistant(TWO_CALLS)])).toEqual([
			"Check passes on the merged tree. Running the conflicted files' tests.",
		]);
	});

	test("interimOf has no answer for a markup-only message", () => {
		expect(interimOf({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: TWO_CALLS }] })).toBe(
			undefined,
		);
	});
});
