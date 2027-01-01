import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelAdapter } from "../src/channel/adapter";
import { ChannelRegistry } from "../src/channel/registry";
import { classifyFailure, exitReason, formatResetHint, PROVIDER_LIMIT } from "../src/core/failure-kind";
import { ownerFailureTail, toolFreeFailureTail } from "../src/core/failure-notice";
import {
	AUTH_CODE_NUMBER,
	AUTH_CONTEXTUAL_PHRASE,
	extractResetDurationOrTime,
	HTTP_402,
	isAuthError,
	isBillingExhausted,
	SERVER_UNAVAILABLE,
} from "../src/core/failure-patterns";
import {
	isProviderLimit,
	type ProviderLimitInfo,
	type StallEscalation,
	type TurnFailureEscalation,
} from "../src/core/mailbox";
import { STUCK_LOOP_PREFIX, stuckCancelReason } from "../src/core/stuck";
import { COMMAND_TEXT } from "../src/core/types";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { notifyProviderLimit } from "../src/daemon/daemon-owner-post";
import { DaemonStore } from "../src/daemon/daemon-store";
import {
	formatGateClosedNotice,
	formatGateOpenNotice,
	formatPendingDispatchNotice,
	formatProviderLimitNotice,
	formatStallNotice,
	formatTurnEscalationNotice,
	NO_BACKUP_YET_HINT,
} from "../src/daemon/notices";
import { formatLaneOwnerAlert, ownerFailureSummary } from "../src/lanes/owner-alerts";
import { createLogger } from "../src/log";
import type { Gate } from "../src/ops/gates";
import { parseResetAtMs } from "../src/ops/quota-recovery";
import { redact } from "../src/redact";
import { makeHome, OWNER_DM } from "./helpers/bot-home";
import { cpuNow } from "./helpers/cpu-time";
import { testDaemonOptions } from "./helpers/disk";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver } from "./helpers/fake-driver";

