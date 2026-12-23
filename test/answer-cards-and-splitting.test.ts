// How an answer is split into messages around code blocks, and which cards are refused instead of losing content.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { splitCards, validateCard } from "../src/channel/card";
import { chunkText, inlineSpans } from "../src/channel/text";
import { cardToEmbed, fitEmbed } from "../src/discord/card";
import { outsideCode } from "../src/discord/code-spans";
import { renderDiscordMessages } from "../src/discord/messages";
import { renderDiscordParts } from "../src/discord/parts";
import { renderStackedTables } from "../src/discord/table";
import { cpuNow } from "./helpers/cpu-time";

const F = "```";
const lines = (count: number, line: (i: number) => string): string =>
	Array.from({ length: count }, (_, i) => line(i)).join("\n");
const ticks = (part: string): number => (part.match(/```/g) ?? []).length;
const TABLE = "| 파일 | 결과 |\n|---|---|\n| a.ts | pass |";
const STACKED = "**파일**: a.ts\n- 결과: pass";
const CARD = [`${F}card`, '{"root":"c","elements":{"c":{"type":"Card","props":{"title":"T"},"children":[]}}}', F].join(
	"\n",
);

describe("나뉜 코드블록의 닫기", () => {
	const code = lines(60, (i) => `    echo "line ${i} ${"x".repeat(30)}"`);
	const prose = lines(60, (i) => `- 설명 ${i}: **중요** 항목을 확인합니다. ${"가".repeat(20)}`);
	for (const [name, block] of [
		["목록 안에서 4칸 들여 쓴 블록", `1. 설치\n  - 실행:\n\n    ${F}bash\n${code}\n    ${F}`],
		["줄 중간에서 열고 줄 끝에서 닫은 블록", `결과: ${F}\n${code}\n마지막 줄${F}`],
		["줄 머리에서 열고 줄 끝에서 닫은 블록", `${F}bash\n${code}\n마지막 줄${F}`],
	] as const)
		test(`${name} 뒤의 글은 코드로 감싸지 않는다`, () => {
			const parts = renderDiscordParts(`${block}\n\n${prose}`, false);
			expect(parts.length).toBeGreaterThan(3);
			for (const part of parts) expect(ticks(part) % 2).toBe(0);
			const after = parts.filter(
				(part) => part.includes("- 설명") && !part.includes("echo") && !part.includes("마지막 줄"),
			);
			expect(after.length).toBeGreaterThan(0);
			for (const part of after) expect(ticks(part)).toBe(0);
			expect(parts.at(-1)).toContain("- 설명 59");
			// The code itself is still drawn as code in every part it reaches.
			for (const part of parts.filter((p) => p.includes("echo"))) expect(ticks(part)).toBeGreaterThanOrEqual(2);
		});
});

describe("산문에 적은 백틱 세 개", () => {
	const OWNER = "<@111111111111111111>";
	const prose = lines(
		70,
		(i) => `- 설명 ${i}: **중요** 항목은 [문서](https://example.com/${i}) 를 보고 ${OWNER} 확인합니다.`,
	);
	for (const [name, first] of [
		["인라인 코드", "마크다운 코드블록은 `` ``` `` 로 엽니다."],
		["이스케이프", "백틱 세 개(\\`\\`\\`)가 아니라 \\``` 처럼 적습니다."],
		["짝 없는 표시", "코드블록은 ``` 세 개로 시작합니다."],
	] as const)
		test(`${name}: 뒤의 글을 코드블록으로 만들지 않는다`, () => {
			const parts = renderDiscordParts(`${first}\n\n${prose}`, false);
			expect(parts.length).toBeGreaterThan(2);
			for (const part of parts.slice(1)) {
				expect(ticks(part)).toBe(0);
				let visible = "";
				outsideCode(part, (text) => {
					visible += text;
					return text;
				});
				expect(visible).toContain(OWNER);
			}
		});

	test("그런 줄 뒤의 정상 코드블록은 그대로 코드블록이다", () => {
		const code = lines(60, (i) => `echo ${i} ${"x".repeat(40)}`);
		const parts = renderDiscordParts(
			`코드블록은 ${F} 세 개로 시작합니다.\n\n${F}bash\n${code}\n${F}\n\n${prose}`,
			false,
		);
		const middle = parts.filter(
			(part) => part.includes("echo") && !part.includes("설명") && !part.includes("시작합니다"),
		);
		expect(middle.length).toBeGreaterThan(0);
		for (const part of middle) expect(part.startsWith(F) && part.endsWith(F)).toBe(true);
		expect(ticks(parts.at(-1) ?? "")).toBe(0);
	});
});

