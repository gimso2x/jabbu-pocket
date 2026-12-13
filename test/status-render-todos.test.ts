// AC-2 of the lane `omp-작업-세션-신호-중계`: the task list omp already reports in `get_state` (todoPhases) shows as
// one status line — finished/total, the running task cut to 80 chars, and no line for an empty list.
import { describe, expect, test } from "bun:test";
import { renderContextLine, renderTodoLine, TODO_CURRENT_CHARS } from "../src/daemon/status-render";
import type { OmpState } from "../src/omp/driver";
import { stateOf } from "../src/omp/rpc-helpers";
import { REDACTED } from "../src/redact";

/** A `get_state` snapshot with a two-phase task list, as omp 19.4.11 sends it. */
const STATE = {
	sessionId: "s1",
	isStreaming: false,
	isCompacting: false,
	isSettled: true,
	queuedMessageCount: 0,
	messageCount: 4,
	model: { provider: "fake", id: "alpha" },
	contextUsage: { tokens: 120_000, contextWindow: 200_000, percent: 60 },
	todoPhases: [
		{
			name: "조사",
			tasks: [
				{ content: "레인 상태 읽기", status: "completed" },
				{ content: "테스트 고치기", status: "in_progress" },
			],
		},
		{ name: "구현", tasks: [{ content: "커밋하기", status: "pending" }] },
	],
};

/** That snapshot as the driver normalises it. */
const state = (extra: Partial<OmpState> = {}): OmpState => ({ ...stateOf(STATE), ...extra });

describe("stateOf todoPhases", () => {
	test("AC-2: counts finished tasks across phases and keeps the running task whole", () => {
		expect(stateOf(STATE).todos).toEqual({ done: 1, total: 3, current: "테스트 고치기" });
	});

	test("AC-2: a list with nothing running carries no current task; a list holding no task is absent", () => {
		const done = stateOf({ ...STATE, todoPhases: [{ name: "p", tasks: [{ content: "끝", status: "completed" }] }] });
		expect(done.todos).toEqual({ done: 1, total: 1 });
		expect(stateOf({ ...STATE, todoPhases: [] }).todos).toBeUndefined();
		expect(stateOf({ ...STATE, todoPhases: [{ name: "빈 단계", tasks: [] }] }).todos).toBeUndefined();
		expect(stateOf({ ...STATE, todoPhases: undefined }).todos).toBeUndefined();
	});

	test("AC-2: malformed phases and tasks are skipped, never counted", () => {
		const mixed = stateOf({
			...STATE,
			todoPhases: [null, 7, { tasks: "nope" }, { tasks: [{ content: 3 }, { content: "진짜", status: "in_progress" }] }],
		});
		expect(mixed.todos).toEqual({ done: 0, total: 1, current: "진짜" });
	});
});

describe("renderTodoLine", () => {
	test("AC-2: one line with finished/total, its percentage and the running task", () => {
		expect(renderTodoLine(state())).toBe("📋 할 일 1/3 (33%) · 현재 테스트 고치기");
	});

	test("AC-2: the running task is cut at 80 chars and masked", () => {
		const long = `${"가".repeat(120)} xoxb-TEST-0`;
		const line = renderTodoLine(state({ todos: { done: 0, total: 1, current: long } }));
		expect(TODO_CURRENT_CHARS).toBe(80);
		expect(line).toBe(`📋 할 일 0/1 (0%) · 현재 ${"가".repeat(80)}`);
	});

	test("keeps a whole emoji at the limit and drops it when it straddles the limit", () => {
		const prefix = "📋 할 일 0/1 (0%) · 현재 ";
		for (const n of [78, 79]) {
			const label = "가".repeat(n);
			const current = `${label}🙂 확인`;
			expect(renderTodoLine(state({ todos: { done: 0, total: 1, current } }))).toBe(
				`${prefix}${label}${n === 78 ? "🙂" : ""}`,
			);
		}
	});

	test("AC-2: nothing running reads unknown; an empty list adds no line at all", () => {
		expect(renderTodoLine(state({ todos: { done: 2, total: 2 } }))).toBe("📋 할 일 2/2 (100%) · 현재 unknown");
		expect(renderTodoLine(state({ todos: { done: 0, total: 0 } }))).toBe("");
		expect(renderTodoLine(state({ todos: undefined }))).toBe("");
		expect(renderTodoLine("idle")).toBe("");
		expect(renderTodoLine("unknown")).toBe("");
	});

	test("AC-2: the status context line carries the task line under it, and stays one line without tasks", () => {
		expect(renderContextLine(state())).toBe(
			"이 대화 컨텍스트: 120k / 200k (60%) · 모델 fake/alpha\n📋 할 일 1/3 (33%) · 현재 테스트 고치기",
		);
		expect(renderContextLine(state({ todos: undefined }))).toBe(
			"이 대화 컨텍스트: 120k / 200k (60%) · 모델 fake/alpha",
		);
		expect(renderContextLine("idle")).toBe("이 대화 컨텍스트: 세션 쉬는 중(다음 메시지 때 다시 읽음)");
	});

	test("AC-2: a masked task never leaks the secret the model put in it", () => {
		expect(renderContextLine(state({ todos: { done: 0, total: 1, current: "xoxb-TEST-0 확인" } }))).toBe(
			`이 대화 컨텍스트: 120k / 200k (60%) · 모델 fake/alpha\n📋 할 일 0/1 (0%) · 현재 ${REDACTED} 확인`,
		);
	});
});