describe("classifyFailure", () => {
	test("provider_limit: zai 429 with reset timestamp extracts kind, limitScope=quota, and resetAt", () => {
		const res = classifyFailure("429 Usage limit reached for 5 hour. Your limit will reset at 2026-11-20 12:15:02");
		expect(res).toEqual({ kind: "provider_limit", limitScope: "quota", resetAt: "2026-11-20 12:15:02" });
		expect(formatResetHint(res.resetAt ?? "")).toBe("12:15 이후");
	});

	test("provider_limit: resets in <duration> keeps '<기간> 뒤' text verbatim with quota scope", () => {
		const res = classifyFailure("Rate-limit exceeded, resets in 1h 30m");
		expect(res).toEqual({ kind: "provider_limit", limitScope: "quota", resetAt: "1h 30m 뒤" });
		expect(formatResetHint(res.resetAt ?? "")).toBe("1h 30m 뒤");
	});

	test("provider_limit: too many requests and rate-limit classify as provider_limit before transient", () => {
		for (const msg of [
			"Too Many Requests",
			"HTTP rate-limit error",
			"429 Too Many Requests",
			"usage_limit reached",
			"You exceeded your quota",
			"Limit Exhausted",
		]) {
			expect(classifyFailure(msg).kind).toBe("provider_limit");
			expect(PROVIDER_LIMIT.test(msg)).toBe(true);
			expect(isProviderLimit(msg)).toBe(true);
		}
	});

	test("provider_limit: billing/credits/402 classify as quota scope even when retry-in text appears", () => {
		for (const msg of [
			"402 Payment Required",
			"Your credit balance is too low to access the Anthropic API",
			"insufficient credits on your account",
			"429 You exceeded your current quota: insufficient_quota",
			"429 Weekly/Monthly Limit Exhausted",
			"429 Usage limit reached. resets in 15m",
			"agy rate limited (429): 쿼터 초과 (steer 1건 미전달)",
			"402 Payment Required: insufficient credits, retry in 10s",
		]) {
			expect(classifyFailure(msg)).toMatchObject({ kind: "provider_limit", limitScope: "quota" });
		}
	});

	test("provider_limit: short-window RPM/TPM/retry-in/throttling classify as rate_limited", () => {
		expect(classifyFailure("429 Rate limit reached for requests per min (RPM). Please try again in 120ms.")).toEqual({
			kind: "provider_limit",
			limitScope: "rate_limited",
			resetAt: "120ms 뒤",
		});
		expect(
			classifyFailure("429 Quota exceeded for metric per minute, model: gemini-2.5-flash. Please retry in 12s."),
		).toEqual({ kind: "provider_limit", limitScope: "rate_limited", resetAt: "12s 뒤" });
		expect(
			classifyFailure("429 rate_limit_error: tokens per min (TPM) exceeded; reduce the length of the messages"),
		).toEqual({ kind: "provider_limit", limitScope: "rate_limited" });
		expect(classifyFailure("ThrottlingException: Too many requests")).toEqual({
			kind: "provider_limit",
			limitScope: "rate_limited",
		});
	});

	test.each([
		["429 Too Many Requests retry-after: 120", "rate_limited"],
		["429 rate limit retry-after-ms=120000", "rate_limited"],
		['429 {"error":{"type":"rate_limit_error"},"retry-after":"120"}', "rate_limited"],
		["429 retry-after: 3600", "rate_limited"],
		["429 retry-after: 30 retry-after-ms=120000", "rate_limited"],
		["429 retry-after: 3601", "quota"],
		["429 retry-after: 0", "quota"],
		["429 rate limit retry-after-ms=13724000", "quota"],
		["429 retry-after-ms=13724000 retry-after=30", "quota"],
		['429 {"resets_in_seconds":"750"}', "quota"],
		["429 weekly limit reached retry-after: 120", "quota"],
		["429 weekly_limit_reached retry-after: 120", "quota"],
		["429 monthly-quota retry-after: 120", "quota"],
		["429 usage_limit_reached retry-after: 120", "quota"],
		["429 daily limit retry-after: 120", "quota"],
		["429 daily_limit_exceeded retry-after: 120", "quota"],
		['429 {"reason":"dailyLimitExceeded"} retry-after: 300', "quota"],
		["429 tokens_per_day_exceeded retry-after: 300", "quota"],
		["429 insufficient_quota retry-after: 120", "quota"],
		["429 credit balance is too low retry-after: 120", "quota"],
	] as const)("provider_limit: a numeric retry-after within an hour is a short window: %s", (reason, limitScope) => {
		expect(classifyFailure(reason)).toMatchObject({ kind: "provider_limit", limitScope });
	});

	test("provider_limit: ISO reset timestamp formats HH:MM 이후", () => {
		const res = classifyFailure("429 rate limit, resets at 2026-11-20T09:45:10Z");
		expect(res).toEqual({ kind: "provider_limit", limitScope: "quota", resetAt: "2026-11-20T09:45:10Z" });
		expect(formatResetHint(res.resetAt ?? "")).toBe("09:45 이후");
	});

	test("context_overflow: Anthropic, OpenAI, Gemini, Bedrock and gateway-relayed 502 overflow errors", () => {
		for (const msg of [
			"prompt is too long: 215000 tokens > 200000 maximum",
			"This model's maximum context length is 128000 tokens",
			"context_length_exceeded",
			"Exceeds context window size",
			"Too many tokens in input",
			"input token count (1200000) exceeds the maximum number of tokens allowed",
			"ValidationException: Input is too long for requested model",
			"Please reduce the length of the messages",
			"502 Bad Gateway: prompt is too long",
			"Error code: 400 - [BadRequestError] Input too long: model context limit 1048576 tokens exceeded",
			"Error code: 400 - This text request is too large for the model's configured input limit.",
		]) {
			expect(classifyFailure(msg)).toEqual({ kind: "context_overflow" });
		}
	});

	test("auth: provider auth failures match while innocent 401/403 numbers and prose do not", () => {
		for (const msg of [
			"401 invalid api key",
			"403 Forbidden",
			"Request failed: Unauthorized",
			"authentication_error: bad credentials",
			"invalid_api_key provided",
			"400 invalid_grant (Refresh token expired)",
			"HTTP/1.1 401",
			'{"statusCode":403}',
			"API key not valid. Please pass a valid API key.",
			"PERMISSION_DENIED: caller does not have permission",
			"UNAUTHENTICATED: missing credentials",
		]) {
			expect(classifyFailure(msg)).toEqual({ kind: "auth" });
		}
		for (const innocent of [
			"syntax error at line 401",
			"port 403 already in use",
			"issue #401 failed",
			"401 bytes written",
			"user is unauthorized to edit file.ts",
			"git hook rejected: forbidden branch name",
			"two-factor authentication guide",
			"port 403 already in use, reset after 2m",
			"issue #403 reset after 2m",
		]) {
			expect(classifyFailure(innocent)).toEqual({ kind: "unknown" });
		}
	});

	test("provider_limit: soft-throttle 403 with reset window classifies as rate_limited while auth/WAF 403 stay auth", () => {
		expect(classifyFailure("HTTP 403 (reset after 2m)")).toEqual({
			kind: "provider_limit",
			limitScope: "rate_limited",
			resetAt: "2m 뒤",
		});
		expect(classifyFailure("HTTP/1.1 403 (resets after 1h 30m)")).toEqual({
			kind: "provider_limit",
			limitScope: "rate_limited",
			resetAt: "1h 30m 뒤",
		});
		expect(classifyFailure('{"statusCode":403,"error":"reset after 90s"}')).toEqual({
			kind: "provider_limit",
			limitScope: "rate_limited",
			resetAt: "90s 뒤",
		});
		expect(classifyFailure("403 (reset after 2m)")).toEqual({
			kind: "provider_limit",
			limitScope: "rate_limited",
			resetAt: "2m 뒤",
		});
		expect(classifyFailure("HTTP 403; retry-after: 120")).toEqual({
			kind: "provider_limit",
			limitScope: "rate_limited",
			resetAt: "120s 뒤",
		});
		expect(classifyFailure("403 Forbidden; invalid_api_key; retry-after: 120")).toEqual({ kind: "auth" });
		expect(classifyFailure("HTTP 403 Cloudflare challenge; retry-after: 120")).toEqual({ kind: "auth" });
		expect(classifyFailure("HTTP 403 Forbidden, retry after 30s")).toEqual({
			kind: "provider_limit",
			limitScope: "rate_limited",
			resetAt: "30s 뒤",
		});
		expect(classifyFailure("HTTP 403 resets at 2026-12-02 15:00:00")).toEqual({
			kind: "provider_limit",
			limitScope: "rate_limited",
			resetAt: "2026-12-02 15:00:00",
		});
		expect(classifyFailure("429 Rate limit, reset after 2m")).toMatchObject({
			kind: "provider_limit",
			resetAt: "2m 뒤",
		});
		expect(classifyFailure("403 insufficient_quota (reset after 2m)")).toEqual({
			kind: "provider_limit",
			limitScope: "quota",
			resetAt: "2m 뒤",
		});
		for (const authMsg of [
			"401 Unauthorized (reset after 2m)",
			"HTTP 403 invalid_api_key (reset after 2m)",
			"HTTP 403 access_denied: reset after 2m",
			"HTTP 403 Cloudflare challenge (reset after 2m)",
			"HTTP 403 Just a moment... reset after 2m",
		]) {
			expect(classifyFailure(authMsg)).toEqual({ kind: "auth" });
		}
	});

	test("model_rejected: missing, unknown, unsupported model or parameter errors", () => {
		for (const msg of [
			"model_not_found: gpt-99",
			"The model `claude-unknown` does not exist or you do not have access to it",
			"unsupported_model: reasoning not available",
			"unsupported_parameter: temperature",
			"could not restore model anthropic/old-model",
		]) {
			expect(classifyFailure(msg)).toEqual({ kind: "model_rejected" });
		}
	});

	test("tool_history_rejected: mismatched tool call and tool result history errors", () => {
		for (const msg of [
			"400 No tool output found for function call call_abc123",
			"An assistant message with 'tool_calls' must be followed by tool messages; tool_call_ids did not have response",
			"messages.4: unexpected `tool_use_id` found in `tool_result` blocks",
		]) {
			expect(classifyFailure(msg)).toEqual({ kind: "tool_history_rejected" });
		}
	});

	test("transient: stalled OAuth refresh takeover classifies as transient even alongside invalid_grant or 401", () => {
		for (const msg of [
			"OAuth refresh for anthropic waits for a stalled refresher that may still save its token",
			"HTTP 400 invalid_grant: OAuth refresh for anthropic waits for a stalled refresher that may still save its token",
			"401 Unauthorized: OAuth refresh for openai waits for a stalled refresher that may still save its token",
		]) {
			expect(classifyFailure(msg)).toEqual({ kind: "transient" });
			expect(ownerFailureTail(msg)).toBe("다시 보내 주세요");
		}
		expect(classifyFailure("400 invalid_grant (Refresh token expired)")).toEqual({ kind: "auth" });
	});

	test("transient: socket hang up, timeouts, 500/502/503/504/529 and DEADLINE_EXCEEDED without bare 500 numbers", () => {
		for (const msg of [
			"socket hang up",
			"read ECONNRESET",
			"Request timed out after 30s",
			"502 Bad Gateway",
			"503 Service Unavailable",
			"529 overloaded_error",
			"500 Internal Server Error",
			"DEADLINE_EXCEEDED",
			"get_last_assistant_text failed: invalid get_last_assistant_text response",
			"get_last_assistant_text failed: no response to get_last_assistant_text within 5s",
			"omp stream broken: bad chunk",
			"invalid DeepSeek snapshot: malformed input at position 22049: invalid JSON",
			"websocket closed (1006)",
			"websocket closed (1001)",
			"websocket closed (1012)",
			"websocket closed (1013)",
			"websocket closed before response.completed",
			"stream closed before response.completed",
			"tunnel response was cut short",
			"tunnel closed before the response ended",
			"stream disconnected before completion",
		]) {
			expect(classifyFailure(msg)).toEqual({ kind: "transient" });
		}
		for (const innocent of [
			"completed in 500ms",
			"failed at line 500",
			"websocket closed (released)",
			"websocket closed (1000)",
		]) {
			expect(classifyFailure(innocent)).toEqual({ kind: "unknown" });
		}
	});

	test("stuck_loop: the daemon's repeat-loop reason classifies as its own kind", () => {
		expect(classifyFailure("stuck-loop: 같은 bash 호출 6번, 결과 그대로")).toEqual({ kind: "stuck_loop" });
		expect(classifyFailure("stuck-loop: 같은 quota_check 호출 6번")).toEqual({ kind: "stuck_loop" });
	});

	test("stuck_loop: a limit-looking tool name in the reason still classifies as stuck_loop, with the prefix", () => {
		for (const [tool, calls] of [
			["quota_check", 6],
			["rate_limit_status", 7],
			["timeout_probe", 6],
		] as const) {
			expect(classifyFailure(stuckCancelReason(tool, calls))).toEqual({ kind: "stuck_loop" });
		}
		expect(stuckCancelReason("quota_check", 6).startsWith(STUCK_LOOP_PREFIX)).toBe(true);
	});

	test("schema_enforcement_failed: classifies strict tool schema mismatch separately", () => {
		for (const msg of [
			"The model's output did not match a strict tool schema (schema_enforcement_failed)",
			"omp run ended with stopReason schema_enforcement_failed",
		]) {
			expect(classifyFailure(msg)).toEqual({ kind: "schema_enforcement_failed" });
		}
	});

	test("unknown: unrelated messages fall back to unknown", () => {
		for (const msg of [
			"boom",
			"omp_executable_missing",
			"error 14290",
			"port 4010 already in use",
			"무관한 오류 문장입니다",
			"",
		]) {
			expect(classifyFailure(msg)).toEqual({ kind: "unknown" });
		}
	});
});