describe("목록 표시 뒤에 여는 코드블록", () => {
	for (const [marker, indent] of [
		["1. ", "   "],
		["- ", "  "],
		["* ", "  "],
	] as const) {
		const block = `${marker}${F}bash\n${indent}bun test\n${indent}${F}`;

		test(`"${marker}" 뒤 블록 다음의 표를 펼치고 카드를 embed로 보낸다`, () => {
			expect(renderStackedTables(`${block}\n\n${TABLE}`).text).toBe(`${block}\n\n${STACKED}`);
			expect(splitCards(`${block}\n\n${CARD}`).map((segment) => segment.kind)).toEqual(["text", "card"]);
			expect(renderDiscordMessages(`${block}\n\n${CARD}`, false).at(-1)?.embeds).toEqual([{ title: "T" }]);
		});

		test(`"${marker}" 뒤 블록 안의 표와 카드 예시는 그대로 둔다`, () => {
			const inside = (body: string) =>
				`${marker}${F}\n${body
					.split("\n")
					.map((line) => indent + line)
					.join("\n")}\n${indent}${F}`;
			expect(renderStackedTables(inside(TABLE)).text).toBe(inside(TABLE));
			const quoted = `${marker}~~~\n${CARD}\n${indent}~~~`;
			expect(splitCards(quoted)).toEqual([{ kind: "text", text: quoted }]);
		});
	}

	test("닫지 않은 목록 안 블록은 뒤의 표와 카드를 삼키지 않는다", () => {
		expect(renderStackedTables(`- ${F}bash\n  ls\n\n${TABLE}`).text).toContain(STACKED);
		expect(splitCards(`- ${F}bash\n  ls\n\n${CARD}`).map((segment) => segment.kind)).toEqual(["text", "card"]);
	});

	test("표 칸에 적은 백틱 세 개는 그 표도 뒤의 표도 막지 않는다", () => {
		const body = `| 표시 | 뜻 |\n|---|---|\n| ${F} | 코드 |\n\n${TABLE}`;
		const { text } = renderStackedTables(body);
		expect(text).toContain("- 뜻: 코드");
		expect(text).toContain(STACKED);
	});

	test("블록 안의 링크는 코드이고 뒤의 링크는 링크다", () => {
		const body = `- ${F}\n  [코드](https://a.test)\n  ${F}\n[링크](https://b.test)`;
		expect(inlineSpans(body).map(([start, end]) => body.slice(start, end))).toEqual(["[링크](https://b.test)"]);
	});
});

