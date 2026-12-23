import { describe, expect, test } from "bun:test";
import { LiveTurn } from "../src/core/live-turn";

const KEY = `sk-TEST${"a1B2".repeat(12)}`;

describe("running tool summary", () => {
	const summary = (args: unknown): string => {
		const live = new LiveTurn({ now: () => 0 }, "in");
		live.feed({ type: "tool_execution_start", toolCallId: "a", toolName: "write", args });
		return live.view()?.running[0]?.summary ?? "";
	};

	test("a key that follows a line break inside an argument string is masked", () => {
		const shown = summary({ content: `line\n${KEY}\nend\t${KEY}` });
		expect(shown).not.toContain("sk-TEST");
		expect(shown).toContain("[REDACTED]");
	});

	test("nested objects, arrays and object keys are masked too", () => {
		const shown = summary({ a: [{ b: `x\n${KEY}` }], [`k\n${KEY}`]: [`\n${KEY}`] });
		expect(shown).not.toContain("sk-TEST");
	});

	test("ordinary arguments read as one JSON line", () => {
		expect(summary({ path: "src/a.ts", n: 2, list: ["b", null, true] })).toBe(
			'{"path":"src/a.ts","n":2,"list":["b",null,true]}',
		);
		expect(summary({ at: new Date(0) })).toBe('{"at":"1970-01-01T00:00:00.000Z"}');
	});
});
