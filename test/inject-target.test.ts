import { describe, expect, test } from "bun:test";
import { composeTurnPrompt } from "../src/core/types";
import { INJECT_TARGET_HEAD, injectTargetLine } from "../src/safety/inject-target";

const CHANNEL = "discord/ch/300000000000000001";
const THREAD = "400000000000000001";

describe("injectTargetLine", () => {
	test("a Discord thread origin names the channel and the thread", () => {
		expect(injectTargetLine(`${CHANNEL}/t/${THREAD}`, "안녕")).toBe(
			`${INJECT_TARGET_HEAD} --origin discord/ch/300000000000000001 --thread ${THREAD}`,
		);
	});

	test("a channel origin without a thread has no --thread", () => {
		expect(injectTargetLine(CHANNEL, "안녕")).toBe(`${INJECT_TARGET_HEAD} --origin discord/ch/300000000000000001`);
	});

	test("an origin that is not Discord gets no line", () => {
		expect(injectTargetLine("web/ch/w_abcdefgh1", "안녕")).toBeUndefined();
		expect(injectTargetLine("monitor/x", "안녕")).toBeUndefined();
	});

	test("a text that starts with a slash gets no line", () => {
		expect(injectTargetLine(CHANNEL, "/super-plan 해 줘")).toBeUndefined();
	});
});

describe("the line leads a turn and a steer", () => {
	const line = injectTargetLine(`${CHANNEL}/t/${THREAD}`, "질문") as string;

	test("a new turn's prompt starts with it and still ends with the request", () => {
		const prompt = composeTurnPrompt([line], "질문");
		expect(prompt.startsWith(`${line}\n\n`)).toBe(true);
		expect(prompt.endsWith("\n\n[현재 요청]\n질문")).toBe(true);
	});

	test("a steer's prompt starts with it", () => {
		expect(composeTurnPrompt([line], "질문", false).startsWith(`${line}\n\n`)).toBe(true);
	});
});
