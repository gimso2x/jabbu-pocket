import { describe, expect, test } from "bun:test";
import {
	createStuckDetector,
	STUCK_CANCEL_AT,
	STUCK_MAX_STEERS,
	STUCK_STEER_AT,
	type StuckDetector,
	type StuckHit,
	stuckCancelReason,
	stuckSteerText,
	TRANSIENT,
	toolFingerprint,
} from "../src/core/stuck";
import type { OmpEvent } from "../src/omp/driver";

let seq = 0;
/** One tool call as omp reports it: a start event with the args, an end event with the result. */
function call(
	toolName: string,
	args: unknown,
	text: string,
	{ isError = false, details }: { isError?: boolean; details?: unknown } = {},
): OmpEvent[] {
	const toolCallId = `tc${++seq}`;
	return [
		{ type: "tool_execution_start", toolCallId, toolName, args },
		{
			type: "tool_execution_end",
			toolCallId,
			toolName,
			result: { content: [{ type: "text", text }], details },
			isError,
		},
	];
}

const feed = (detector: StuckDetector, events: OmpEvent[]): StuckHit[] =>
	events.map((event) => detector.observe(event)).filter((hit): hit is StuckHit => hit !== null);

/** Feeds `times` calls built by `make(i)` and returns every hit with the 1-based call number it fired on. */
function run(detector: StuckDetector, times: number, make: (i: number) => OmpEvent[]): (StuckHit & { i: number })[] {
	const hits: (StuckHit & { i: number })[] = [];
	for (let i = 1; i <= times; i++) for (const hit of feed(detector, make(i))) hits.push({ i, ...hit });
	return hits;
}

