// 카드 검증·펜스 분리·ASCII 표의 회귀 테스트.
import { describe, expect, test } from "bun:test";
import { splitCards, tableToAscii, validateCard } from "../src/channel/card";
import { cpuNow } from "./helpers/cpu-time";

const el = (type: string, props: object = {}, children: string[] = [], extra: object = {}) => ({
	type,
	props,
	children,
	...extra,
});
const check = (elements: Record<string, object>, state?: object) =>
	validateCard(JSON.stringify({ root: "c", elements, ...(state === undefined ? {} : { state }) }));
const issuesOf = (result: ReturnType<typeof validateCard>): string[] => (result.ok ? [] : result.issues);
const card = (children: string[] = []) => el("Card", { title: "T" }, children);

describe("repeat 확장 검사", () => {
	test("NUL이 든 id와 statePath가 다른 조합과 같아 보여도 검사를 건너뛰지 않는다", () => {
		const result = check(
			{
				c: card(["bad", "good"]),
				bad: el("Section", {}, ["a"], { repeat: { statePath: "/b\u0000c" } }),
				good: el("Section", {}, ["a\u0000/b"], { repeat: { statePath: "c" } }),
				a: el("Section", {}, ["t"], { repeat: { statePath: "/missing" } }),
				"a\u0000/b": el("Text", { content: "x" }),
				t: el("Text", { content: "y" }),
			},
			{ "b\u0000c": [1], c: [1] },
		);
		expect(issuesOf(result)).toContain('element "a": repeat.statePath must point at an array in state');
	});

	const childless = (type: string, props: object, count: number) =>
		check(
			{
				c: card(["r"]),
				r: el(type, props, [], {
					repeat: { statePath: "/items" },
					visible: { $and: [{ $item: "", eq: "never" }] },
				}),
			},
			{ items: new Array(count).fill(0) },
		);

	test("자식 없는 repeat 요소도 항목 수가 한도를 넘으면 거부한다", () => {
		for (const [type, props] of [
			["Section", {}],
			["Table", { headers: ["a"], rows: [] }],
		] as const)
			expect(issuesOf(childless(type, props, 4001))).toEqual(['element "r": repeat expansion exceeds limit (4000)']);
	});

	test("여러 자식 없는 repeat의 항목 수는 합쳐서 센다", () => {
		const repeated = el("Section", {}, [], { repeat: { statePath: "/items" } });
		const result = check({ c: card(["a", "b"]), a: repeated, b: repeated }, { items: new Array(2500).fill(0) });
		expect(issuesOf(result)).toEqual([expect.stringContaining("repeat expansion exceeds limit")]);
	});

	test("작은 자식 없는 repeat는 통과한다", () => {
		expect(childless("Section", {}, 50).ok).toBe(true);
		expect(childless("Table", { headers: ["a"], rows: [["1"]] }, 0).ok).toBe(true);
	});

	const table = (children: string[]) =>
		check(
			{
				c: card(["tb"]),
				tb: el("Table", { headers: ["a"], rows: [["1"]] }, children, { repeat: { statePath: "/items" } }),
				t: el("Text", { content: "x" }),
			},
			{ items: [1, 2] },
		);

	test("repeat Table의 자식은 조용히 버리지 않고 거부한다", () => {
		expect(issuesOf(table(["t"]))).toEqual(["tb: Table cannot have children"]);
	});

	test("자식 없는 repeat Table은 통과한다", () => {
		expect(table([]).ok).toBe(true);
	});
});

describe("중첩 Card의 imageUrl", () => {
	const nested = (imageUrl: string | null) => check({ c: card(["n"]), n: el("Card", { title: "sub", imageUrl }) });

	test("null은 이미지가 없는 것으로 받는다", () => {
		expect(issuesOf(nested(null))).toEqual([]);
	});

	test("실제 주소는 거부한다", () => {
		expect(issuesOf(nested("https://example.com/a.png"))).toEqual([
			'element "n": imageUrl is only supported on the root Card',
		]);
	});
});

