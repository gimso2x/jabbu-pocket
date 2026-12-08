import { describe, expect, test } from "bun:test";
import { exitMessage, keepTail, STDOUT_LAST_BYTES, stdoutLastOf } from "../src/omp/rpc-child";

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("stdoutLastOf", () => {
	test("keeps only the allowed fields of a frame and masks the error message", () => {
		const line = JSON.stringify({
			type: "message_update",
			id: "x",
			error: { message: "boom xoxb-TEST-0abc" },
			assistantMessageEvent: { delta: "secret body" },
			text: "private text",
		});
		const out = stdoutLastOf(line) as string;
		const parsed = JSON.parse(out) as Record<string, unknown>;
		expect(parsed.type).toBe("message_update");
		expect(parsed.id).toBe("x");
		expect(parsed).not.toHaveProperty("assistantMessageEvent");
		expect(parsed).not.toHaveProperty("text");
		expect(out).not.toContain("secret body");
		expect(out).not.toContain("xoxb-TEST");
	});

	test("undefined stays undefined", () => {
		expect(stdoutLastOf(undefined)).toBeUndefined();
	});

	test("a 200 KB non-JSON line is cut to the byte budget", () => {
		const out = stdoutLastOf("x".repeat(200_000)) as string;
		expect(bytes(out)).toBeLessThanOrEqual(STDOUT_LAST_BYTES);
	});

	test("a frame with a 100 KB string field is cut to the byte budget", () => {
		const out = stdoutLastOf(JSON.stringify({ type: "response", errorMessage: "e".repeat(100_000) })) as string;
		expect(bytes(out)).toBeLessThanOrEqual(STDOUT_LAST_BYTES);
		expect(JSON.parse(out).type).toBe("response");
	});

	test("a token straddling the byte limit is masked before the cut, so no piece of it survives", () => {
		const out = stdoutLastOf(`${"a".repeat(490)}xoxb-TEST-0${"z".repeat(50)}`) as string;
		expect(bytes(out)).toBeLessThanOrEqual(STDOUT_LAST_BYTES);
		expect(out).not.toContain("xoxb");
		expect(out).not.toContain("TEST-0");
	});

	test("multibyte text stays valid UTF-8 within the budget and a following token stays masked", () => {
		const out = stdoutLastOf(`${"가".repeat(170)}xoxb-TEST-0${"z".repeat(50)}`) as string;
		expect(bytes(out)).toBeLessThanOrEqual(STDOUT_LAST_BYTES);
		expect(out).not.toMatch(LONE_SURROGATE);
		expect(out).not.toContain("\uFFFD");
		expect(out).not.toContain("xoxb");
		expect(out).not.toContain("TEST-0");
	});
});

describe("keepTail", () => {
	test("text within the limit is unchanged", () => {
		expect(keepTail("short text", 100)).toBe("short text");
	});

	test("a cut that starts inside a token drops the token run", () => {
		const tail = "TEST-0abcdef rest of line";
		const out = keepTail(`prefix xoxb-${tail}`, tail.length);
		expect(out).not.toContain("TEST-0");
		expect(out).not.toContain("abcdef");
		expect(out).toContain("rest of line");
	});

	test("an orphan low surrogate at the cut edge is dropped", () => {
		const out = keepTail("ab😀 cd", 4); // the last 4 units start on the low half of the emoji
		expect(out).not.toMatch(LONE_SURROGATE);
		expect(out).toBe(" cd");
	});
});

describe("exitMessage", () => {
	test("empty stderr reports the lifetime instead of a blank", () => {
		const out = exitMessage({ code: 1, signal: null, uptimeMs: 42_000, stderr: "" });
		expect(out).toContain("omp exited (code 1)");
		expect(out).toContain("no stderr");
		expect(out).toContain("uptime 42s");
		expect(out).not.toMatch(/[:\s]$/);
	});

	test("a signal is named", () => {
		const out = exitMessage({ code: null, signal: "SIGKILL", uptimeMs: 1000, stderr: "  \n" });
		expect(out).toContain("by SIGKILL");
		expect(out).toContain("no stderr");
	});

	test("a non-empty stderr is the detail", () => {
		expect(exitMessage({ code: 1, signal: null, uptimeMs: 5, stderr: "kaboom\n" })).toBe("omp exited (code 1): kaboom");
	});
});
