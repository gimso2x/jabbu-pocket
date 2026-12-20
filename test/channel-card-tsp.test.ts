import { describe, expect, test } from "bun:test";
import { MAX_CARDS } from "../src/channel/card";
import { extractTspCards, MAX_TSP_CARD_BYTES } from "../src/channel/card-tsp";
import { conversationFromRecords } from "../src/dashboard/thread-conversation";

const el = (type: string, props: Record<string, unknown> = {}, children: string[] = []) => ({ type, props, children });
const spec = (elements: Record<string, unknown>, root = "c"): string => JSON.stringify({ root, elements });
const fence = (json: string): string => `\`\`\`card\n${json}\n\`\`\``;

const simpleCard = (title: string, content = "본문"): string =>
	spec({
		c: el("Card", { title }, ["t"]),
		t: el("Text", { content }),
	});

describe("extractTspCards", () => {
	test("AC-1: maps every supported card component and tone to Tern TSP v1 nodes", () => {
		const full = fence(
			spec({
				c: el("Card", { title: "요약", subtitle: "부제", tone: "ok" }, [
					"s",
					"f",
					"tb",
					"pie",
					"bar",
					"d",
					"ln",
					"im",
					"plain",
					"bold",
					"muted",
				]),
				s: el("Section", {}, ["st"]),
				st: el("Text", { content: "섹션 본문" }),
				f: el("Fields", {}, ["a", "b"]),
				a: el("Field", { label: "성공", value: "12" }),
				b: el("Field", { label: "실패", value: 1 }),
				tb: el("Table", { headers: ["이름", "값"], rows: [["a", "1"]] }),
				pie: el("Chart", {
					title: "비중",
					chart: {
						type: "pie",
						segments: [
							{ label: "A", value: 3 },
							{ label: "B", value: 1 },
						],
					},
				}),
				bar: el("Chart", {
					title: "추이",
					chart: {
						type: "bar",
						categories: ["월", "화"],
						series: [{ name: "건수", values: [2, 5] }],
					},
				}),
				d: el("Divider"),
				ln: el("Link", { label: "문서", url: "https://example.com/docs" }),
				im: el("Image", { url: "https://example.com/img.png", alt: "그림" }),
				plain: el("Text", { content: "평문" }),
				bold: el("Text", { content: "굵게", style: "bold" }),
				muted: el("Text", { content: "흐림", style: "muted" }),
			}),
		);
		const lines = fence(
			spec({
				c: el("Card", { title: "선 그래프" }, ["line", "area"]),
				line: el("Chart", {
					title: "라인",
					chart: { type: "line", categories: ["1", "2", "3"], series: [{ name: "p50", values: [10, 20, 30] }] },
				}),
				area: el("Chart", {
					title: "영역",
					chart: { type: "area", categories: ["1", "2"], series: [{ name: "p95", values: [40, 50] }] },
				}),
			}),
		);
		const { cards, issues } = extractTspCards(`${full}\n${lines}`);
		expect(issues).toEqual([]);
		expect(cards).toEqual([
			{
				k: "card",
				p: { head: "요약", meta: "부제", status: "done" },
				c: [
					{ k: "section", c: [{ k: "text", p: { text: "섹션 본문" } }] },
					{
						k: "kv",
						p: {
							items: [
								{ k: "성공", v: "12" },
								{ k: "실패", v: "1" },
							],
						},
					},
					{
						k: "table",
						p: {
							cols: [
								{ id: "c0", head: "이름" },
								{ id: "c1", head: "값" },
							],
							rows: [{ id: "r0", cells: { c0: "a", c1: "1" } }],
						},
					},
					{
						k: "chart",
						p: {
							kind: "donut",
							summary: "비중",
							series: [
								{ value: 3, label: "A" },
								{ value: 1, label: "B" },
							],
						},
					},
					{
						k: "chart",
						p: {
							kind: "bars",
							summary: "추이",
							labels: ["월", "화"],
							series: [{ label: "건수", values: [2, 5] }],
						},
					},
					{ k: "rule" },
					{ k: "text", p: { spans: [{ t: "문서", href: "https://example.com/docs" }] } },
					{ k: "text", p: { spans: [{ t: "그림", href: "https://example.com/img.png" }] } },
					{ k: "text", p: { text: "평문" } },
					{ k: "text", p: { spans: [{ t: "굵게", s: "strong" }] } },
					{ k: "text", p: { spans: [{ t: "흐림", s: "muted" }] } },
				],
			},
			{
				k: "card",
				p: { head: "선 그래프" },
				c: [
					{
						k: "chart",
						p: {
							kind: "line",
							summary: "라인",
							labels: ["1", "2", "3"],
							series: [{ label: "p50", values: [10, 20, 30] }],
						},
					},
					{
						k: "chart",
						p: {
							kind: "area",
							summary: "영역",
							labels: ["1", "2"],
							series: [{ label: "p95", values: [40, 50] }],
						},
					},
				],
			},
		]);
	});

	test("AC-1: tone maps ok→done, danger→error, warn→pending, info→omitted", () => {
		const statuses: Array<[string, string | undefined]> = [
			["ok", "done"],
			["danger", "error"],
			["warn", "pending"],
			["info", undefined],
		];
		for (const [tone, status] of statuses) {
			const body = fence(
				spec({
					c: el("Card", { title: "t", tone }, ["x"]),
					x: el("Text", { content: "x" }),
				}),
			);
			const { cards, issues } = extractTspCards(body);
			expect(issues).toEqual([]);
			expect(cards).toEqual([
				{
					k: "card",
					p: status === undefined ? { head: "t" } : { head: "t", status },
					c: [{ k: "text", p: { text: "x" } }],
				},
			]);
		}
	});

	test("AC-1: invalid and oversized cards are skipped and recorded in issues", () => {
		const malformed = fence("{not json");
		const unknown = fence(spec({ c: el("Card", { title: "t" }, ["x"]), x: el("Unknown", {}) }));
		const oversized = fence(
			spec({
				c: el("Card", { title: "큰 카드" }, ["t"]),
				t: el("Text", { content: "x".repeat(MAX_TSP_CARD_BYTES + 100) }),
			}),
		);
		const valid = fence(simpleCard("정상"));
		const all = extractTspCards([valid, malformed, oversized].join("\n"));
		expect(all.cards).toEqual([{ k: "card", p: { head: "정상" }, c: [{ k: "text", p: { text: "본문" } }] }]);
		expect(all.issues).toHaveLength(2);
		expect(all.issues[0]?.startsWith("card 2:")).toBe(true);
		expect(all.issues[1]?.startsWith("card 3:")).toBe(true);
		expect(all.issues[1]).toContain(String(MAX_TSP_CARD_BYTES));
		const badSpec = extractTspCards(unknown);
		expect(badSpec.cards).toEqual([]);
		expect(badSpec.issues[0]?.startsWith("card 1:")).toBe(true);
	});

	test("AC-1: MAX_CARDS keeps only the first three card fences", () => {
		const body = [1, 2, 3, 4, 5].map((n) => fence(simpleCard(`카드 ${n}`, `본문 ${n}`))).join("\n");
		const { cards, issues } = extractTspCards(body);
		expect(issues).toEqual([]);
		expect(cards).toHaveLength(MAX_CARDS);
		expect(cards.map((card) => card.p?.head)).toEqual(["카드 1", "카드 2", "카드 3"]);
	});
});

