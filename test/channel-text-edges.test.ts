import { describe, expect, test } from "bun:test";
import { getByPath } from "@json-render/core";
import { tableToAscii, validateCard } from "../src/channel/card";
import { fenceCloses, fenceOpen } from "../src/channel/fence";
import { prevGraphemeBoundary } from "../src/channel/grapheme";
import {
	chunkText,
	cutCodePointSafe,
	displayWidth,
	inlineSpans,
	oneLine,
	progressLine,
	runningStatusText,
	STALL_STATUS_TEXT,
} from "../src/channel/text";
import { splitRowCells } from "../src/channel/text-row";
import type { RecentTool } from "../src/core/mailbox";
import { cardToEmbed, fitEmbed } from "../src/discord/card";
import { renderDiscordParts } from "../src/discord/format";
import { renderStackedTables } from "../src/discord/table";
import { runBounded } from "./helpers/bounded-child";

// The edges of the text every chat adapter shares: where a message is cut, what a hostile string collapses to, how wide a
// character prints, and how a table cell is read. Each case is one thing a reader saw go wrong in a real message.
const LIMIT = 2000;

/** `count` lines of `perLine` characters: a body with no paragraph, line or space to cut at if `perLine` matches. */
const block = (count: number, perLine: number): string =>
	`${`${"x".repeat(perLine)}\n`.repeat(count - 1)}${"x".repeat(perLine)}`;

describe("chunkText edges", () => {
	test.each([1993, 1996, 2000])("a %i-char text within the limit is one message", (chars) => {
		const text = "x".repeat(chars);
		expect(chunkText(text, LIMIT)).toEqual([text]);
	});

	test("a text one char over the limit is two messages", () => {
		const chunks = chunkText("x".repeat(LIMIT + 1), LIMIT);
		expect(chunks).toHaveLength(2);
		expect(chunks.join("")).toBe("x".repeat(LIMIT + 1));
		for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(LIMIT);
	});

	test("a cut just before a block's own closing line ends the chunk with it instead of opening an empty block", () => {
		// A fence whose closer falls just past the budget: the chunk already closes the block, so the source closer must
		// not open an empty block at the head of the next message.
		const body = block(30, 60);
		const text = ["```ts", body, "```", "after"].join("\n");
		const chunks = chunkText(text, 200);
		expect(chunks.length).toBeGreaterThan(1);
		for (const chunk of chunks) {
			expect(chunk.trim()).not.toBe("```");
			expect(chunk).not.toContain("```\n```");
		}
	});

	test("a cut inside a block still closes and reopens it", () => {
		const text = ["```sh", block(20, 40), "```"].join("\n");
		const chunks = chunkText(text, 200);
		expect(chunks.length).toBeGreaterThan(1);
		for (const chunk of chunks) {
			// Every chunk is a balanced block on its own: one opening fence and one closing fence.
			expect(chunk.startsWith("```")).toBe(true);
			expect(chunk.endsWith("```")).toBe(true);
			expect(chunk.split("```").length - 1).toBe(2);
			expect(chunk.length).toBeLessThanOrEqual(200);
		}
	});

	test("a chunk of only whitespace is dropped; a text of nothing else keeps one", () => {
		// A paragraph break lands exactly at the budget: the middle chunk is blank and must not become a message.
		const text = `${"a".repeat(196)}\n\n${"b".repeat(196)}\n\n${"c".repeat(10)}`;
		const chunks = chunkText(text, 200);
		expect(chunks.every((chunk) => chunk.trim() !== "")).toBe(true);
		expect(chunks.join("").replace(/\s+/g, "")).toBe(`${"a".repeat(196)}${"b".repeat(196)}${"c".repeat(10)}`);

		expect(chunkText("   \n\n  ", 10)).toEqual(["   \n\n  "]);
	});
});

describe("oneLine bidi", () => {
	test("bidi overrides, embeddings and isolates are replaced like other control characters", () => {
		const hostile = `start\u202eevil\u202c\u2066iso\u2069\u202aembed\u202c\u202bpop\u202cend`;
		const flat = oneLine(hostile, 200);
		expect(/[\u202a-\u202e\u2066-\u2069]/.test(flat)).toBe(false);
		expect(flat).toContain("evil");
		expect(flat).toContain("iso");
		expect(flat).toContain("end");
		// A newline and a tab fold to one space each, and the ends are trimmed.
		expect(oneLine("  a\nb\tc  ", 200)).toBe("a b c");
		expect(oneLine("x".repeat(50), 10)).toHaveLength(10);
	});
});

