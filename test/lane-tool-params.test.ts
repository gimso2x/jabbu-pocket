import { describe, expect, test } from "bun:test";
import { LaneInputError } from "../src/lanes/manager-constants";
import { stringParam } from "../src/lanes/tool-params";

describe("stringParam", () => {
	test("a missing value is required", () => {
		expect(() => stringParam({}, "title")).toThrow(LaneInputError);
		expect(() => stringParam({}, "title")).toThrow("title is required");
	});

	test("a present wrong-typed value is a type error, not 'required'", () => {
		for (const bad of [123, true, null, {}, ["x"]]) {
			expect(() => stringParam({ title: bad }, "title")).toThrow(LaneInputError);
			expect(() => stringParam({ title: bad }, "title")).toThrow("title must be a non-empty string");
			expect(() => stringParam({ title: bad }, "title")).not.toThrow("title is required");
		}
	});

	test("a blank string is a type error, not 'required'", () => {
		expect(() => stringParam({ title: "   " }, "title")).toThrow("title must be a non-empty string");
	});

	test("a non-empty string passes through", () => {
		expect(stringParam({ title: "  work  " }, "title")).toBe("  work  ");
	});
});
