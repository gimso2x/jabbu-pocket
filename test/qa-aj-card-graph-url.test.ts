import { describe, expect, test } from "bun:test";
import { getByPath } from "@json-render/core";
import { validateCard } from "../src/channel/card";

const text = (t: string) => ({ type: "Text", props: { content: t }, children: [] });
/** Root Card whose child `list` repeats `statePath`; `list`'s child is one Text. */
const repeatCard = (state: unknown, statePath: unknown) =>
	JSON.stringify({
		root: "c",
		state,
		elements: {
			c: { type: "Card", props: { title: "t" }, children: ["list"] },
			list: { type: "Section", props: {}, children: ["row"], repeat: { statePath } },
			row: text("x"),
		},
	});

describe("qa-aj: card repeat.statePath matches the renderer", () => {
	test("empty statePath is refused, root '/' of an array state passes and renders", () => {
		expect(validateCard(repeatCard([1, 2], "")).ok).toBe(false);
		const ok = validateCard(repeatCard([1, 2], "/"));
		expect(ok.ok).toBe(true);
	});

	test("'/items/01' gets the same verdict as getByPath", () => {
		for (const state of [{ items: [[1], [2]] }, { items: { "01": [1] } }, { items: [[1], [2]] }]) {
			const expected = Array.isArray(getByPath(state, "/items/01"));
			expect(validateCard(repeatCard(state, "/items/01")).ok).toBe(expected);
		}
	});

	test("nested repeat resolves $item against the item path", () => {
		const nested = (state: unknown) =>
			JSON.stringify({
				root: "c",
				state,
				elements: {
					c: { type: "Card", props: {}, children: ["outer"] },
					outer: { type: "Section", props: {}, children: ["inner"], repeat: { statePath: "/groups" } },
					inner: { type: "Section", props: {}, children: ["row"], repeat: { statePath: { $item: "/rows" } } },
					row: text("x"),
				},
			});
		expect(validateCard(nested({ groups: [{ rows: [1] }, { rows: [] }] })).ok).toBe(true);
		const bad = validateCard(nested({ groups: [{ rows: [1] }, { rows: "no" }] }));
		expect(bad.ok).toBe(false);
	});
});

describe("qa-aj: nested Card imageUrl", () => {
	for (const url of ["https://example.com/a.png", "javascript:alert(1)"]) {
		test(`is refused: ${url}`, () => {
			const result = validateCard(
				JSON.stringify({
					root: "c",
					elements: {
						c: { type: "Card", props: { title: "t" }, children: ["n"] },
						n: { type: "Card", props: { title: "n", imageUrl: url }, children: [] },
					},
				}),
			);
			expect(result.ok).toBe(false);
		});
	}
});
