import { describe, expect, test } from "bun:test";
import { validateCard } from "../src/channel/card";
import { chunkText, inlineSpans } from "../src/channel/text";
import { cardToEmbed, fitEmbed } from "../src/discord/card";
import { renderDiscordParts } from "../src/discord/format";
import { renderStackedTables } from "../src/discord/table";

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