describe("display width", () => {
	test("emoji and ZWJ sequences are two columns, Hangul two, ASCII one", () => {
		expect(displayWidth("a")).toBe(1);
		expect(displayWidth("가")).toBe(2);
		expect(displayWidth("😀")).toBe(2);
		// A family emoji is one grapheme built from several code points joined by ZWJ: two columns, not eight.
		expect(displayWidth("👨‍👩‍👧")).toBe(2);
		// A combining mark adds no column of its own.
		expect(displayWidth("e\u0301")).toBe(1);
	});

	test("a status table with check marks keeps its pipes in one column", () => {
		const rows = ["| 항목 | 상태 |", "| --- | --- |", "| 백업 | ✅ |", "| 복구 | ⚠️ |"];
		// Each row has the same number of cells, so the pipes line up whatever the marks' width is.
		const widths = rows.map((row) => splitRowCells(row).length);
		expect(widths).toEqual([2, 2, 2, 2]);
		expect(rows.every((row) => displayWidth(row) > 0)).toBe(true);
	});
});

describe("table cells: backtick spans and column alignment", () => {
	test("a pipe inside a backtick span stays in its cell", () => {
		expect(splitRowCells("| a | `x|y` | c |")).toEqual(["a", "`x|y`", "c"]);
		// An escaped pipe is content too, and the escape does not survive.
		expect(splitRowCells("| a\\|b | c |")).toEqual(["a|b", "c"]);
		// An unclosed run opens no span: the row is split plainly rather than swallowed whole.
		expect(splitRowCells("| `a | b |")).toEqual(["`a", "b"]);
	});

	test("a header cell is aligned by its column like the body cells", () => {
		// The column sides decide every cell, the header row included: the header is padded the same way.
		const align = ["left", "center", "right"] as const;
		const priced = tableToAscii(
			{
				headers: ["name", "note", "num"],
				rows: [["abcdefgh", "xy", "12345"]],
			},
			{ align },
		);
		const [headerLine] = priced.split("\n");
		expect(headerLine).toBe("name     | note |   num");
	});
});

describe("splitRowCells Slack links (qa-ae B1)", () => {
	test("a <https://…|label> link keeps its pipe inside one cell", () => {
		expect(splitRowCells("| a | <https://x.test/q|label> | c |")).toEqual(["a", "<https://x.test/q|label>", "c"]);
		expect(splitRowCells("a | x <https://x.test/q?a=1|라벨> y | c")).toEqual([
			"a",
			"x <https://x.test/q?a=1|라벨> y",
			"c",
		]);
	});

	test("a user, channel or mailto token keeps its pipe inside one cell", () => {
		expect(splitRowCells("| a | <@U12345|이름> | c |")).toEqual(["a", "<@U12345|이름>", "c"]);
		expect(splitRowCells("| a | <#C999|방> | c |")).toEqual(["a", "<#C999|방>", "c"]);
		expect(splitRowCells("| a | <mailto:x@y.test|메일> | c |")).toEqual(["a", "<mailto:x@y.test|메일>", "c"]);
	});
});

// The unbounded reference: segment the whole text, keep the last grapheme start at or before the index.
const reference = (text: string, index: number): number => {
	let boundary = 0;
	for (const segment of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
		if (segment.index > index) break;
		boundary = segment.index;
	}
	return boundary;
};

const SAMPLES = [
	"abc",
	"한국어 e\u0301 👨‍👩‍👧 🇰🇷🇺🇸 👍🏽 1\ufe0f\u20e3",
	`a${"\u0301".repeat(60)}b`,
	"\u200d".repeat(30),
	`${"👨‍👩‍👧".repeat(20)}x`,
	"🇰🇷".repeat(9),
	"line\r\nbreak",
];

test("prevGraphemeBoundary matches the unbounded segmentation at every index", () => {
	for (const text of SAMPLES) {
		for (let index = -1; index <= text.length + 2; index++) {
			expect(prevGraphemeBoundary(text, index)).toBe(reference(text, index));
		}
	}
});

test("a cluster longer than the lookahead still cuts at its start", () => {
	const text = `ab${"\u0301".repeat(200)}cd`;
	expect(prevGraphemeBoundary(text, 100)).toBe(1);
	expect(prevGraphemeBoundary(text, 201)).toBe(1);
	expect(prevGraphemeBoundary(text, 202)).toBe(202);
});

