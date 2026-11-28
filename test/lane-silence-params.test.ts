import { describe, expect, test } from "bun:test";
import { LaneInputError } from "../src/lanes/manager-constants";
import { silenceParams } from "../src/lanes/tool-params";

describe("silenceParams", () => {
	test("a wrong-typed reversible refuses instead of silently disabling the fallback", () => {
		for (const bad of ["yes", 1, 0, {}, null]) {
			expect(() => silenceParams({ reversible: bad })).toThrow(LaneInputError);
			expect(() => silenceParams({ reversible: bad })).toThrow("reversible must be true or false");
		}
	});

	test("a wrong-typed recommend refuses instead of being dropped", () => {
		for (const bad of [42, true, {}, ["A"]]) {
			expect(() => silenceParams({ recommend: bad })).toThrow(LaneInputError);
			expect(() => silenceParams({ recommend: bad })).toThrow("recommend must be a string");
		}
	});

	test("correctly typed values pass through unchanged", () => {
		expect(silenceParams({})).toEqual({ reversible: false });
		expect(silenceParams({ reversible: true, recommend: "A로 진행" })).toEqual({
			reversible: true,
			recommend: "A로 진행",
		});
		expect(silenceParams({ reversible: false })).toEqual({ reversible: false });
	});
});