describe("failure notices", () => {
	test("ownerFailureTail distinguishes rate_limited, quota, model_rejected, tool_history_rejected, context_overflow, and auth", () => {
		expect(ownerFailureTail("429 RPM limit exceeded, retry in 20s")).toBe(
			"일시적 요청 속도 제한입니다. 20s 뒤 다시 보내 주세요",
		);
		expect(ownerFailureTail("ThrottlingException")).toBe("일시적 요청 속도 제한입니다. 잠시 뒤 다시 보내 주세요");
		expect(ownerFailureTail("The model's output did not match a strict tool schema (schema_enforcement_failed)")).toBe(
			"모델 출력이 엄격한 도구 스키마에 맞지 않아 중단됐습니다. 요청이나 도구 인자를 단순화해 다시 보내 주세요(자동 재전송 안 함)",
		);
		expect(ownerFailureTail("402 Payment Required")).toBe(
			"공급자 한도입니다. 여유가 회복된 뒤 다시 보내거나 `!model`로 모델을 바꾸세요",
		);
		expect(ownerFailureTail("model_not_found")).toBe(
			"설정한 모델을 공급자가 거부했습니다. `!model`로 다른 모델로 바꾼 뒤 다시 보내 주세요",
		);
		expect(ownerFailureTail("No tool output found for function call call_1")).toBe(
			"세션의 도구 호출 기록이 어긋나 이어갈 수 없습니다. `!new`로 새 세션을 연 뒤 다시 보내 주세요",
		);
		expect(ownerFailureTail("HTTP 403 (reset after 2m)")).toBe("일시적 요청 속도 제한입니다. 2m 뒤 다시 보내 주세요");
	});

	test("stuck_loop: the failure notice tail, owner summary and lane alert carry the repeat-loop wording", () => {
		const reason = "stuck-loop: 같은 bash 호출 6번, 결과 그대로";
		expect(ownerFailureTail(reason)).toBe("같은 도구 호출이 반복돼 턴을 멈췄습니다. 지시를 바꿔 다시 보내 주세요");
		expect(ownerFailureSummary(reason)).toBe("같은 도구 호출이 반복돼 턴을 멈췄습니다");
		const alert = formatLaneOwnerAlert({ kind: "turn_failures", title: "작업", detail: reason });
		expect(alert).toContain("같은 도구 호출이 반복돼 턴을 멈췄습니다");
		expect(alert).not.toContain("stuck-loop:");
	});

	test("omp_silent_exit: only a no-stderr omp_exited reason classifies as silent; signal deaths and bare codes do not", () => {
		expect(classifyFailure("omp_exited code=1: no stderr, uptime 42s")).toEqual({ kind: "omp_silent_exit" });
		expect(classifyFailure("omp_exited code=1: no stderr")).toEqual({ kind: "omp_silent_exit" });
		expect(classifyFailure("omp_exited code=null by SIGKILL: no stderr, uptime 3s").kind).toBe("unknown");
		expect(classifyFailure("omp_exited code=1: Error: 429 rate limit").kind).toBe("provider_limit");
		expect(classifyFailure("omp_exited code=1").kind).toBe("unknown");
	});

	test("exitReason: empty stderr reads as no stderr with uptime, real stderr is trimmed", () => {
		for (const stderr of ["", "  \n "]) {
			const reason = exitReason("omp_exited code=1", { stderr, uptimeMs: 42_000 });
			expect(reason).toBe("omp_exited code=1: no stderr, uptime 42s");
			expect(reason.endsWith(": ")).toBe(false);
		}
		expect(exitReason("omp_exited code=1", { stderr: "", signal: "SIGTERM", uptimeMs: 42_000 })).toBe(
			"omp_exited code=1 by SIGTERM: no stderr, uptime 42s",
		);
		expect(exitReason("omp_exited code=1", { stderr: "  boom \n" })).toBe("omp_exited code=1: boom");
		expect(exitReason("omp_exited code=1", { stderr: "" })).not.toContain("uptime");
	});

	test("omp_silent_exit owner texts are dedicated, non-empty and do not echo the raw reason", () => {
		const reason = "omp_exited code=1: no stderr, uptime 4s";
		const tail = ownerFailureTail(reason);
		expect(tail).not.toBe("");
		expect(tail).not.toBe(ownerFailureTail("something unrecognized"));
		const summary = ownerFailureSummary(reason);
		expect(summary).not.toBe("");
		expect(summary).not.toBe(reason);
	});

	test("toolFreeFailureTail gives actionable guidance across all failure kinds", () => {
		expect(toolFreeFailureTail("429 RPM exceeded, try again in 15s")).toBe(
			" 일시적 요청 속도 제한입니다. 15s 뒤 다시 보내 주세요.",
		);
		expect(toolFreeFailureTail("HTTP 403 (reset after 2m)")).toBe(
			" 일시적 요청 속도 제한입니다. 2m 뒤 다시 보내 주세요.",
		);
		expect(toolFreeFailureTail("429 usage limit exhausted. resets in 15m")).toBe(
			" 공급자 한도입니다. 15m 뒤 여유가 회복된 뒤 다시 보내거나 `!model`로 모델을 바꾸세요.",
		);
		expect(toolFreeFailureTail("model_not_found")).toBe(
			" 설정한 모델을 공급자가 거부했습니다. `!model`로 다른 모델로 바꾼 뒤 다시 보내 주세요.",
		);
		expect(toolFreeFailureTail("unexpected tool_use_id found in tool_result blocks")).toBe(
			" 세션의 도구 호출 기록이 어긋나 이어갈 수 없습니다. `!new`로 새 세션을 연 뒤 다시 보내 주세요.",
		);
		expect(toolFreeFailureTail("prompt is too long")).toBe(
			" 대화가 너무 길어 이어갈 수 없습니다. `!new`(또는 `!compact`) 뒤 다시 보내 주세요.",
		);
		expect(toolFreeFailureTail("401 invalid api key")).toBe(
			" 봇 계정 인증 문제입니다. 다시 보내도 같습니다 — 오너가 로그인·키를 확인해야 합니다.",
		);
		expect(toolFreeFailureTail("aborted")).toBe(" 다시 보내 주세요.");
	});
});

// A whitespace run that two adjacent quantifiers could split many ways cost O(N²) to reject. The patterns now name one
// split; these tests keep the language the same (differential against the old fragments) and keep the scan linear.

const NEW_GAP = String.raw`["']?(?:\s+|\s*[:=(]\s*)`;
const OLD_GAP = String.raw`["']?\s*[:=\s(]\s*`;
const NEW_CONTEXT_GAP = String.raw`\s*(?:[:=-]\s*)?)(?:unauthorized`;
const OLD_CONTEXT_GAP = String.raw`\s*[:=-]?\s*)(?:unauthorized`;

function older(pattern: RegExp, from: string, to: string): RegExp {
	expect(pattern.source).toContain(from);
	return new RegExp(pattern.source.replaceAll(from, to), pattern.flags);
}