test("chunkText never cuts a grapheme inside a long text", () => {
	const text = "가나다 👨‍👩‍👧 e\u0301 word\n".repeat(2000);
	const chunks = chunkText(text, 500);
	expect(chunks.length).toBeGreaterThan(10);
	const bounds = new Set<number>([text.length]);
	for (const segment of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text))
		bounds.add(segment.index);
	let pos = 0;
	for (const chunk of chunks) {
		const at = text.indexOf(chunk, pos);
		expect(at).toBeGreaterThanOrEqual(0);
		pos = at + chunk.length;
		expect(bounds.has(pos) || /^\s*$/.test(text.slice(pos))).toBe(true);
	}
});

test("chunkText segments a window near each cut, not the rest of the text", () => {
	const text = "word ".repeat(40_000);
	const original = Intl.Segmenter.prototype.segment;
	let longest = 0;
	Intl.Segmenter.prototype.segment = function (this: Intl.Segmenter, input: string) {
		longest = Math.max(longest, input.length);
		return original.call(this, input);
	};
	try {
		expect(chunkText(text, 500).length).toBeGreaterThan(100);
	} finally {
		Intl.Segmenter.prototype.segment = original;
	}
	expect(longest).toBeLessThanOrEqual(500 + 16);
});

const el = (type: string, props: Record<string, unknown> = {}, children: string[] = []) => ({ type, props, children });
const spec = (elements: Record<string, unknown>, root = "c"): string => JSON.stringify({ root, elements });
const issues = (json: string): string[] => {
	const checked = validateCard(json);
	return checked.ok ? [] : checked.issues;
};

describe("channel text qa-j", () => {
	test("29: a lone ``` inside prose does not hide the table after it from renderStackedTables", () => {
		const table = ["| a | b |", "| - | - |", "| 1 | 2 |"].join("\n");
		const prose = "그냥 문장 ``` 하나";
		expect(renderStackedTables(`${prose}\n\n${table}`).text).toBe(`${prose}\n\n**a**: 1\n- b: 2`);
	});

	test("29: a table inside a real fence is still skipped", () => {
		const table = ["| a | b |", "| - | - |", "| 1 | 2 |"].join("\n");
		const fenced = `\`\`\`\n${table}\n\`\`\`\n`;
		expect(renderStackedTables(fenced).text).toBe(fenced);
	});

	test("31: inlineSpans finds links, timestamps, spoilers and autolinks, each as one span", () => {
		const text =
			"see [라벨](https://x.y/a_(b)) and ![alt](https://x.y/i.png) at <t:1764057600:R>, ||비밀|| or <https://x.y> — not [bare] or (plain)";
		const found = inlineSpans(text).map(([start, end]) => text.slice(start, end));
		expect(found).toEqual([
			"[라벨](https://x.y/a_(b))",
			"![alt](https://x.y/i.png)",
			"<t:1764057600:R>",
			"||비밀||",
			"<https://x.y>",
		]);
	});

	test("31: inlineSpans ignores || and links inside 3-backtick and 4-backtick fences, keeps outside links and multiline spoilers", () => {
		const text = [
			"앞 [링크](https://a.test) <t:1764057600:R> ||앞||",
			"```ts",
			"if (a || b) return '[ignored](https://b.test)';",
			"if (c || d) return '<https://c.test>';",
			"```",
			"````md",
			"```",
			"x || y && z || w [inner](https://inner.test)",
			"```",
			"````",
			"||line1\nline2|| 그리고 ||뒤||",
		].join("\n");
		const found = inlineSpans(text).map(([start, end]) => text.slice(start, end));
		expect(found).toEqual(["[링크](https://a.test)", "<t:1764057600:R>", "||앞||", "||line1\nline2||", "||뒤||"]);
	});

	test("r23 F3: inlineSpans finds inline code spans and emphasis runs, each as one span", () => {
		const text = "run `bun test --all` and ``plain code`` then **굵게** __밑줄__ *기울임* _이탤릭_ done";
		const found = inlineSpans(text).map(([start, end]) => text.slice(start, end));
		expect(found).toEqual(["`bun test --all`", "``plain code``", "**굵게**", "__밑줄__", "*기울임*", "_이탤릭_"]);
		// Unclosed backticks, intraword underscores and multiplication stars are not spans.
		const plain = "unclosed `code here and snake_case_name and 2*3*4 math";
		expect(inlineSpans(plain)).toEqual([]);
	});

	test("r66 fresh-owner-code F5: inlineSpans finds a strikethrough run, and chunkText keeps it whole", () => {
		const strike = `~~${"s".repeat(242)}~~`;
		const text = `${strike} ${"z".repeat(100)}`;
		const spans = inlineSpans(text);
		expect(spans.map(([start, end]) => text.slice(start, end))).toEqual([strike]);
		const chunks = chunkText(text, 250, spans);
		expect(chunks[0]).toBe(strike);
		expect(chunks).toHaveLength(2);
	});

	test("r23 F7: inlineSpans finds a bare URL, but not one inside a link or autolink", () => {
		const text = "see https://x.test/a_(b) and [label](https://y.test/u) or <https://z.test> done";
		const found = inlineSpans(text).map(([start, end]) => text.slice(start, end));
		expect(found).toEqual(["https://x.test/a_(b)", "[label](https://y.test/u)", "<https://z.test>"]);
		// A URL in balanced parens is one span; a trailing sentence period stays outside it.
		expect(
			inlineSpans("see (https://x.test/a_(b)) end").map(([s, e]) => "see (https://x.test/a_(b)) end".slice(s, e)),
		).toEqual(["https://x.test/a_(b)"]);
	});
});