describe("stuck: loop detection", () => {
	test("same args and result: steer on the 3rd call, cancel on the 6th, nothing after", () => {
		expect(STUCK_STEER_AT).toBe(3);
		expect(STUCK_CANCEL_AT).toBe(6);
		const detector = createStuckDetector();
		const hits = run(detector, 6, () => call("bash", { command: "bun test" }, "1 fail"));
		expect(hits).toEqual([
			{
				i: 3,
				action: "steer",
				toolName: "bash",
				count: 3,
				argsSummary: '{"command":"bun test"}',
				resultSummary: "1 fail",
			},
			{ i: 6, action: "cancel", toolName: "bash", count: 6 },
		]);
		expect(feed(detector, call("bash", { command: "bun test" }, "1 fail"))).toEqual([]);
	});

	test("same args with a changing result is progress: no hit in 10 calls", () => {
		const detector = createStuckDetector();
		expect(run(detector, 10, (i) => call("bash", { command: "curl -s status" }, `progress ${i}`))).toEqual([]);
	});

	test("an A,B,A,B loop is caught: two steers after three rounds", () => {
		const detector = createStuckDetector();
		const hits = run(detector, 3, () => [...call("read", { path: "a" }, "A"), ...call("read", { path: "b" }, "B")]);
		expect(hits.map((hit) => hit.action)).toEqual(["steer", "steer"]);
	});

	test("transient errors double the thresholds: steer on the 6th call, cancel on the 12th", () => {
		for (const text of [
			"Request timed out after 30s",
			"HTTP 429 Too Many Requests",
			"502 Bad Gateway",
			"read ECONNRESET",
		]) {
			const hits = run(createStuckDetector(), 12, () => call("fetch", { url: "u" }, text, { isError: true }));
			expect(hits.map(({ i, action }) => ({ i, action }))).toEqual([
				{ i: 6, action: "steer" },
				{ i: 12, action: "cancel" },
			]);
		}
		// The same words in a successful result are not a transient error.
		const hits = run(createStuckDetector(), 6, () => call("read", { path: "log" }, "timeout=30"));
		expect(hits.map(({ i, action }) => ({ i, action }))).toEqual([
			{ i: 3, action: "steer" },
			{ i: 6, action: "cancel" },
		]);
	});

	test("a call that ends without a result (agy edit_file) is never counted", () => {
		const detector = createStuckDetector();
		const opaque = (i: number): OmpEvent[] => [
			{ type: "tool_execution_start", toolCallId: `op${i}`, toolName: "edit_file", args: { Path: "/repo/a.ts" } },
			{ type: "tool_execution_end", toolCallId: `op${i}`, toolName: "edit_file" },
		];
		expect(run(detector, STUCK_CANCEL_AT * 2, opaque)).toEqual([]);
	});

	test("waiting and polling tools never hit; a plain read of the same path still does", () => {
		const detector = createStuckDetector();
		expect(run(detector, 10, () => call("wait", { ids: ["bg_1"] }, "still running"))).toEqual([]);
		expect(run(detector, 10, () => call("read", { path: "proc://bg_1" }, "running"))).toEqual([]);
		expect(run(detector, 10, () => call("read", { path: "agent://Scout" }, "running"))).toEqual([]);
		expect(run(detector, 10, () => call("jabbu_request_approval", { summary: "push" }, "pending"))).toEqual([]);
		expect(run(detector, 3, () => call("read", { path: "src/a.ts" }, "same")).map((hit) => hit.action)).toEqual([
			"steer",
		]);
	});

	test("caps distinct steers per turn at STUCK_MAX_STEERS (3) and cancels on the 4th loop", () => {
		expect(STUCK_MAX_STEERS).toBe(3);
		const detector = createStuckDetector();
		const hits = [
			...run(detector, 3, () => call("read", { path: "a.ts" }, "same-a")),
			...run(detector, 3, () => call("read", { path: "b.ts" }, "same-b")),
			...run(detector, 3, () => call("bash", { command: "pwd" }, "same-c")),
			...run(detector, 3, () => call("grep", { pattern: "x" }, "same-d")),
		];
		expect(
			hits.map(({ action, toolName, count, steeredCount }) => ({ action, toolName, count, steeredCount })),
		).toEqual([
			{ action: "steer", toolName: "read", count: 3, steeredCount: undefined },
			{ action: "steer", toolName: "read", count: 3, steeredCount: undefined },
			{ action: "steer", toolName: "bash", count: 3, steeredCount: undefined },
			{ action: "cancel", toolName: "grep", count: 3, steeredCount: 3 },
		]);
		expect(feed(detector, call("grep", { pattern: "x" }, "same-d"))).toEqual([]);
	});

	test("maxSteers option configures the cap and clamps or falls back on invalid values", () => {
		const oneCap = createStuckDetector({ maxSteers: 1 });
		const oneHits = [
			...run(oneCap, 3, () => call("read", { path: "a.ts" }, "same-a")),
			...run(oneCap, 3, () => call("read", { path: "b.ts" }, "same-b")),
		];
		expect(oneHits.map((hit) => ({ action: hit.action, steeredCount: hit.steeredCount }))).toEqual([
			{ action: "steer", steeredCount: undefined },
			{ action: "cancel", steeredCount: 1 },
		]);

		for (const bad of [0, -2, 0.4]) {
			const clamped = createStuckDetector({ maxSteers: bad });
			const hits = [
				...run(clamped, 3, () => call("read", { path: "a.ts" }, "same-a")),
				...run(clamped, 3, () => call("read", { path: "b.ts" }, "same-b")),
			];
			expect(hits.map((hit) => ({ action: hit.action, steeredCount: hit.steeredCount }))).toEqual([
				{ action: "steer", steeredCount: undefined },
				{ action: "cancel", steeredCount: 1 },
			]);
		}

		for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY]) {
			const fallback = createStuckDetector({ maxSteers: nonFinite });
			const hits = [
				...run(fallback, 3, () => call("read", { path: "a.ts" }, "same-a")),
				...run(fallback, 3, () => call("read", { path: "b.ts" }, "same-b")),
				...run(fallback, 3, () => call("read", { path: "c.ts" }, "same-c")),
				...run(fallback, 3, () => call("read", { path: "d.ts" }, "same-d")),
			];
			expect(hits.map((hit) => ({ action: hit.action, steeredCount: hit.steeredCount }))).toEqual([
				{ action: "steer", steeredCount: undefined },
				{ action: "steer", steeredCount: undefined },
				{ action: "steer", steeredCount: undefined },
				{ action: "cancel", steeredCount: STUCK_MAX_STEERS },
			]);
		}
	});

	test("a 4th distinct loop after STUCK_MAX_STEERS still respects transient 2x margin before cancelling", () => {
		const detector = createStuckDetector();
		for (const id of ["a", "b", "c"]) {
			expect(run(detector, 3, () => call("read", { path: id }, `same-${id}`)).map((h) => h.action)).toEqual(["steer"]);
		}
		const transientHits = run(detector, 6, () =>
			call("fetch", { url: "https://example.com" }, "HTTP 503 Service Unavailable", { isError: true }),
		);
		expect(transientHits).toEqual([{ i: 6, action: "cancel", toolName: "fetch", count: 6, steeredCount: 3 }]);
	});
});

