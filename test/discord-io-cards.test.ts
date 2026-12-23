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
				...(children.length > 0 ? { t: el("Text", { content: "x" }) } : {}),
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

describe("다른 코드 블록 안의 카드 펜스", () => {
	const block = "```card\n{}\n```";
	const kinds = (body: string) => {
		const segments = splitCards(body);
		expect(segments.map((s) => (s.kind === "text" ? s.text : s.raw)).join("\n")).toBe(body);
		return segments.map((s) => s.kind);
	};

	test("닫힌 copy 블록 안의 card 펜스는 copy 내용으로 남는다", () => {
		const body = `\`\`\`copy\n예시:\n${block}\n\`\`\``;
		expect(splitCards(body)).toEqual([{ kind: "copy", text: `예시:\n${block}`, raw: body }]);
		expect(kinds(`\`\`\`copy\n\`\`\`copy\nin\n\`\`\`\n\`\`\`\n${block}`)).toEqual(["copy", "card"]);
	});

	test("더 긴 펜스·물결 펜스 안의 card는 글로 남는다", () => {
		expect(kinds(`\`\`\`\`md\n\`\`\`copy\n${block}\n\`\`\`\n\`\`\`\``)).toEqual(["text"]);
		expect(kinds(`~~~md\n${block}\n~~~`)).toEqual(["text"]);
	});

	test("닫는 줄은 다른 펜스와 같은 규칙을 따른다", () => {
		expect(kinds("```copy\nhi\n````")).toEqual(["copy"]);
		expect(kinds("```card\n{}\n  ```")).toEqual(["card"]);
	});

	test("닫히지 않은 블록 뒤의 card 블록들은 카드가 된다", () => {
		expect(kinds(`\`\`\`copy\nhello\n${block}\n글\n${block}`)).toEqual(["text", "card", "text", "card"]);
		expect(kinds(`\`\`\`copy\nhello\n${block}\n\`\`\`sh\nls\n\`\`\``)).toEqual(["text", "card", "text"]);
	});

	test("card 안에 card가 또 열리면 안쪽 블록이 카드가 된다", () => {
		expect(kinds(`\`\`\`card\n${block}\n\`\`\``)).toEqual(["text", "card", "text"]);
	});

	test("닫히지 않은 여는 줄이 아주 많아도 선형 시간에 끝난다", () => {
		const body = "```copy\nhello\n".repeat(20000);
		const before = cpuNow();
		expect(kinds(body)).toEqual(["text"]);
		expect(cpuNow() - before).toBeLessThan(1000);
	});
});

describe("tableToAscii 셀 정리", () => {
	test("줄바꿈·제어 문자는 공백 하나, 세로줄은 이스케이프한 뒤 폭을 잰다", () => {
		const out = tableToAscii({
			headers: ["a\nb", "n"],
			rows: [
				["x|y", "1\r\n\t2"],
				["z\u0000w", "3\u20284"],
			],
		});
		expect(out.split("\n")).toEqual(["a b  | n", "x\\|y | 1 2", "z w  | 3 4"]);
	});
});