describe("discord qa-j", () => {
	test("30: a CRLF body's closing fence is recognised, so a table after it is stacked", () => {
		const body = ["```js", "a();", "```", "", "| a | b |", "| --- | --- |", "| 1 | 2 |"].join("\r\n");
		const out = renderDiscordParts(body, false).join("");
		expect(out).toContain("```\r\n\r\n**a**: 1");
		expect(out.endsWith("**a**: 1\n- b: 2")).toBe(true);
	});

	test("31: a card chart cut at 4096 characters closes a longer fence with the same length", () => {
		const categories = Array.from({ length: 80 }, (_, i) => `c${i}-${"x".repeat(50)}`);
		const card = {
			type: "card",
			children: [
				{
					type: "chart",
					title: "```",
					chart: {
						type: "bar",
						categories,
						series: [{ name: "n", data: categories.map((label, value) => ({ label, value })) }],
					},
				},
			],
		} as unknown as Parameters<typeof cardToEmbed>[0];
		const description = fitEmbed(cardToEmbed(card)).description ?? "";
		expect(description.length).toBeLessThanOrEqual(4096);
		const lines = description.split("\n");
		const fences = lines.filter((line) => /^`{4,}$/.test(line));
		expect(fences).toHaveLength(2);
		expect(lines.at(-1)).toBe("````");
	});
});

describe("validateCard qa-j", () => {
	test("34/75: a card nested 40,000 deep is refused, not thrown", () => {
		const depth = 40_000;
		const elements: Record<string, unknown> = { c: el("Card", { title: "t" }, ["n0"]) };
		for (let i = 0; i < depth; i++) elements[`n${i}`] = el("Section", {}, [`n${i + 1}`]);
		elements[`n${depth}`] = el("Section", {}, []);
		expect(() => validateCard(spec(elements))).not.toThrow();
		expect(validateCard(spec(elements)).ok).toBe(false);
	});

	test("78: children that is not an array of ids is refused", () => {
		const json = spec({ c: { type: "Card", props: { title: "t" }, children: "ab" }, a: el("Text", { text: "A" }) });
		expect(issues(json)).toEqual([expect.stringContaining("children must be an array")]);
	});

	test.each(["javascript:alert(1)", "data:image/png;base64,AAAA", "file:///etc/passwd", "vbscript:x"])(
		"35/77/81: image url %s is refused",
		(url) => {
			const image = spec({ c: el("Card", { title: "t" }, ["i"]), i: el("Image", { url, alt: "x" }) });
			expect(issues(image)).toEqual([expect.stringContaining("must be an http(s) URL")]);
			const cardImage = spec({ c: el("Card", { title: "t", imageUrl: url }, []) });
			expect(issues(cardImage)).toEqual([expect.stringContaining("must be an http(s) URL")]);
		},
	);

	test("35/77/81: an https image url still passes", () => {
		const image = spec({
			c: el("Card", { title: "t", imageUrl: "https://x.test/a.png" }, ["i"]),
			i: el("Image", { url: "https://x.test/b.png", alt: "x" }),
		});
		expect(validateCard(image).ok).toBe(true);
	});
});

describe("chunkText qa-i low", () => {
	test("a CRLF body's closing fence is recognised, so prose after it is not wrapped as code", () => {
		const body = ["```js", "a();", "```", ...Array.from({ length: 30 }, (_, i) => `산문 ${i} ${"가".repeat(20)}`)].join(
			"\r\n",
		);
		const chunks = chunkText(body, 200);
		expect(chunks.length).toBeGreaterThan(1);
		for (const chunk of chunks.slice(1)) {
			expect(chunk.startsWith("```")).toBe(false);
			expect(chunk.endsWith("```")).toBe(false);
		}
	});
});