const OLD_GAP_PATTERNS: [string, RegExp, RegExp][] = [
	["HTTP_402", HTTP_402, older(HTTP_402, NEW_GAP, OLD_GAP)],
	["SERVER_UNAVAILABLE", SERVER_UNAVAILABLE, older(SERVER_UNAVAILABLE, NEW_GAP, OLD_GAP)],
	["AUTH_CODE_NUMBER", AUTH_CODE_NUMBER, older(AUTH_CODE_NUMBER, NEW_GAP, OLD_GAP)],
	["AUTH_CONTEXTUAL_PHRASE", AUTH_CONTEXTUAL_PHRASE, older(AUTH_CONTEXTUAL_PHRASE, NEW_CONTEXT_GAP, OLD_CONTEXT_GAP)],
];

const PIECES = [
	"request",
	"api",
	"http",
	"http/1.1",
	"auth",
	"provider",
	"status",
	"status_code",
	"error",
	"error code",
	"failed",
	"response",
	"code",
	"401",
	"403",
	"402",
	"500",
	"529",
	"returned",
	"with",
	"unauthorized",
	"forbidden",
	"overloaded",
	" ",
	"  ",
	"\t",
	"\n",
	"\u00a0",
	"\u3000",
	":",
	"=",
	"-",
	"(",
	'"',
	"'",
	".",
	"#",
	"7",
	"x",
];

function lcg(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 2 ** 32;
	};
}

function randomText(rand: () => number): string {
	const len = 1 + Math.floor(rand() * 10);
	let text = "";
	for (let i = 0; i < len; i++) text += PIECES[Math.floor(rand() * PIECES.length)];
	return text;
}

describe("failure patterns: whitespace gaps", () => {
	test("each rewritten pattern matches exactly the texts the old one matched (30000 random strings each)", () => {
		for (const [name, now, old] of OLD_GAP_PATTERNS) {
			const rand = lcg(name.length * 7919);
			let hits = 0;
			for (let i = 0; i < 30_000; i++) {
				const text = randomText(rand);
				const expected = old.test(text);
				if (expected) hits++;
				if (now.test(text) !== expected) throw new Error(`${name} differs on ${JSON.stringify(text)}`);
			}
			expect(hits).toBeGreaterThan(100);
		}
	});

	test("reset extraction returns the same value as before for spaced, comma and 'and' durations", () => {
		const oldDuration =
			"(\\d{1,6}(?:\\.\\d{1,6})?\\s*(?:ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)(?![a-z])(?:(?:\\s*,?\\s*and\\s+|\\s*)\\d{1,6}(?:\\.\\d{1,6})?\\s*(?:ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)(?![a-z])){0,3})";
		// The `(?![a-z])` unit guard is pinned separately above; the old fragment carries it too so this
		// differential keeps testing only the whitespace/and split change it was written for.
		const oldReset = new RegExp(`resets?\\s+in\\s+${oldDuration}`, "i");
		const oldRetry = new RegExp(`\\b(?:retry(?:\\s+again)?|try\\s+again)\\s+(?:in|after)\\s+${oldDuration}`, "i");
		const parts = [
			"1",
			"2.5",
			"30",
			" ",
			"  ",
			",",
			" , ",
			"and",
			" and ",
			"s",
			"m",
			"h",
			"min",
			"hours",
			"ms",
			"x",
			"\n",
		];
		const rand = lcg(4242);
		let hits = 0;
		for (let i = 0; i < 20_000; i++) {
			let tail = "";
			for (let j = 0, n = 1 + Math.floor(rand() * 9); j < n; j++) tail += parts[Math.floor(rand() * parts.length)];
			for (const [lead, old] of [
				["resets in ", oldReset],
				["retry again in ", oldRetry],
			] as const) {
				const text = `${lead}${tail}`;
				const match = old.exec(text)?.[1];
				const expected = match === undefined ? undefined : `${match.trim().slice(0, 40)} 뒤`;
				if (expected !== undefined) hits++;
				expect(extractResetDurationOrTime(text)).toBe(expected);
			}
		}
		expect(hits).toBeGreaterThan(500);
		expect(extractResetDurationOrTime("retry in 30 m and 5 s")).toBe("30 m and 5 s 뒤");
	});

	test("a long whitespace run after a keyword is rejected in linear time through classifyFailure", () => {
		const run = " ".repeat(200_000);
		for (const keyword of [
			"request",
			"error",
			"status code",
			"http",
			"error code",
			"code:",
			"429 resets in 1 s",
			"403 reset after 1 m",
			"retry again in 1 m",
		]) {
			const started = cpuNow();
			expect(isAuthError(`${keyword}${run}x`)).toBe(false);
			classifyFailure(`omp_exited code=1: ${keyword}${run}x`);
			expect(cpuNow() - started).toBeLessThan(1000);
		}
	});

	test("a long whitespace run before the awaited word still matches", () => {
		const gap = " \t\n".repeat(70_000);
		expect(isAuthError(`error${gap}: ${gap}forbidden`)).toBe(true);
		expect(isAuthError(`http status${gap}401`)).toBe(true);
		expect(classifyFailure(`status code${gap}402`).kind).toBe("provider_limit");
		expect(classifyFailure(`HTTP${gap}529`).kind).toBe("transient");
		expect(extractResetDurationOrTime(`resets in 5${gap}min`)).toBe(`${`5${gap}min`.slice(0, 40)} 뒤`);
		expect(extractResetDurationOrTime(`reset after 5${gap}min`)).toBe(`${`5${gap}min`.slice(0, 40)} 뒤`);
	});
});

