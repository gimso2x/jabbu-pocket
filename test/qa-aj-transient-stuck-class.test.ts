import { describe, expect, test } from "bun:test";
import { classifyFailure } from "../src/core/failure-kind";
import { createStuckDetector, STUCK_LOOP_PREFIX, stuckCancelReason, TRANSIENT } from "../src/core/stuck";
import type { OmpEvent } from "../src/omp/driver";

let seq = 0;
function call(toolName: string, args: unknown, text: string, isError: boolean): OmpEvent[] {
	const toolCallId = `qa${++seq}`;
	return [
		{ type: "tool_execution_start", toolCallId, toolName, args },
		{ type: "tool_execution_end", toolCallId, toolName, result: { content: [{ type: "text", text }] }, isError },
	];
}

function hitsFor(text: string, isError: boolean, times: number): { i: number; action: string }[] {
	const detector = createStuckDetector();
	const hits: { i: number; action: string }[] = [];
	for (let i = 1; i <= times; i++) {
		for (const event of call("fetch", { url: "u" }, text, isError)) {
			const hit = detector.observe(event);
			if (hit) hits.push({ i, action: hit.action });
		}
	}
	return hits;
}

describe("TRANSIENT: HTTP 5xx context", () => {
	test("matches HTTP-context 5xx and representative phrases", () => {
		expect(TRANSIENT.test("HTTP 500 Internal Server Error")).toBe(true);
		expect(TRANSIENT.test("HTTP 529 Overloaded")).toBe(true);
		expect(TRANSIENT.test("gateway timeout 504")).toBe(true);
	});

	test("does not match bare numbers", () => {
		expect(TRANSIENT.test("processed 500 items")).toBe(false);
		expect(TRANSIENT.test("line 500")).toBe(false);
		expect(TRANSIENT.test("500ms elapsed")).toBe(false);
	});
});

describe("classifyFailure: transient vs stuck-loop", () => {
	test("HTTP 500 is transient, bare 500 count is not", () => {
		expect(classifyFailure("HTTP 500 Internal Server Error").kind).toBe("transient");
		expect(classifyFailure("processed 500 items").kind).toBe("unknown");
	});

	test("stuck-loop reasons classify as stuck_loop even when the tool name looks like a limit", () => {
		expect(classifyFailure(stuckCancelReason("quota_check", 6))).toEqual({ kind: "stuck_loop" });
		expect(classifyFailure(stuckCancelReason("rate_limit_status", 7))).toEqual({ kind: "stuck_loop" });
		expect(classifyFailure(stuckCancelReason("timeout_probe", 6))).toEqual({ kind: "stuck_loop" });
		expect(stuckCancelReason("quota_check", 6).startsWith(STUCK_LOOP_PREFIX)).toBe(true);
	});

	test("a genuine quota sentence is still provider_limit", () => {
		expect(classifyFailure("You exceeded your current quota, please check your plan and billing").kind).toBe(
			"provider_limit",
		);
	});
});

describe("stuck detector: HTTP 500 result", () => {
	test("error result with HTTP 500 doubles thresholds: steer at 6, cancel at 12", () => {
		expect(hitsFor("HTTP 500 Internal Server Error", true, 12)).toEqual([
			{ i: 6, action: "steer" },
			{ i: 12, action: "cancel" },
		]);
	});

	test("non-transient error keeps 3/6", () => {
		expect(hitsFor("permission denied", true, 6)).toEqual([
			{ i: 3, action: "steer" },
			{ i: 6, action: "cancel" },
		]);
	});
});