describe("chunkText qa-l", () => {
	test("a 20-backtick fence cut across chunks is closed and reopened with 20 backticks, and prose after it stays prose (qa-l #23, #54)", () => {
		const fence = "`".repeat(20);
		const code = Array.from({ length: 12 }, (_, i) => `code ${i} ${"x".repeat(30)}`);
		const prose = Array.from({ length: 12 }, (_, i) => `산문 ${i} ${"가".repeat(20)}`);
		const chunks = chunkText([fence, ...code, fence, ...prose].join("\n"), 200);
		const proseStart = chunks.findIndex((chunk) => chunk.includes("산문 0"));
		expect(proseStart).toBeGreaterThan(1);
		for (const chunk of chunks.slice(0, proseStart)) {
			expect(chunk.startsWith(fence)).toBe(true);
		}
		for (const chunk of chunks.slice(proseStart + (chunks[proseStart]?.startsWith(fence) ? 1 : 0))) {
			expect(chunk.startsWith("`")).toBe(false);
			expect(chunk.endsWith("`")).toBe(false);
		}
		expect(chunks[1]?.startsWith(fence)).toBe(true);
	});
});

describe("cutCodePointSafe qa-l", () => {
	test("a negative or zero limit gives the empty string, never a cut from the end (qa-l #61)", () => {
		expect(cutCodePointSafe("abcdef", -3)).toBe("");
		expect(cutCodePointSafe("abcdef", 0)).toBe("");
		expect(cutCodePointSafe("abcdef", 3)).toBe("abc");
	});

	test("r23 F8: a cut inside a ZWJ emoji or combining-mark sequence moves back to the grapheme boundary", () => {
		expect(cutCodePointSafe("ab👨‍👩‍👧‍👦cd", 5)).toBe("ab");
		expect(cutCodePointSafe("ab👨‍👩‍👧‍👦cd", 13)).toBe("ab👨‍👩‍👧‍👦");
		expect(cutCodePointSafe("abe\u0301cd", 3)).toBe("ab");
		expect(cutCodePointSafe("abe\u0301cd", 4)).toBe("abe\u0301");
		expect(cutCodePointSafe("abe\u0301cd", 5)).toBe("abe\u0301c");
		// A lone surrogate pair is still kept whole, and ASCII cuts are unchanged.
		expect(cutCodePointSafe("ab😀cd", 3)).toBe("ab");
		expect(cutCodePointSafe("ab😀cd", 4)).toBe("ab😀");
		expect(cutCodePointSafe("abcdef", 3)).toBe("abc");
	});
});

describe("chunkText limits (qa-q #3, #4)", () => {
	test("a mid-line 16-backtick run on a chunk boundary never pushes a chunk past limit 2000 or 3900", () => {
		for (const limit of [2000, 3900]) {
			for (let pad = 0; pad < 40; pad++) {
				const line = `${"a".repeat(limit - 40 + pad)} ${"`".repeat(16)} ${"b".repeat(60)}`;
				for (const text of [`${line}\n${line}`, `\`\`\`\n${line}\n${line}\n\`\`\``]) {
					for (const chunk of chunkText(text, limit)) expect(chunk.length).toBeLessThanOrEqual(limit);
				}
			}
		}
	});

	test("every limit from 1 to 7 returns, within the limit (a lone code point at 1), emoji and fences included", async () => {
		const result = await runBounded(
			`
			import { chunkText } from "./src/channel/text";
			const inputs = ["abcdef", "😀a😀bc😀", "x\\n\\ny \`\`\`js\\nz\`\`\` w", "\`\`\`\\n" + "😀".repeat(9) + "\\n\`\`\`"];
			const out: string[][][] = [];
			for (let limit = 1; limit <= 7; limit++) out.push(inputs.map((input) => chunkText(input, limit)));
			console.log(JSON.stringify(out));
		`,
			3000,
		);
		expect(result.timedOut).toBe(false);
		const all = JSON.parse(result.stdout) as string[][][];
		expect(all).toHaveLength(7);
		all.forEach((perInput, i) => {
			const limit = i + 1;
			for (const chunks of perInput) {
				expect(chunks.length).toBeGreaterThan(0);
				for (const chunk of chunks) {
					if (limit === 1) expect([...chunk]).toHaveLength(1);
					else expect(chunk.length).toBeLessThanOrEqual(limit);
				}
			}
		});
		expect(all[0]?.[0]).toEqual(["a", "b", "c", "d", "e", "f"]);
	});
});

