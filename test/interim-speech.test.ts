import { describe, expect, test } from "bun:test";
import { interimOf } from "../src/omp/answers";
import { isProceduralInterim } from "../src/omp/interim-speech";

/** `wait` 호출이 붙은 진행 중 메시지(`interimOf`의 `waitNote` 입력 모양). */
const waitMessage = (text: string): unknown => ({
	role: "assistant",
	stopReason: "toolUse",
	content: [
		{ type: "text", text },
		{ type: "toolCall", name: "wait" },
	],
});
/** `ask` 호출이 붙은 진행 중 메시지. */
const askMessage = (text: string): unknown => ({
	role: "assistant",
	stopReason: "toolUse",
	content: [
		{ type: "text", text },
		{ type: "toolCall", name: "ask" },
	],
});

describe("isProceduralInterim", () => {
	test("한국어 순수 절차 중계는 true", () => {
		expect(isProceduralInterim("채널이랑 직전 지시를 더 볼게요")).toBe(true);
		expect(isProceduralInterim("로그부터 확인하겠습니다")).toBe(true);
		expect(isProceduralInterim("설정 파일을 살펴보겠습니다")).toBe(true);
		expect(isProceduralInterim("최근 세션 로그를 조회 중입니다")).toBe(true);
		expect(isProceduralInterim("지금 채널 로그를 읽고 있어요")).toBe(true);
		expect(isProceduralInterim("이제 원인 후보를 볼까")).toBe(true);
		expect(isProceduralInterim("server.ts 파일을 다시 볼게요")).toBe(true);
	});

	test("영어 순수 절차 중계는 true", () => {
		expect(isProceduralInterim("Let me check the logs.")).toBe(true);
		expect(isProceduralInterim("I'll look into the config next.")).toBe(true);
		expect(isProceduralInterim("First, I'll read the driver code.")).toBe(true);
		expect(isProceduralInterim("Now checking the failing lane.")).toBe(true);
		expect(isProceduralInterim("I'm going to inspect the manager state.")).toBe(true);
	});

	test("빈 문자열과 공백만 있는 문자열은 true", () => {
		expect(isProceduralInterim("")).toBe(true);
		expect(isProceduralInterim("   \n\t ")).toBe(true);
	});

	test("발견·결과 보고는 false(그대로 통과)", () => {
		expect(isProceduralInterim("로그에 500이 3분마다 찍혀요")).toBe(false);
		expect(isProceduralInterim("로그에서 500 에러를 발견했습니다")).toBe(false);
		expect(isProceduralInterim("로그를 볼게요… 원인도 찾았습니다")).toBe(false);
		expect(isProceduralInterim("Found the cause: the token expired.")).toBe(false);
	});

	test("절차와 발견이 섞인 문장은 false", () => {
		expect(isProceduralInterim("로그를 봤더니 500이 있어서 원인을 다시 볼게요")).toBe(false);
		expect(isProceduralInterim("설정에 문제가 있는데 다시 확인해 볼게요")).toBe(false);
		expect(isProceduralInterim("쿼터가 곧 소진됩니다. 다음 턴에 다시 확인할게요")).toBe(false);
		expect(isProceduralInterim("로그를 볼게요. Found the cause: token expired.")).toBe(false);
	});

	test("질문과 평가 구문은 false", () => {
		expect(isProceduralInterim("몇 시 로그부터 볼까요?")).toBe(false);
		expect(isProceduralInterim("살펴보니 괜찮네요")).toBe(false);
		expect(isProceduralInterim("Looking good so far")).toBe(false);
		expect(isProceduralInterim("The config looks wrong. I'll check again.")).toBe(false);
		expect(isProceduralInterim("Was the deploy green? Checking.")).toBe(false);
		expect(isProceduralInterim("Let me know if you need anything else")).toBe(false);
		expect(isProceduralInterim("Next, the failing test is in driver.ts.")).toBe(false);
	});
});

describe("interimOf suppresses only procedural wait and ask notes", () => {
	test("wait에 붙은 순수 절차 중계는 억제된다", () => {
		const note = "채널 로그와 직전 지시를 조금 더 볼게요";
		expect(isProceduralInterim(note)).toBe(true);
		expect(interimOf(waitMessage(note))).toBeUndefined();
	});

	test("wait에 붙은 발견 보고는 그대로 waitNote로 간다", () => {
		const note = "로그에서 500 에러 3건을 발견했습니다. 원인 후보를 좁혀 갑니다.";
		expect(isProceduralInterim(note)).toBe(false);
		expect(interimOf(waitMessage(note))).toEqual({ kind: "waitNote", text: note });
	});

	test("ask에 붙은 실질 질문은 그대로 waitNote로 간다", () => {
		const note = "어느 쪽으로 진행할까요? A는 빠르고 B는 안전합니다.";
		expect(isProceduralInterim(note)).toBe(false);
		expect(interimOf(askMessage(note))).toEqual({ kind: "waitNote", text: note });
	});

	test("ask에 붙은 순수 절차 중계는 억제된다", () => {
		const note = "선택지 비교를 위해 최근 로그를 다시 볼게요";
		expect(isProceduralInterim(note)).toBe(true);
		expect(interimOf(askMessage(note))).toBeUndefined();
	});

	test("stop 최종 답변은 절차 중계처럼 보여도 answer로 통과한다", () => {
		expect(
			interimOf({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "살펴보겠습니다" }] }),
		).toEqual({ kind: "answer", text: "살펴보겠습니다" });
	});

	test("20자 미만 메모는 내용과 무관하게 억제된다(기존 규칙 유지)", () => {
		expect(interimOf(waitMessage("500 발견"))).toBeUndefined();
	});
});