describe("stuck: steer text and cancel reason", () => {
	test("redacts secrets before truncating, strips omp repeat notes, and keeps surrogate pairs intact", () => {
		const ghToken = "ghp_1234567890abcdefghij";
		const antToken = "sk-ant-api03-SECRETVALUE1234567890";
		const bearer = "Authorization: Bearer secret-bearer-token-value";

		// Token crossing the 200-char args boundary is redacted whole before clipping, so no prefix leaks.
		const boundaryDetector = createStuckDetector();
		const boundaryArg = `${"a".repeat(186)}${ghToken}`;
		const boundaryHits = run(boundaryDetector, 3, () =>
			call(
				"fetch",
				{ payload: boundaryArg },
				`${bearer}\n\n[You have received this identical output 3 times. Re-reading]`,
			),
		);
		expect(boundaryHits).toHaveLength(1);
		const steer = stuckSteerText("fetch", 3, boundaryHits[0]);
		expect(steer).toContain("- 인자: ");
		expect(steer).toContain("- 결과: Authorization: [REDACTED]");
		expect(steer).not.toContain("ghp_");
		expect(steer).not.toContain("secret-bearer-token-value");
		expect(steer).not.toContain("You have received this identical output");

		// Short secret + multiline whitespace + emoji surrogate-pair boundary check.
		const emojiArg = `${"b".repeat(198)}🚀tail`;
		const formatted = stuckSteerText("bash", 3, {
			argsSummary: emojiArg,
			resultSummary: `line1\n  line2   ${antToken}`,
		});
		const argsLine =
			formatted
				.split("\n")
				.find((l) => l.startsWith("- 인자: "))
				?.slice("- 인자: ".length) ?? "";
		const resultLine =
			formatted
				.split("\n")
				.find((l) => l.startsWith("- 결과: "))
				?.slice("- 결과: ".length) ?? "";
		expect(argsLine.length).toBeLessThanOrEqual(200);
		expect(argsLine.endsWith("…")).toBe(true);
		expect(/[\uD800-\uDBFF]…$/.test(argsLine)).toBe(false);
		expect(resultLine).toBe("line1 line2 [REDACTED]");
	});

	test("omits empty summary lines and supports legacy 2-arg stuckSteerText calls", () => {
		const detector = createStuckDetector();
		const noArgsHits = run(detector, 3, (i) => [
			{ type: "tool_execution_end", toolCallId: `na-${i}`, toolName: "ping", result: { content: [{ type: "image" }] } },
		]);
		expect(noArgsHits).toEqual([{ i: 3, action: "steer", toolName: "ping", count: 3 }]);
		const noSummaryText = stuckSteerText("ping", 3, noArgsHits[0]);
		expect(noSummaryText).not.toContain("- 인자:");
		expect(noSummaryText).not.toContain("- 결과:");
		expect(stuckSteerText("bash", 3)).toBe(noSummaryText.replaceAll("ping", "bash"));
	});

	test("stuckCancelReason differentiates single-fingerprint cancel from steer-cap cancel", () => {
		expect(stuckCancelReason("bash", 6)).toBe("stuck-loop: 같은 bash 호출 6번, 결과 그대로");
		expect(stuckCancelReason("grep", 3, 3)).toBe(
			"stuck-loop: 같은 grep 호출 3번, 결과 그대로 (턴당 반복 경고 3회 초과)",
		);
	});
});