describe("extractResetDurationOrTime long-form units", () => {
	// Long unit words must not clip to their shortest prefix: "2 hours" captured as "2 h" understated the wait
	// and made parseResetAtMs schedule recovery early (a325).
	test.each([
		["rate limited, resets in 2 hours and 30 minutes", "2 hours and 30 minutes 뒤"],
		["rate limited, resets in 2 hours", "2 hours 뒤"],
		["please retry after 45 minutes", "45 minutes 뒤"],
		["resets in 90 seconds", "90 seconds 뒤"],
		["resets in 1 day and 2 hours", "1 day and 2 hours 뒤"],
		["resets in 1h 30m", "1h 30m 뒤"],
		["reset after 2m", "2m 뒤"],
	])("%p -> %p", (input, expected) => {
		expect(extractResetDurationOrTime(input)).toBe(expected);
	});

	test("long-form compound schedules the full wait", () => {
		const now = 1_780_000_000_000;
		const ext = extractResetDurationOrTime("resets in 2 hours and 30 minutes");
		expect(parseResetAtMs(ext, now, "Asia/Seoul")).toBe(now + 150 * 60 * 1000);
	});

	test("parses Codex retry-after ISO deadlines and fractional-second resets at timestamps", () => {
		const now = Date.parse("2026-12-18T12:00:00.000Z");
		const codexMsg = "429 usage_limit_reached: The usage limit has been reached retry-after=2026-12-18T12:34:56.000Z";
		expect(extractResetDurationOrTime(codexMsg)).toBe("2026-12-18T12:34:56.000Z");
		expect(classifyFailure(codexMsg)).toEqual({
			kind: "provider_limit",
			limitScope: "quota",
			resetAt: "2026-12-18T12:34:56.000Z",
		});
		expect(parseResetAtMs("2026-12-18T12:34:56.000Z", now, "Asia/Seoul")).toBe(Date.parse("2026-12-18T12:34:56.000Z"));

		const fracMsg = "429 rate limit exceeded, resets at 2026-12-18T12:34:56.500Z";
		expect(extractResetDurationOrTime(fracMsg)).toBe("2026-12-18T12:34:56.500Z");
		expect(parseResetAtMs(extractResetDurationOrTime(fracMsg), now, "Asia/Seoul")).toBe(
			Date.parse("2026-12-18T12:34:56.500Z"),
		);
	});

	test("classifies weekly/monthly limits and extracts month-name, 12h, IANA zone, and at-less ISO reset timestamps", () => {
		const now = Date.parse("2026-11-19T00:00:00.000Z");
		for (const msg of [
			"You've hit your weekly limit · resets Nov 20, 3pm (Asia/Tokyo)",
			"Provider said: HTTP 429: You've hit your weekly limit · resets Nov 20, 3pm (Asia/Tokyo)",
		]) {
			const classified = classifyFailure(msg);
			expect(classified).toEqual({
				kind: "provider_limit",
				limitScope: "quota",
				resetAt: "Nov 20, 3pm (Asia/Tokyo)",
			});
			expect(formatResetHint(classified.resetAt ?? "")).toBe("Nov 20, 3pm (Asia/Tokyo) 이후");
			expect(parseResetAtMs(classified.resetAt, now, "Asia/Seoul")).toBe(Date.parse("2026-11-20T06:00:00.000Z"));
		}

		const halfPast = classifyFailure("You've hit your weekly limit · resets Nov 20, 3:30pm (Asia/Tokyo)");
		expect(halfPast.resetAt).toBe("Nov 20, 3:30pm (Asia/Tokyo)");
		expect(formatResetHint(halfPast.resetAt ?? "")).toBe("Nov 20, 3:30pm (Asia/Tokyo) 이후");

		const monthly = classifyFailure("You've hit your monthly limit · resets Dec 1, 9am (UTC)");
		expect(monthly).toEqual({
			kind: "provider_limit",
			limitScope: "quota",
			resetAt: "Dec 1, 9am (UTC)",
		});
		expect(parseResetAtMs(monthly.resetAt, now, "Asia/Seoul")).toBe(Date.parse("2026-12-01T09:00:00.000Z"));

		const isoNoAt = classifyFailure("429 rate limit resets 2026-11-20T06:00:00Z");
		expect(isoNoAt).toEqual({
			kind: "provider_limit",
			limitScope: "quota",
			resetAt: "2026-11-20T06:00:00Z",
		});
		expect(parseResetAtMs(isoNoAt.resetAt, now, "Asia/Seoul")).toBe(Date.parse("2026-11-20T06:00:00.000Z"));

		const localIsoNoAt = classifyFailure("429 quota exhausted; resets 2026-11-20 06:00");
		expect(localIsoNoAt).toEqual({
			kind: "provider_limit",
			limitScope: "quota",
			resetAt: "2026-11-20 06:00",
		});
		expect(parseResetAtMs(localIsoNoAt.resetAt, now, "Asia/Seoul")).toBe(Date.parse("2026-11-19T21:00:00.000Z"));

		for (const rejected of [
			"the parser flag resets Nov 20, 3pm (Asia/Tokyo)",
			"rate limit resets Nov 20, 3pm (Not/AZone)",
			"rate limit resets Nov 20",
			"rate limit resets Nov 20, 25pm (Asia/Tokyo)",
			"rate limit resets Nov 32, 3pm (Asia/Tokyo)",
			"rate limit resets Nov 31, 3pm (Asia/Tokyo)",
			"rate limit resets Feb 30, 3pm (Asia/Tokyo)",
		]) {
			expect(extractResetDurationOrTime(rejected)).toBeUndefined();
		}

		for (const invalid403 of [
			"HTTP 403 resets Nov 32, 3pm (Asia/Tokyo)",
			"HTTP 403 resets Nov 20, 3pm (Not/AZone)",
			"HTTP 403 resets Nov 31, 3pm (Asia/Tokyo)",
		]) {
			expect(classifyFailure(invalid403)).toEqual({ kind: "auth" });
		}
	});
});

// provider:limit 사고 해소: 실제 턴 응답(DaemonStore.recordAnswer)만 열린 사고를 resolved로 바꾸고,
// 채팅 명령(`status:1` 같은 COMMAND_OP_REF)과 모니터 응답은 사고를 그대로 둔다. 해소 뒤 다시 뜬 한도는
// 새 사고로 크게 알린 뒤 그 다음 실제 턴이 또 해소한다.
describe("provider-limit-resolve", () => {
	let dir: string;
	let dbPath: string;
	let clock: FakeClock;
	const opened: DaemonStore[] = [];

	/** 원장에서 사고 상태를 바로 읽는다(읽기 전용 연결이라 데몬 쪽 쓰기와 부딪히지 않는다). */
	function incidentStatus(scope: string): string | undefined {
		const db = new Database(dbPath, { readonly: true });
		try {
			const row = db.query("SELECT status FROM alert_incidents WHERE scope = ?").get(scope) as {
				status: string;
			} | null;
			return row?.status;
		} finally {
			db.close();
		}
	}

	/** 열린 provider:limit 사고 하나와, 그 사고를 읽는 도구·원본을 담은 데몬 장부. */
	function openLimitIncident(): { store: DaemonStore; status(scope: string): string | undefined } {
		const store = new DaemonStore(
			dbPath,
			clock,
			() => {},
			() => {},
			createLogger({ sink: () => {}, clock, redact }),
			{},
			"Asia/Seoul",
		);
		opened.push(store);
		store.ensureOrigin("discord/dm/1", "/s/discord/dm/1");
		expect(store.recordAlertIncident("provider:limit", "provider-limit", clock.now()).notify).toBe(true);
		expect(incidentStatus("provider:limit")).toBe("alerted");
		return { store, status: incidentStatus };
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-provider-limit-"));
		dbPath = join(dir, "jabbu.db");
		clock = new FakeClock();
	});

	afterEach(() => {
		for (const store of opened.splice(0)) {
			try {
				store.close();
			} catch {}
		}
		rmSync(dir, { recursive: true, force: true });
	});

	describe("provider:limit 해소", () => {
		test("실제 턴 응답이 성공하면 열린 provider:limit 사고를 resolved로 바꾼다", () => {
			const { store, status } = openLimitIncident();
			store.recordAnswer({ originKey: "discord/dm/1", opRef: "op1", threadRef: "t1", parts: ["답"] });
			expect(status("provider:limit")).toBe("resolved");
		});

		test("채팅 명령 응답(status:1)은 사고를 열린 채로 둔다", () => {
			const { store, status } = openLimitIncident();
			store.recordAnswer({ originKey: "discord/dm/1", opRef: "status:1", threadRef: "t1", parts: ["상태"] });
			expect(status("provider:limit")).toBe("alerted");
		});

		test("모니터 응답은 사고를 열린 채로 둔다", () => {
			const { store, status } = openLimitIncident();
			store.recordAnswer({ originKey: "monitor/m1", opRef: "op1", threadRef: "t1", parts: ["tick"] });
			expect(status("provider:limit")).toBe("alerted");
		});

		test("턴 실패 사고(turns:)도 실제 턴에서만 해소된다", () => {
			const { store, status } = openLimitIncident();
			const scope = "turns:discord/dm/1";
			expect(store.recordAlertIncident(scope, "boom", clock.now()).notify).toBe(true);
			store.recordAnswer({ originKey: "discord/dm/1", opRef: "status:1", threadRef: "t1", parts: ["상태"] });
			expect(status(scope)).toBe("alerted");
			store.recordAnswer({ originKey: "discord/dm/1", opRef: "op2", threadRef: "t1", parts: ["답"] });
			expect(status(scope)).toBe("resolved");
		});

		test("해소 뒤 다시 뜬 한도는 새 사고로 서고, 그 다음 실제 턴이 다시 해소한다", () => {
			const { store, status } = openLimitIncident();
			store.recordAnswer({ originKey: "discord/dm/1", opRef: "op1", threadRef: "t1", parts: ["답"] });
			expect(status("provider:limit")).toBe("resolved");
			clock.advance(60_000);
			expect(store.recordAlertIncident("provider:limit", "provider-limit", clock.now()).notify).toBe(true);
			expect(status("provider:limit")).toBe("alerted");
			store.recordAnswer({ originKey: "discord/dm/1", opRef: "usage:1", threadRef: "t1", parts: ["사용량"] });
			expect(status("provider:limit")).toBe("alerted");
			store.recordAnswer({ originKey: "discord/dm/1", opRef: "op2", threadRef: "t1", parts: ["답2"] });
			expect(status("provider:limit")).toBe("resolved");
		});
	});
});