describe("다른 블록과 이어진 코드블록", () => {
	const plain = `${F}\nls -al\n${F}`;
	const rest = `${TABLE}\n\n${CARD}`;
	const cases: Array<[string, string]> = [
		["따옴표에 붙여 적은 표시와 경로를 적은 블록", `- \`${F}card\` 블록은 카드입니다.\n\n${F}ts:src/a.ts\nx\n${F}`],
		["산문의 표시와 한글 이름 블록", `표시는 ${F} 로 엽니다.\n\n${F}예시\nx\n${F}`],
		...[")", "입니다.", ".", "**끝**"].map((tail): [string, string] => [
			`닫기 뒤에 붙은 ${tail}`,
			`(예: ${F}\nok\n${F}${tail}`,
		]),
		["닫기 뒤에 붙은 괄호와 일반 블록", `(예: ${F}bash\nok\n${F})\n\n${plain}`],
		["줄 끝 표시가 든 블록과 물결표 블록", `${F}md\n여는 표시는 ${F}\n${F}\n\n~~~\n${F}\n~~~`],
		["목록에 적은 물결표", "- ~~~ 는 물결표\n\n~~~\nx\n~~~"],
		["따옴표에 붙여 적은 두 표시", `- \`${F}card\` 하나\n- \`${F}copy\` 둘`],
		["줄 끝의 표시와 일반 블록", `여는 표시: ${F}\n\n${plain}`],
		["줄 끝에서 연 블록과 일반 블록", `결과: ${F}\nx\n${F}\n\n${plain}`],
		["닫지 않은 목록 블록과 일반 블록", `- ${F}bash\n  ls\n\n${plain}`],
		["줄 끝에서 닫은 블록과 일반 블록", `${F}bash\nls${F}\n\n${plain}`],
		["4칸 들여 닫은 블록과 일반 블록", `${F}bash\nls\n    ${F}\n\n${plain}`],
	];
	test.each(cases)("%s: 뒤의 표를 펼치고 카드를 embed로 보낸다", (_name, head) => {
		const parts = renderDiscordMessages(`${head}\n\n${rest}`, false);
		expect(parts.some((part) => part.content?.includes(STACKED))).toBe(true);
		expect(parts.filter((part) => part.embeds !== undefined)).toHaveLength(1);
	});

	test("그 뒤의 긴 글은 코드로 감싸지 않는다", () => {
		for (const [, head] of cases) {
			const chunks = chunkText(`${head}\n\n${lines(60, (i) => `산문 ${i} ${"가".repeat(30)}`)}`, 500);
			expect(chunks.length).toBeGreaterThan(3);
			expect(chunks.slice(1).filter((chunk) => chunk.includes(F))).toEqual([]);
		}
	});
});