describe("thread-conversation TSP cards", () => {
	const assistant = (text: string) => ({
		type: "message",
		id: "a1",
		timestamp: "2026-12-20T00:00:00.000Z",
		message: { role: "assistant", content: [{ type: "text", text }] },
	});

	test("AC-1: cards are extracted after masking the assistant text", () => {
		const card = fence(
			spec({
				c: el("Card", { title: "연락처" }, ["t"]),
				t: el("Text", { content: "alice@example.com / xoxb-TEST-0" }),
			}),
		);
		const page = conversationFromRecords([assistant(`확인했습니다.\n${card}`)], true);
		const part = page.turns[0]?.parts[0];
		expect(part?.kind).toBe("text");
		if (part?.kind !== "text") return;
		expect(part.text).toContain("[PII]");
		expect(part.text).toContain("[REDACTED]");
		expect(part.text).not.toContain("alice@example.com");
		expect(part.cards).toHaveLength(1);
		const serialized = JSON.stringify(part.cards);
		expect(serialized).toContain("[PII]");
		expect(serialized).toContain("[REDACTED]");
		expect(serialized).not.toContain("alice@example.com");
		expect(serialized).not.toContain("xoxb-TEST-0");
	});

	test("AC-1: damaged card JSON is rejected and adds no cards field", () => {
		const page = conversationFromRecords([assistant(`본문\n${fence("{broken")}`)], true);
		const part = page.turns[0]?.parts[0];
		expect(part?.kind).toBe("text");
		if (part?.kind !== "text") return;
		expect("cards" in part).toBe(false);
		expect(part.text).toContain("```card");
	});

	test("AC-1: no valid card keeps the part shape without cards", () => {
		const page = conversationFromRecords([assistant("카드 없는 응답")], true);
		const part = page.turns[0]?.parts[0];
		expect(part).toEqual({ kind: "text", text: "카드 없는 응답" });
	});
});