const HOUR = 3_600_000;
const DM_ORIGIN = `discord/dm/${OWNER_DM}`;

/** A high surrogate not followed by a low one, or a low one not preceded by a high one. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const escalation = (overrides: Partial<TurnFailureEscalation> = {}): TurnFailureEscalation => ({
	originKey: DM_ORIGIN,
	threadRef: `${OWNER_DM}:1700`,
	failures: 3,
	reason: "Could not restore model: fake/alpha",
	modelHealed: false,
	...overrides,
});

const gate = (name = "backup_age"): Gate => ({ name, state: "open", detail: "hours=40.0" });

describe("formatTurnEscalationNotice", () => {
	test("first occurrence: origin, failure count and a one-line sign; no repeat suffix, no heal note", () => {
		const text = formatTurnEscalationNotice(escalation(), 1);
		expect(text).toBe(
			[
				`🚨 [자가보고] ${DM_ORIGIN} 작업이 3번 연속 실패했습니다`,
				"마지막 사인: Could not restore model: fake/alpha",
			].join("\n"),
		);
	});

	test("a repeat occurrence names its round; a healed model tells the owner to re-check", () => {
		const text = formatTurnEscalationNotice(escalation({ modelHealed: true }), 2);
		expect(text).toContain("같은 사안 반복 2회차");
		expect(text).toContain("자동 교체했습니다. 다음 메시지로 정상 동작을 확인해 주세요.");
	});

	test("a long multi-line sign collapses to one attacker-safe line", () => {
		const text = formatTurnEscalationNotice(escalation({ reason: "line1\nline2\n\nline3" }), 1);
		expect(text).toContain("마지막 사인: line1 line2 line3");
	});
});

describe("formatPendingDispatchNotice", () => {
	test("names the origin, the waiting minutes and a one-line sign; a repeat occurrence names its round", () => {
		const text = formatPendingDispatchNotice(DM_ORIGIN, 90_500, "OmpDriverError: abort wedged\nline2", 1);
		expect(text).toBe(
			[
				`🚨 [자가보고] ${DM_ORIGIN}의 메시지를 2분째 보내지 못하고 있습니다`,
				"마지막 사인: OmpDriverError: abort wedged line2",
				"스위프가 계속 재시도합니다 — 원인이 해소되면 자동으로 전송됩니다.",
				"대기 중인 일반 메시지는 `!queue`에서 취소할 수 있습니다.",
			].join("\n"),
		);
		expect(formatPendingDispatchNotice(DM_ORIGIN, 90_500, "boom", 2)).toContain("같은 사안 반복 2회차");
	});
});

describe("formatGateOpenNotice", () => {
	test("a fresh open names the gate and its detail, and promises the recovery report", () => {
		const now = 10 * HOUR;
		const text = formatGateOpenNotice(gate(), now - 2 * HOUR, now);
		expect(text).toBe(
			["🚨 [자가진단] 게이트 backup_age 열림", "상태: hours=40.0", "회복되면 다시 알립니다."].join("\n"),
		);
	});

	test("a home never backed up (first install) gets the what-to-do line; an old backup does not", () => {
		const now = 10 * HOUR;
		const missing: Gate = { name: "backup_age", state: "open", detail: "stamp=missing" };
		expect(formatGateOpenNotice(missing, now, now)).toBe(
			[
				"🚨 [자가진단] 게이트 backup_age 열림",
				"상태: stamp=missing",
				NO_BACKUP_YET_HINT,
				"회복되면 다시 알립니다.",
			].join("\n"),
		);
		expect(formatGateOpenNotice(gate(), now, now)).not.toContain(NO_BACKUP_YET_HINT);
		expect(formatGateOpenNotice({ ...missing, name: "offsite_age" }, now, now)).not.toContain(NO_BACKUP_YET_HINT);
	});

	test("a gate still open past 24h says how many whole hours it has stood", () => {
		const now = 30 * HOUR;
		expect(formatGateOpenNotice(gate("turns_failing"), 0, now)).toContain("게이트 turns_failing 열림 · 30시간째 지속");
		expect(formatGateOpenNotice(gate("turns_failing"), now - 23 * HOUR, now)).not.toContain("시간째 지속");
	});
});

describe("formatGateClosedNotice", () => {
	test("the recovery line names the gate and says the problem is gone", () => {
		expect(formatGateClosedNotice(gate("lanes_stuck"))).toBe(
			"✅ [자가진단] 게이트 lanes_stuck 회복 — 이전 문제가 해결되었습니다.",
		);
	});
});

describe("formatStallNotice", () => {
	const stall = (overrides: Partial<StallEscalation> = {}): StallEscalation => ({
		originKey: DM_ORIGIN,
		threadRef: `${OWNER_DM}:1700`,
		opRef: "op:1",
		kind: "notify",
		phase: "stream",
		count: 3,
		totalSilentMs: 33 * 60_000,
		...overrides,
	});

	test("conversation: names the origin and minutes, says the turn was not cut, points at the real new-session command", () => {
		const text = formatStallNotice(stall());
		expect(text).toContain(DM_ORIGIN);
		expect(text).toContain("33분째");
		expect(text).toContain("자동으로 끊지 않았습니다");
		expect(text).toContain("(알림 3회)");
		expect(text).toContain(COMMAND_TEXT.new);
	});

	test("monitor: says the run was aborted and recorded as a failure", () => {
		const text = formatStallNotice(stall({ originKey: "monitor/m1", kind: "abort", totalSilentMs: 20 * 60_000 }));
		expect(text).toContain("monitor/m1");
		expect(text).toContain("20분째");
		expect(text).toContain("중단");
		expect(text).toContain("(중단 3회)");
		expect(text).not.toContain(COMMAND_TEXT.new);
	});
});

describe("formatProviderLimitNotice", () => {
	const info = (errorMessage: string): ProviderLimitInfo => ({
		originKey: "monitor/m1",
		threadRef: "m1:1",
		attempt: 1,
		maxAttempts: 10,
		errorMessage,
	});

	test("provider limit: first occurrence names the origin and the one-line error, no repeat suffix", () => {
		const text = formatProviderLimitNotice(info('429 rate_limit_error\n"[1310][Weekly/Monthly Limit Exhausted]"'), 1);
		expect(text).toBe(
			'⚠️ 모델 공급자 한도 소진(monitor/m1): 429 rate_limit_error "[1310][Weekly/Monthly Limit Exhausted]" — omp가 재시도·폴백 중이라 응답이 늦어질 수 있습니다.',
		);
	});

	test("provider limit: a repeat count is appended and the error head is capped and redacted", () => {
		const secret = `xoxb-${"1234567890-".repeat(3)}abcdefghijkl`;
		const text = formatProviderLimitNotice(info(`429 quota ${secret} ${"x".repeat(400)}`), 4);
		expect(text.startsWith("⚠️ 모델 공급자 한도 소진(")).toBe(true);
		expect(text).not.toContain(secret);
		expect(text).not.toContain("x".repeat(170));
		expect(text.endsWith(" (처음 감지 뒤 4회)")).toBe(true);
		expect(text).not.toContain("24시간 동안");
		expect(text).not.toContain("\n");
	});

	test("r26 F6: an astral character straddling the 160-char cut leaves no lone surrogate", () => {
		const text = formatProviderLimitNotice(info(`${"x".repeat(159)}🔥${"y".repeat(50)}`), 1);
		expect(text).not.toMatch(LONE_SURROGATE);
		expect(text).not.toContain("🔥");
	});

	test("an astral character that fits exactly survives the cut whole", () => {
		const text = formatProviderLimitNotice(info(`${"x".repeat(158)}🔥${"y".repeat(50)}`), 1);
		expect(text).toContain("🔥");
		expect(text).not.toMatch(LONE_SURROGATE);
	});
});

describe("classifyFailure: transient vs stuck-loop", () => {
	test.each([
		["HTTP 500 Internal Server Error", "transient"],
		["processed 500 items", "unknown"],
		["You exceeded your current quota, please check your plan and billing", "provider_limit"],
	])("%s -> %s", (text, kind) => expect(String(classifyFailure(text).kind)).toBe(kind));
});

describe("classifyFailure: payload_too_large and media limits", () => {
	test.each([
		"413 Request Entity Too Large",
		"HTTP 413",
		'{"statusCode":413}',
		"payload_too_large: request exceeds limit",
		"too_many_images: at most 4 images allowed",
		"maximum number of images is 10",
		"maximum 20 images allowed per message",
		"at most 5 images per request",
		"image exceeds 5 MB",
		"too_many_pdfs in turn",
	])("classifies %s as payload_too_large", (msg) => {
		expect(classifyFailure(msg)).toEqual({ kind: "payload_too_large" });
		expect(ownerFailureTail(msg)).toContain("첨부 이미지·파일 크기나 개수");
		expect(toolFreeFailureTail(msg)).toContain("첨부 이미지·파일 크기나 개수");
		expect(ownerFailureSummary(msg)).toBe("요청 첨부 크기나 개수가 공급자 한도를 넘었습니다");
	});

	test.each([
		["413 Forbidden", "unknown"],
		["line 413 failed", "unknown"],
		["port 413 closed", "unknown"],
		["Response payload too large", "unknown"],
		["Response payload size exceeds 50331648 bytes", "unknown"],
		["Response: body size exceeds 50331648 bytes", "unknown"],
		["Response content-length exceeds 50331648 bytes", "unknown"],
		["Response decoded body exceeds 50331648 bytes", "unknown"],
		["response_payload_too_large", "unknown"],
		["response-payload too large", "unknown"],
		["Response payload too large; request body too large", "payload_too_large"],
		["413 Payload too large: maximum context length is 128000 tokens", "context_overflow"],
		["401 Unauthorized: payload too large", "auth"],
	] as const)("keeps non-payload / higher-priority %s as %s", (msg, expected) => {
		expect(classifyFailure(msg)).toEqual({ kind: expected });
	});
});

describe("extractResetDurationOrTime numeric and JSON fields", () => {
	test("extracts epoch seconds/ms, quoted values, JSON ISO, and relative numeric seconds", () => {
		const now = Date.parse("2025-12-19T12:00:00.000Z");
		const epochSec = 1766150400;
		const expectedIso = new Date(epochSec * 1000).toISOString();
		expect(extractResetDurationOrTime(`429 {"error":{"resets_at":${epochSec},"resets_in_seconds":750}}`)).toBe(
			expectedIso,
		);
		expect(extractResetDurationOrTime(`429 {"reset_at":"${epochSec}"}`)).toBe(expectedIso);
		expect(extractResetDurationOrTime(`429 {"resets_at":${epochSec * 1000}}`)).toBe(expectedIso);
		expect(extractResetDurationOrTime('429 {"resets_at":"2026-12-18T12:34:56.000Z"}')).toBe("2026-12-18T12:34:56.000Z");
		expect(extractResetDurationOrTime('429 {"resets_in_seconds":"750"}')).toBe("750s 뒤");
		expect(extractResetDurationOrTime("429 rate limited retry-after: 120")).toBe("120s 뒤");

		expect(parseResetAtMs(extractResetDurationOrTime(`429 {"resets_at":${epochSec}}`), now, "Asia/Seoul")).toBe(
			epochSec * 1000,
		);
		expect(parseResetAtMs(extractResetDurationOrTime("429 retry-after: 120"), now, "Asia/Seoul")).toBe(now + 120_000);
		expect(formatResetHint(extractResetDurationOrTime("429 retry-after: 120") ?? "")).toBe("120s 뒤");
	});

	test("ignores invalid/out-of-range reset_at values and falls back to usable retry_after", () => {
		for (const msg of [
			'429 {"reset_at":"n/a","retry_after":750}',
			'429 {"reset_at":"inf","retry_after":750}',
			'429 {"resets_at":true,"retry_after":750}',
			'429 {"resets_at":12345,"retry_after":750}',
			'429 {"resets_at":99999999999999999999,"retry_after":750}',
		]) {
			expect(extractResetDurationOrTime(msg)).toBe("750s 뒤");
		}
		expect(extractResetDurationOrTime('429 {"resets_in_seconds":-5}')).toBeUndefined();
		expect(extractResetDurationOrTime('429 {"resets_in_seconds":0}')).toBeUndefined();
		expect(extractResetDurationOrTime('429 {"resets_at":12345}')).toBeUndefined();
	});

	test("classifies billing_hard_limit_reached, daily limits, and 429 Request too large for ...", () => {
		for (const msg of [
			"billing_hard_limit_reached",
			'{"error":{"code":"billing_hard_limit_reached","message":"Billing hard limit has been reached"}}',
			'429 {"error":{"message":"Provider returned error","metadata":{"raw":"{\\"error\\":{\\"code\\":\\"billing_hard_limit_reached\\"}}"}}} try again in 10s',
			"429 Rate limit reached for gpt-4o: requests per day (RPD): Limit 10000, Used 10000. Please try again in 8.64s.",
			"429 Rate limit reached for gpt-4o on tokens per day (TPD): Limit 100000, Used 100000. Please try again in 10s.",
			"429 free-models-per-day throttled",
			"free-models-per-day limit exceeded",
			"daily limit reached",
		]) {
			expect(classifyFailure(msg)).toMatchObject({ kind: "provider_limit", limitScope: "quota" });
			expect(isProviderLimit(msg)).toBe(true);
		}
		expect(
			classifyFailure(
				"429 Request too large for gpt-4o in organization org-1 on tokens per min (TPM): Limit 30000, Requested 45000.",
			),
		).toEqual({ kind: "payload_too_large" });
		expect(classifyFailure("401 Unauthorized: Request too large for gpt-4o")).toEqual({ kind: "auth" });
		expect(
			classifyFailure("429 rate_limit_error: tokens per min (TPM) exceeded; reduce the length of the messages"),
		).toEqual({ kind: "provider_limit", limitScope: "rate_limited" });
	});

	test("extracts omp retry-after-ms with precedence over retry-after and ignores invalid values", () => {
		const now = Date.parse("2025-12-19T12:00:00.000Z");
		expect(extractResetDurationOrTime("429 rate limit retry-after-ms=13724000")).toBe("13724s 뒤");
		expect(
			parseResetAtMs(extractResetDurationOrTime("429 rate limit retry-after-ms=13724000"), now, "Asia/Seoul"),
		).toBe(now + 13_724_000);
		expect(extractResetDurationOrTime("429 rate limit retry-after-ms=250")).toBe("250ms 뒤");
		expect(extractResetDurationOrTime("429 rate limit retry-after-ms=1500")).toBe("1.5s 뒤");
		expect(extractResetDurationOrTime("429 retry-after-ms=1500 retry-after=30")).toBe("1.5s 뒤");
		for (const msg of [
			"429 retry-after-ms=0 retry-after=30",
			"429 retry-after-ms=-5 retry-after=30",
			"429 retry-after-ms=later retry-after=30",
		]) {
			expect(extractResetDurationOrTime(msg)).toBe("30s 뒤");
		}
	});
});

describe("notifyProviderLimit scope separation", () => {
	test("rate_limited alert does not suppress quota or billing alerts, and real turn resolves all open tiers", async () => {
		const home = makeHome("jabbu-limit-scope-");
		const clock = new FakeClock(Date.parse("2026-12-20T00:00:00.000Z"));
		const dbPath = join(home.dir, "jabbu.db");
		const log = createLogger({ sink: () => {}, clock, redact });
		const store = new DaemonStore(
			dbPath,
			clock,
			() => {},
			() => {},
			log,
			{},
			"Asia/Seoul",
		);
		const notices: string[] = [];
		const adapter: ChannelAdapter = {
			platform: "discord",
			botUserId: "500000000000000000",
			start: async () => {},
			stop: async () => {},
			pumpDeliveries: async () => 0,
			tick: async () => {},
			setStalled: async () => {},
			setProgress: async () => {},
			postNotice: async (_ch, text) => {
				notices.push(text);
				return true;
			},
			ingestOwner: async () => "dropped",
			setChannelPolicy: () => {},
			connectionState: () => ({ state: "up", since: 0 }),
			recover: () => {},
		};
		const channels = new ChannelRegistry();
		const ctx: DaemonContext = {
			options: testDaemonOptions({
				config: home.config,
				channels: [],
				driverFactory: () => new FakeOmpDriver(),
				log,
			}),
			clock,
			clockFormat: new Intl.DateTimeFormat("ko-KR"),
			log,
			channels,
			adapters: new Map([["discord", adapter]]),
			frozen: () => undefined,
			store,
			router: undefined,
			lanes: undefined,
			lanesAvailable: false,
			broker: undefined,
			wikiNotes: undefined,
			requestIdleSweep: () => {},
		};
		try {
			store.setOwnerHome({ platform: "discord", conversationId: OWNER_DM });
			store.ensureOrigin(`discord/dm/${OWNER_DM}`, "/s/discord/dm/1");
			const fire = (errorMessage: string) =>
				notifyProviderLimit(ctx, {
					originKey: `discord/dm/${OWNER_DM}`,
					threadRef: `${OWNER_DM}:1`,
					attempt: 1,
					maxAttempts: 3,
					errorMessage,
				});

			fire("429 Rate limit reached for requests per min (RPM). Please retry in 10s.");
			fire("429 Rate limit reached for requests per min (RPM). Please retry in 20s.");
			expect(notices).toHaveLength(1);

			fire("429 Rate limit reached for gpt-4o: requests per day (RPD): try again in 10s.");
			expect(notices).toHaveLength(2);

			fire("402 Payment Required: billing_hard_limit_reached");
			expect(notices).toHaveLength(3);

			fire("insufficient_quota");
			expect(notices).toHaveLength(3);

			await Promise.resolve();
			await Promise.resolve();

			const db = new Database(dbPath, { readonly: true });
			try {
				const openBefore = db
					.query("SELECT COUNT(*) AS n FROM alert_incidents WHERE scope = 'provider:limit' AND status = 'alerted'")
					.get() as { n: number };
				expect(openBefore.n).toBe(3);
				store.recordAnswer({
					originKey: `discord/dm/${OWNER_DM}`,
					opRef: "op-ok",
					threadRef: `${OWNER_DM}:1`,
					parts: ["ok"],
				});
				const openAfter = db
					.query("SELECT COUNT(*) AS n FROM alert_incidents WHERE scope = 'provider:limit' AND status = 'alerted'")
					.get() as { n: number };
				expect(openAfter.n).toBe(0);
			} finally {
				db.close();
			}
		} finally {
			store.close();
			home.remove();
		}
	});
});

describe("classifyFailure: provider_refusal", () => {
	test.each([
		"omp run ended with stopReason refusal",
		"omp run ended with stopReason content_filter",
		"Provider finish_reason: content_filter",
		"incomplete: content_filter",
		"Request was blocked by content filters",
		"Message flagged by safety filters",
		"Refusal (cyber): policy",
	])("classifies %s as provider_refusal with !new guidance", (msg) => {
		expect(classifyFailure(msg)).toEqual({ kind: "provider_refusal" });
		expect(ownerFailureTail(msg)).toContain("!new");
		expect(ownerFailureTail(msg)).toContain("자동 재전송 안 함");
		expect(toolFreeFailureTail(msg)).toContain("!new");
		expect(toolFreeFailureTail(msg)).toContain("자동 재전송 안 함");
	});

	test.each([
		["prompt fingerprint refused", "unknown"],
		["401 unauthorized", "auth"],
		["429 rate limit exceeded", "provider_limit"],
	] as const)("keeps %s as %s", (msg, expected) => {
		expect(classifyFailure(msg).kind).toBe(expected);
	});
});

describe("classifyFailure: OpenRouter in-flight 402 credit hold", () => {
	test("classifies full OpenRouter in-flight 402 JSON as rate_limited with Retry-After", () => {
		const payload = JSON.stringify({
			error: {
				code: 402,
				message:
					"This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits.",
				metadata: {
					reason: "in_flight_budget_exhausted",
					limit_source: "openrouter_in_flight_budget",
					headers: { "Retry-After": "5" },
				},
			},
		});
		expect(classifyFailure(payload)).toEqual({
			kind: "provider_limit",
			limitScope: "rate_limited",
			resetAt: "5s 뒤",
		});
		expect(isBillingExhausted(payload)).toBe(false);
	});

	test.each([
		"402 This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits.",
		"in_flight_budget_exhausted",
		"openrouter_in_flight_budget",
	])("classifies %s as rate_limited and not billing exhausted", (msg) => {
		expect(classifyFailure(msg)).toEqual({ kind: "provider_limit", limitScope: "rate_limited" });
		expect(isBillingExhausted(msg)).toBe(false);
	});

	test.each([
		"402 Payment Required: insufficient credits",
		"402 credit balance exhausted",
		"402 billing_hard_limit_reached",
	])("keeps ordinary billing error %s as quota", (msg) => {
		expect(classifyFailure(msg).kind).toBe("provider_limit");
		expect(classifyFailure(msg).limitScope).toBe("quota");
		expect(isBillingExhausted(msg)).toBe(true);
	});
});

describe("failure-notice: cost_cap", () => {
	test.each([
		"cost_cap: Cost cap reached: this session spent $3.00 of its $2.00 cap.",
		"cost_cap: 비용 상한 $1.00의 3배를 넘어 턴을 멈췄습니다(이번 턴 $3.20)",
	])("guides the owner with cost cap and !new guidance instead of retry (%s)", (msg) => {
		const ownerTail = ownerFailureTail(msg);
		const toolFreeTail = toolFreeFailureTail(msg);
		expect(ownerTail).toContain("비용 상한");
		expect(ownerTail).toContain("!new");
		expect(ownerTail).not.toBe("다시 보내 주세요");
		expect(toolFreeTail).toContain("비용 상한");
		expect(toolFreeTail).toContain("!new");
	});
});