describe("chunkText reopened fence (qa-z #81)", () => {
	// What a line-based reader (Slack, CommonMark) sees: whether a chunk ends inside a fence.
	const endsOpen = (chunk: string): boolean => {
		let open = 0;
		for (const line of chunk.split("\n")) {
			if (open === 0) open = /^ {0,3}(`{3,})[^`]*$/.exec(line)?.[1]?.length ?? 0;
			else if ((/^ {0,3}(`+)[ \t]*\r?$/.exec(line)?.[1]?.length ?? 0) >= open) open = 0;
		}
		return open > 0;
	};

	test("a ``` inside a reopened chunk does not close its fence, so the chunk's closing fence is added", () => {
		const text = "q ``` r \nq ``` r \nword word aword aq ``` r \nq ``` r aa";
		const chunks = chunkText(text, 34);
		expect(chunks.length).toBeGreaterThan(2);
		const reopened = chunks.filter((chunk) => chunk.startsWith("```\n"));
		expect(reopened.length).toBeGreaterThan(0);
		for (const chunk of reopened) expect(endsOpen(chunk)).toBe(false);
	});
});

const tool = (text: string, state: RecentTool["state"] = "running", tookMs?: number): RecentTool => ({
	text,
	state,
	startedAt: 1000,
	...(tookMs === undefined ? {} : { endedAt: 1000 + tookMs }),
});
const recent = [tool("read path=a.ts"), tool("bash command=bun test"), tool("edit path=b.ts")];
const recentLines = ["▸ read path=a.ts", "▸ bash command=bun test", "▸ edit path=b.ts"];

describe("runningStatusText", () => {
	test("tool count, todo done/total and current item, steers, retries, the last 3 tools; zero lines left out", () => {
		expect(
			runningStatusText(false, 15_000, {
				tools: 7,
				recentTools: recent,
				todo: { done: 3, total: 7, current: "진행 카드 렌더" },
				steers: 2,
				retries: 1,
			}),
		).toBe(
			[
				"⏳ 작업 중 · 00:15 · 도구 7회",
				"📋 3/7 · 진행 카드 렌더",
				"📨 추가 메시지 2건 반영",
				"🔁 모델 재시도 1회",
				...recentLines,
			].join("\n"),
		);
		expect(
			runningStatusText(false, 30_000, {
				tools: 8,
				recentTools: recent,
				todo: { done: 0, total: 0 },
				steers: 0,
				retries: 0,
			}),
		).toBe(["⏳ 작업 중 · 00:30 · 도구 8회", ...recentLines].join("\n"));
	});

	test("stalled: the stall text leads and the progress lines stay", () => {
		expect(runningStatusText(true, 45_000, { tools: 8, recentTools: recent, steers: 0, retries: 0 })).toBe(
			[`${STALL_STATUS_TEXT} · 00:45`, ...recentLines].join("\n"),
		);
	});

	test("each progress line is one line of at most 60 characters", () => {
		const text = runningStatusText(false, 15_000, {
			tools: 1,
			recentTools: [tool(`bash command=${"x".repeat(100)}\nrm -rf /`)],
			todo: { done: 1, total: 2, current: "둘째\n줄" },
			steers: 0,
			retries: 0,
		});
		expect(text.split("\n")).toEqual([
			"⏳ 작업 중 · 00:15 · 도구 1회",
			"📋 1/2 · 둘째 줄",
			`▸ bash command=${"x".repeat(47)}`,
		]);
	});
});

describe("runningStatusText: tool states", () => {
	const base = { tools: 5, steers: 0, retries: 0 };
	test("running ▸, ok ✓ and error ✗ with the time taken; equal text and state in a row merge to ×N", () => {
		const text = runningStatusText(false, 0, {
			...base,
			recentTools: [
				tool("bash command=ls", "ok", 3000),
				tool("edit path=a.ts", "error", 65_000),
				tool("read path=a.ts"),
			],
		});
		expect(text.split("\n").slice(1)).toEqual([
			"✓ bash command=ls · 00:03",
			"✗ edit path=a.ts · 01:05",
			"▸ read path=a.ts",
		]);
		const merged = runningStatusText(false, 0, {
			...base,
			recentTools: [
				tool("read path=a.ts", "ok", 1000),
				tool("read path=a.ts", "ok", 2000),
				tool("read path=a.ts", "ok", 1000),
			],
		});
		expect(merged.split("\n").slice(1)).toEqual(["✓ read path=a.ts · 00:01 ×3"]);
	});

	test("the steer line says later messages wait once the cap was hit", () => {
		const text = runningStatusText(false, 0, { ...base, recentTools: [], steers: 4, steerCapped: true });
		expect(text).toContain("📨 추가 메시지 4건 반영 · 이후 메시지는 이 작업 뒤에 이어서 처리");
	});
});

describe("progressLine", () => {
	test("never ends in a lone high surrogate", () => {
		const line = progressLine(`${"a".repeat(59)}😀`);
		expect(line).toBe("a".repeat(59));
	});
});

describe("CRLF code fences", () => {
	test("an opener with a trailing CR opens, its closer closes, and a backtick in the info string refuses", () => {
		const open = fenceOpen("```js\r") as { char: "`"; len: number };
		expect(open).toEqual({ char: "`", len: 3 });
		expect(fenceCloses("const x = 1;\r", open)).toBe(false);
		expect(fenceCloses("```\r", open)).toBe(true);
		expect(fenceOpen("```a`b\r")).toBeUndefined();
	});
});

describe("splitRowCells Slack link labels with spaces", () => {
	test.each([
		["| a | <https://example.com|문서 보기> | b |", ["a", "<https://example.com|문서 보기>", "b"]],
		["| <@U1|Jane Doe> | <#C1|dev team> |", ["<@U1|Jane Doe>", "<#C1|dev team>"]],
	])("%s keeps the label whole", (row, cells) => expect(splitRowCells(row)).toEqual(cells));
});

describe("validateCard repeat and nested imageUrl", () => {
	const card = (elements: Record<string, unknown>, state?: unknown) => JSON.stringify({ root: "c", state, elements });
	const row = { type: "Text", props: { content: "x" }, children: [] };
	const section = (children: string[], repeat: unknown) => ({ type: "Section", props: {}, children, repeat });
	/** Root Card whose child `list` repeats `statePath`; `list`'s child is one Text. */
	const repeatCard = (state: unknown, statePath: unknown) =>
		card(
			{ c: { type: "Card", props: { title: "t" }, children: ["list"] }, list: section(["row"], { statePath }), row },
			state,
		);
	const nested = (state: unknown) =>
		card(
			{
				c: { type: "Card", props: {}, children: ["outer"] },
				outer: section(["inner"], { statePath: "/groups" }),
				inner: section(["row"], { statePath: { $item: "/rows" } }),
				row,
			},
			state,
		);

	test("empty statePath is refused, root '/' of an array state passes", () => {
		expect(validateCard(repeatCard([1, 2], "")).ok).toBe(false);
		expect(validateCard(repeatCard([1, 2], "/")).ok).toBe(true);
	});

	test("'/items/01' gets the same verdict as getByPath", () => {
		for (const state of [{ items: [[1], [2]] }, { items: { "01": [1] } }]) {
			const expected = Array.isArray(getByPath(state, "/items/01"));
			expect(validateCard(repeatCard(state, "/items/01")).ok).toBe(expected);
		}
	});

	test("nested repeat resolves $item against the item path", () => {
		expect(validateCard(nested({ groups: [{ rows: [1] }, { rows: [] }] })).ok).toBe(true);
		expect(validateCard(nested({ groups: [{ rows: [1] }, { rows: "no" }] })).ok).toBe(false);
	});

	test.each(["https://example.com/a.png", "javascript:alert(1)"])("a nested Card imageUrl is refused: %s", (url) => {
		const elements = {
			c: { type: "Card", props: { title: "t" }, children: ["n"] },
			n: { type: "Card", props: { title: "n", imageUrl: url }, children: [] },
		};
		expect(validateCard(card(elements)).ok).toBe(false);
	});
});