describe("stuck: fingerprint", () => {
	const result = { content: [{ type: "text", text: "x" }] };

	test("key order and details do not matter; isError and the tool name do", () => {
		expect(toolFingerprint("t", { a: 1, b: 2 }, result, false)).toBe(
			toolFingerprint("t", { b: 2, a: 1 }, result, false),
		);
		expect(toolFingerprint("t", {}, { ...result, details: { ms: 1 } }, false)).toBe(
			toolFingerprint("t", {}, { ...result, details: { ms: 99 } }, false),
		);
		expect(toolFingerprint("t", {}, result, false)).not.toBe(toolFingerprint("t", {}, result, true));
		expect(toolFingerprint("t", { a: 1 }, result, false)).not.toBe(toolFingerprint("u", { a: 1 }, result, false));
	});

	test("omp's identical-output counter note is stripped before hashing (omp 18.11.3 wording)", () => {
		const base = "[/data/realtest/proj/x.txt#7E92]\n1:same";
		const note = (n: number): string =>
			`${base}\n\n[You have received this identical output ${n} times. Re-reading '/data/realtest/proj/x.txt' will not change it \u2014 use a narrower selector (path:A-B), or proceed with the edit.]`;
		const fingerprint = (text: string): string =>
			toolFingerprint("read", { path: "x.txt" }, { content: [{ type: "text", text }] }, false);
		expect(fingerprint(note(3))).toBe(fingerprint(base));
		expect(fingerprint(note(4))).toBe(fingerprint(note(5)));
		expect(fingerprint(`${base}\n2:other`)).not.toBe(fingerprint(base));
	});

	test("the counter note is stripped when the path inside it contains a closing bracket", () => {
		const base = "[/data/app/[id]/page.tsx#7E92]\n1:same";
		const note = (n: number): string =>
			`${base}\n\n[You have received this identical output ${n} times. Re-reading '/data/app/[id]/page.tsx' will not change it \u2014 use a narrower selector (path:A-B), or proceed with the edit.]`;
		const fingerprint = (text: string): string =>
			toolFingerprint("read", { path: "page.tsx" }, { content: [{ type: "text", text }] }, false);
		expect(fingerprint(note(3))).toBe(fingerprint(base));
		expect(fingerprint(note(4))).toBe(fingerprint(note(5)));
	});

	test("a long input without the counter mark fingerprints in linear time", () => {
		const text = `${"\n".repeat(20000)}${"line\n".repeat(40000)}x]`;
		const started = performance.now();
		toolFingerprint("read", {}, { content: [{ type: "text", text }] }, false);
		expect(performance.now() - started).toBeLessThan(50);
		const base = "head\n\n\n";
		const note = "[You have received this identical output 9 times. again]";
		const fingerprint = (value: string): string =>
			toolFingerprint("read", {}, { content: [{ type: "text", text: value }] }, false);
		expect(fingerprint(`${base}${note}  \n`)).toBe(fingerprint("head"));
		expect(fingerprint(`${base}[You have received this identical output many times]`)).not.toBe(fingerprint("head"));
	});

	test("many counter marks on one line without newlines fingerprint in linear time (qa-aa #41)", () => {
		const mark = "[You have received this identical output";
		const text = `x${mark.repeat(40000)}]`;
		const started = performance.now();
		toolFingerprint("read", {}, { content: [{ type: "text", text }] }, false);
		expect(performance.now() - started).toBeLessThan(50);
		const fingerprint = (value: string): string =>
			toolFingerprint("read", {}, { content: [{ type: "text", text: value }] }, false);
		// Only a note on the last line of its own is stripped; one followed by more text or mid-line stays.
		expect(fingerprint(`head\n${mark} 3 times. again]`)).toBe(fingerprint("head"));
		expect(fingerprint(`head\n${mark} 3 times. again]\nmore]`)).not.toBe(fingerprint("head"));
		expect(fingerprint(`head ${mark} 3 times. again]`)).not.toBe(fingerprint("head"));
	});
});

describe("stuck: transient HTTP 5xx context", () => {
	test("TRANSIENT matches HTTP-context 5xx but not bare numbers", () => {
		for (const text of ["HTTP 500 Internal Server Error", "HTTP 529 Overloaded", "gateway timeout 504"])
			expect(TRANSIENT.test(text)).toBe(true);
		for (const text of ["processed 500 items", "line 500", "500ms elapsed"]) expect(TRANSIENT.test(text)).toBe(false);
	});

	test("an error result with HTTP 500 doubles thresholds: steer at 6, cancel at 12", () => {
		const hits = run(createStuckDetector(), 12, () =>
			call("fetch", { url: "u" }, "HTTP 500 Internal Server Error", { isError: true }),
		);
		expect(hits.map((h) => [h.i, h.action])).toEqual([
			[6, "steer"],
			[12, "cancel"],
		]);
	});
});