test("닫히지 않는 표시가 아주 많아도 코드블록 찾기는 선형 시간이다", () => {
	for (const line of [`- ${F}bash`, `글 ${F} 글`, `    ${F}`, `${F}js`, "- ~~~", `${"`` ``` ".repeat(3)}x`]) {
		const body = `${line}\n글\n`.repeat(20_000);
		const before = cpuNow();
		renderStackedTables(body);
		splitCards(body);
		expect(cpuNow() - before).toBeLessThan(2000);
	}
	for (const line of [`${F} x ${"\\".repeat(80_000)}`, `글 ${F} ${"`a` ".repeat(20_000)}`]) {
		const before = cpuNow();
		renderStackedTables(line);
		expect(cpuNow() - before).toBeLessThan(1000);
	}
});

describe("그대로인 조각 경계", () => {
	const sentence = (i: number) =>
		`${i}번 문장은 [문서](https://example.com/${i})와 **굵은 글**, ${"`code`"}를 담은 보통 설명입니다. ${"설명 ".repeat(i % 9)}`;
	const block = (fence: string, lang: string, count: number) =>
		`${fence}${lang}\n${lines(count, (i) => `const v${i} = "${"x".repeat(i % 50)}";`)}\n${fence}`;
	const table = `| 이름 | 값 |\n|---|---|\n${lines(60, (i) => `| 행 ${i} | ${"내용 ".repeat(i % 12)} |`)}`;
	const samples: Record<string, string> = {
		"보통 글": lines(120, sentence),
		"목록 글": lines(120, (i) => `${i % 3 === 0 ? "- " : "  - "}${sentence(i)}`),
		"코드블록 글": [
			sentence(1),
			block(F, "ts", 80),
			sentence(2),
			block("````", "md", 60),
			block("~~~", "", 70),
			sentence(3),
		].join("\n\n"),
		"표가 든 글": [sentence(1), table, sentence(2), block(F, "", 50), table].join("\n\n"),
	};
	// Taken from the splitter before code blocks were found in one place.
	const expected: Record<string, { lengths: number[]; digest: string }> = {
		"보통 글": { lengths: [1835, 1903, 1870, 1891, 1915, 413], digest: "748209db593c4e8b" },
		"목록 글": { lengths: [1911, 1907, 1845, 1895, 1884, 785], digest: "a8ac211dfa334098" },
		"코드블록 글": { lengths: [1904, 1189, 1897, 1875, 1087], digest: "bada0c0ffd7064bc" },
		"표가 든 글": { lengths: [1898, 1872, 1906, 686], digest: "c59609b1a01c0921" },
	};
	for (const [name, body] of Object.entries(samples))
		test(`${name}`, () => {
			const parts = renderDiscordParts(body, false);
			const digest = createHash("sha256")
				.update(JSON.stringify([parts, chunkText(body, 700)]))
				.digest("hex")
				.slice(0, 16);
			expect({ lengths: parts.map((part) => part.length), digest }).toEqual(
				expected[name] as { lengths: number[]; digest: string },
			);
		});
});

describe("닫지 않은 copy 뒤의 카드", () => {
	const kinds = (...body: string[]) => splitCards(body.join("\n")).map((segment) => segment.kind);
	const plain = [F, "ls -al", F];

	test("뒤에 일반 코드블록이 이어져도 카드는 카드다", () => {
		const body = [`${F}copy`, "닫는 걸 잊은 초안", CARD, "", "예:", ...plain];
		expect(kinds(...body)).toEqual(["text", "card", "text"]);
		expect(kinds(...body, CARD)).toEqual(["text", "card", "text", "card"]);
		expect(kinds(...body, "", ...plain)).toEqual(["text", "card", "text"]);
		const parts = renderDiscordMessages(body.join("\n"), false);
		expect(parts.filter((part) => part.embeds !== undefined)).toHaveLength(1);
	});

	test("닫힌 copy 안의 카드 예시는 뒤에 일반 코드블록이 와도 copy 내용이다", () => {
		expect(kinds(`${F}copy`, "예시:", CARD, F, "", ...plain)).toEqual(["copy", "text"]);
		expect(kinds(`${F}copy`, `${F}copy`, CARD, F, F, ...plain)).toEqual(["copy", "text"]);
		for (const next of [
			[`1. ${F}bash`, "   bun test", `   ${F}`],
			[`- ${F}`, "  x", `  ${F}`],
			[`결과: ${F}`, "x", F],
			[F, "끝나지 않은 글"],
		])
			expect(kinds(`${F}copy`, "예시:", CARD, F, "", ...next)).toEqual(["copy", "text"]);
	});
});

const el = (type: string, props: object = {}, children: string[] = [], extra: object = {}) => ({
	type,
	props,
	children,
	...extra,
});
const check = (elements: Record<string, object>, state?: object) =>
	validateCard(JSON.stringify({ root: "c", elements, ...(state === undefined ? {} : { state }) }));
const issuesOf = (result: ReturnType<typeof validateCard>): string[] => (result.ok ? [] : result.issues);
const embedOf = (result: ReturnType<typeof validateCard>) => {
	if (!result.ok) throw new Error(result.issues.join("\n"));
	return cardToEmbed(result.card);
};

describe("객체로 적은 표 행", () => {
	const table = (headers: unknown, rows: unknown, state?: object, extra: object = {}) =>
		check({ c: el("Card", { title: "T" }, ["t"]), t: el("Table", { headers, rows }, [], extra) }, state);
	const cells = (result: ReturnType<typeof validateCard>) => {
		if (!result.ok) return result.issues;
		const child = result.card.children[0];
		return child?.type === "table" ? child.rows : undefined;
	};

	test("한글 헤더는 원문이 같은 키의 값을 받는다", () => {
		const rows = [
			{ 상태: "정상", 서비스: "api" },
			{ 서비스: "db", 상태: "장애" },
		];
		const expected = [
			["api", "정상"],
			["db", "장애"],
		];
		expect(cells(table(["서비스", "상태"], rows))).toEqual(expected);
		expect(cells(table(["서비스", "상태"], { $state: "/rows" }, { rows }))).toEqual(expected);
		expect(cells(table({ $state: "/heads" }, { $state: "/rows" }, { rows, heads: ["서비스", "상태"] }))).toEqual(
			expected,
		);
	});

	test("repeat로 펼친 행도 같다", () => {
		const items = [
			{ 이름: "api", 값: 1 },
			{ 이름: "db", 값: 2 },
		];
		const repeat = { repeat: { statePath: "/items" } };
		const expected = [
			["api", "1"],
			["db", "2"],
		];
		expect(cells(table(["이름", "값"], [{ $item: "" }], { items }, repeat))).toEqual(expected);
		expect(cells(table(["이름", "값"], [{ 이름: { $item: "이름" }, 값: { $item: "값" } }], { items }, repeat))).toEqual(
			expected,
		);
	});

	test("기호만 다른 헤더는 섞이지 않는다", () => {
		expect(cells(table(["CPU", "CPU %"], [{ CPU: "4 core", "CPU %": "93" }]))).toEqual([["4 core", "93"]]);
	});

	test("어느 칸인지 알 수 없는 행은 거부하고 카드를 원문으로 보인다", () => {
		const message = "keys do not match the headers";
		for (const result of [
			table(["이름", "값", "비고"], [{ 이름: "a", 값: "1" }]),
			table(["이름", "값"], [{ 이름: "a", 금액: "1" }]),
			table(["값", "값"], [{ 값: "1" }]),
			table(["Status"], [{ status: "a", STATUS: "b" }]),
		])
			expect(issuesOf(result)).toEqual([expect.stringContaining(message)]);
		const json = JSON.stringify({
			root: "c",
			elements: {
				c: el("Card", { title: "T" }, ["t"]),
				t: el("Table", { headers: ["이름", "값"], rows: [{ 이름: "a", 금액: "1" }] }),
			},
		});
		const parts = renderDiscordMessages(`${F}card\n${json}\n${F}`, false);
		expect(parts.map((part) => part.embeds)).toEqual([undefined]);
		expect(parts[0]?.content).toContain("금액");
		expect(parts.cardIssues).toEqual([expect.stringContaining(message)]);
	});

	test("배열 행과 ASCII 헤더의 객체 행은 전처럼 읽는다", () => {
		expect(cells(table(["서비스", "상태"], [["api", "정상"]]))).toEqual([["api", "정상"]]);
		expect(cells(table(["Project", "Deploy count"], [{ deploy_count: 3, project: "web" }]))).toEqual([["web", "3"]]);
		expect(cells(table(["Name", "State"], [{ id: "7", title: "web", status: "ok" }]))).toEqual([["web", "ok"]]);
		expect(cells(table(["서비스", "CPU"], [{ 서비스: "api", cpu: 4 }]))).toEqual([["api", "4"]]);
		expect(cells(table(["서비스", "CPU"], [{ cpu: 4, name: "api" }]))).toEqual([["api", "4"]]);
		expect(cells(table(["#", "Name"], [{ name: "api", id: 1 }]))).toEqual([["1", "api"]]);
	});
});

test("표의 caption은 표 아래 작은 글씨로 나온다", () => {
	const card = (caption: string | null) =>
		check({
			c: el("Card", { title: "지연" }, ["t"]),
			t: el("Table", { headers: ["api", "p95"], rows: [["a", "1200"]], caption }),
		});
	expect(embedOf(card("단위: ms · 스테이징 값")).description).toBe(
		"**api**: a\n- p95: 1200\n-# 단위: ms · 스테이징 값",
	);
	for (const none of [null, " "]) expect(embedOf(card(none)).description).toBe("**api**: a\n- p95: 1200");
});

test("visible·repeat가 null이면 없는 것으로 본다", () => {
	const text = (extra: object) =>
		check({ c: el("Card", { title: "T" }, ["x"], extra), x: el("Text", { content: "ok" }, [], extra) });
	for (const extra of [{ visible: null }, { repeat: null }, { visible: null, repeat: null }])
		expect(embedOf(text(extra))).toEqual({ title: "T", description: "ok" });
	expect(issuesOf(text({ repeat: 3 })).length).toBeGreaterThan(0);
});

describe("Discord가 거절할 embed", () => {
	const url = (length: number) => "https://example.com/".padEnd(length, "a");

	test("embed에 실릴 이미지 주소는 2048자까지다", () => {
		const root = (length: number) => check({ c: el("Card", { title: "T", imageUrl: url(length) }) });
		const child = (length: number) =>
			check({
				c: el("Card", { title: "T" }, ["s"]),
				s: el("Section", {}, ["i"]),
				i: el("Image", { url: url(length), alt: "a" }),
			});
		for (const card of [root, child]) {
			expect(card(2048).ok).toBe(true);
			expect(issuesOf(card(2049))).toEqual(["image url is 2049 UTF-16 units (limit 2048)"]);
		}
	});

	test("긴 이미지 주소의 카드는 원문으로 남고 앞뒤 글은 그대로 나간다", () => {
		const json = JSON.stringify({ root: "c", elements: { c: el("Card", { title: "T", imageUrl: url(3000) }) } });
		const parts = renderDiscordMessages(`앞 글\n${F}card\n${json}\n${F}\n뒤 결론`, false);
		expect(parts.every((part) => part.embeds === undefined)).toBe(true);
		expect(parts.at(-1)?.content).toContain("뒤 결론");
		expect(parts.cardIssues).toHaveLength(1);
	});

	test("링크로만 나가는 두 번째 이미지에는 상한이 없다", () => {
		const image = (length: number) => el("Image", { url: url(length), alt: "a" });
		expect(check({ c: el("Card", { title: "T" }, ["a", "b"]), a: image(30), b: image(2100) }).ok).toBe(true);
	});

	test("공백뿐인 제목은 빼고, 공백뿐인 칸은 보이지 않는 글자로 채운다", () => {
		const fields = [
			{ name: " ", value: "\n" },
			{ name: " 이름 ", value: "값" },
		];
		expect(fitEmbed({ title: "  ", description: "d", fields })).toEqual({
			description: "d",
			fields: [
				{ name: "\u200b", value: "\u200b" },
				{ name: " 이름 ", value: "값" },
			],
		});
	});
});

describe("어디에도 연결하지 않은 요소", () => {
	const loose = (element: object) =>
		check({ c: el("Card", { title: "T" }, ["a"]), a: el("Text", { content: "ok" }), loose: element });

	test("글이나 값이 있으면 버리지 않고 거부한다", () => {
		for (const element of [
			el("Text", { content: "실패 3건" }),
			el("Field", { label: "실패", value: 3 }),
			el("Table", { headers: ["a"], rows: [["1"]] }),
			el("Text", { content: { $state: "/x" } }),
		])
			expect(issuesOf(loose(element))).toEqual([
				'element "loose" has content but is in no children list the root leads to',
			]);
	});

	test("연결 안 된 묶음 안의 글도 찾는다", () => {
		const result = check({
			c: el("Card", { title: "T" }),
			s: el("Section", {}, ["x"]),
			x: el("Text", { content: "경고" }),
		});
		expect(issuesOf(result)).toEqual([expect.stringContaining('element "x" has content')]);
	});

	test("빈 요소·구분선·모양만 정한 요소는 전처럼 넘어간다", () => {
		for (const element of [el("Divider"), el("Section"), el("Fields"), el("Text", { content: " ", style: "muted" })])
			expect(loose(element).ok).toBe(true);
	});

	test("root가 없거나 children이 잘못된 카드는 그 이유만 알린다", () => {
		const text = el("Text", { content: "x" });
		expect(
			issuesOf(
				validateCard(JSON.stringify({ root: "zz", elements: { c: el("Card", { title: "T" }), x: text } })),
			).join(),
		).not.toContain("has content");
		expect(issuesOf(check({ c: { type: "Card", props: { title: "T" }, children: "x" }, x: text }))).toEqual([
			'element "c": children must be an array of element ids',
		]);
	});
});
