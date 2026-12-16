import { describe, expect, test } from "bun:test";
import { guardedPrompt } from "../src/core/turn-prompt-guard";

const MARKER = "[현재 요청]";
const BLOCKS = ["[참고 맥락]\n이전 대화 요약"];

describe("guardedPrompt slash commands", () => {
	test("a lifted skill or plain omp command stays the raw text, first in the prompt", () => {
		for (const text of ["/skill:herdr 작업 실행", "/jevify 점검", "  /skill:herdr 앞 공백"]) {
			expect(guardedPrompt(BLOCKS, text, true, MARKER)).toBe(text);
		}
	});

	test("a Superstack lift target keeps the workflow line, the blocks and the marker", () => {
		const text = "/ulw-plan 작업";
		const prompt = guardedPrompt(BLOCKS, text, true, MARKER);
		expect(prompt).not.toBe(text);
		expect(prompt.startsWith("/")).toBe(false);
		expect(prompt).toContain("[참고 맥락]");
		expect(prompt.endsWith(`${MARKER}\n${text}`)).toBe(true);
	});

	test("a steer (no lift) keeps its context blocks even when it starts with a slash", () => {
		const text = "/skill:herdr 작업 실행";
		const prompt = guardedPrompt(BLOCKS, text, false, MARKER);
		expect(prompt).toContain("[참고 맥락]");
		expect(prompt.endsWith(`${MARKER}\n${text}`)).toBe(true);
	});

	test("a lifted plain text still gets its blocks and marker", () => {
		const prompt = guardedPrompt(BLOCKS, "그냥 질문", true, MARKER);
		expect(prompt).toContain("[참고 맥락]");
		expect(prompt.endsWith(`${MARKER}\n그냥 질문`)).toBe(true);
	});
});
