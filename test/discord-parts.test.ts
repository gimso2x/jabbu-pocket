// Quoted Discord material caps (r26 F5): a peer embed or a forwarded message cannot flood the model.
import { describe, expect, test } from "bun:test";
import { capQuoted } from "../src/discord/parts";

describe("capQuoted", () => {
	test("ten ~4.4K quoted strings cap at 2000 total, 500 per item", () => {
		const capped = capQuoted(Array.from({ length: 10 }, () => "Q".repeat(4400)));
		expect(capped).toHaveLength(4);
		expect(capped.every((item) => item.length === 500)).toBe(true);
		expect(capped.join("").length).toBe(2000);
	});

	test("the last item is cut to the remaining total, not dropped", () => {
		const capped = capQuoted([
			"a".repeat(300),
			"b".repeat(300),
			"c".repeat(300),
			"d".repeat(300),
			"e".repeat(300),
			"f".repeat(300),
			"g".repeat(300),
		]);
		expect(capped).toHaveLength(7);
		expect(capped.at(-1)).toBe("g".repeat(200));
		expect(capped.join("").length).toBe(2000);
	});

	test("a normal short quote passes through unchanged, empty items drop out", () => {
		expect(capQuoted(["hello", "   ", "world"])).toEqual(["hello", "world"]);
		expect(capQuoted([])).toEqual([]);
	});
});
