import { describe, expect, test } from "bun:test";
import { classifyFailure } from "../src/core/failure-kind";
import {
	AUTH_CODE_NUMBER,
	AUTH_CONTEXTUAL_PHRASE,
	extractResetDurationOrTime,
	HTTP_402,
	isAuthError,
	SERVER_UNAVAILABLE,
} from "../src/core/failure-patterns";
import { parseResetAtMs } from "../src/ops/quota-recovery";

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
			const started = performance.now();
			expect(isAuthError(`${keyword}${run}x`)).toBe(false);
			classifyFailure(`omp_exited code=1: ${keyword}${run}x`);
			expect(performance.now() - started).toBeLessThan(1000);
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
});
