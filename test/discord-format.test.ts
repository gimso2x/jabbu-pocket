import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DiscordCallError } from "../src/channel/discord-errors";
import { FENCE_RESERVE, REDELIVERED_PREFIX } from "../src/channel/text";
import * as discordCard from "../src/discord/card";
import { buttonRows } from "../src/discord/components";
import { mrkdwnToDiscord, renderDiscordParts } from "../src/discord/format";
import { renderDiscordMessages } from "../src/discord/messages";
import { formatStackedTable, renderStackedTables, stripTableHeaderMarkdown } from "../src/discord/table";
import { MESSAGE_CONTENT_LIMIT } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { AgyAccountPool } from "../src/omp/agy-account-pool";
import { redact } from "../src/redact";
import { approvalActionId } from "../src/safety/approval";
import { discordBinding, makeHome, OWNER, OWNER_DM, WaitingDiscordTransport } from "./helpers/bot-home";
import { cpuNow } from "./helpers/cpu-time";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver } from "./helpers/fake-driver";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("mrkdwnToDiscord", () => {
	test.each([
		["*a*", "**a**"],
		["앞 *굵게 쓴 말* 뒤", "앞 **굵게 쓴 말** 뒤"],
		["~a~", "~~a~~"],
		["_기울임_", "_기울임_"],
		["<https://x.y|라벨>", "[라벨](https://x.y)"],
		// A label carrying `](` must not become a link whose target is the label's URL, not the token's.
		[
			"<https://good.example|click](https://evil.example) [x>",
			"<https://good.example|click](https://evil.example) [x>",
		],
		// The same `](` in a `<!word|label>` label must not become a link either (r26 F1, D2's sibling).
		[
			"[click here <!date|me](https://evil.example)> for details",
			"[click here <!date|me](https://evil.example)> for details",
		],
		["<!date|2026-11-29> 마감", "2026-11-29 마감"],
		["<https://x.y>", "https://x.y"],
		["보기: <https://x.y/a?b=1&amp;c=2|링크>", "보기: [링크](https://x.y/a?b=1&c=2)"],
		["&lt;a&gt;", "<a>"],
		["a &amp;&amp; b", "a && b"],
		["<@123>", "<@123>"],
		["<#456>", "<#456>"],
		["<#456|일반>", "<#456>"],
		["2*3*4는 곱", "2*3*4는 곱"],
		["`*a*`", "`*a*`"],
		["```\n*a* <https://x.y|l> &lt;\n```", "```\n*a* <https://x.y|l> &lt;\n```"],
		["앞 *a* `~b~` 뒤 ~c~", "앞 **a** `~b~` 뒤 ~~c~~"],
		// A URL at the END of a bold/strike span: the closing marker is not part of the URL (a270).
		["*see https://a.b/x*", "**see https://a.b/x**"],
		["~see https://a.b/x~", "~~see https://a.b/x~~"],
		// ...but a bare URL keeps a trailing marker when no unmatched opener precedes it.
		["https://a.b/~u 끝", "https://a.b/~u 끝"],
	])("%p → %p", (input, output) => {
		expect(mrkdwnToDiscord(input)).toBe(output);
	});

	test.each(["<!here>", "<!channel>", "<!everyone>", "<!here|@here>"])("%p is plain text, never a ping", (input) => {
		const out = mrkdwnToDiscord(`알림 ${input} 끝`);
		expect(out).not.toMatch(/@(here|channel|everyone)/);
		expect(out).not.toContain("<!");
		expect(out.startsWith("알림 ")).toBe(true);
	});
});

describe("renderDiscordParts", () => {
	test("a markdown table is rendered as stacked mobile lines; text around it is kept", () => {
		const body = "표입니다\n\n| 도구 | 횟수 |\n|---|---|\n| bash | 10 |\n\n끝";
		const [part, ...rest] = renderDiscordParts(body, false);
		expect(rest).toHaveLength(0);
		expect(part).toBe("표입니다\n\n**도구**: bash\n- 횟수: 10\n\n끝");
	});

	test("a table already inside a code fence is not wrapped twice", () => {
		const body = "```\n| a | b |\n|---|---|\n```";
		expect(renderDiscordParts(body, false)).toEqual([body]);
	});

	test("a long answer splits into parts of at most 2000 characters", () => {
		const paragraph = "가나다라마바사 아자차카타파하 ".repeat(20).trim();
		const body = Array.from({ length: 30 }, (_, i) => `${i}. ${paragraph}`).join("\n\n");
		const parts = renderDiscordParts(body, true, "✅ 01:02 · 도구 3회");
		expect(parts.length).toBeGreaterThan(2);
		for (const part of parts) expect(part.length).toBeLessThanOrEqual(2000);
	});

	test("r23 F7: a bare URL straddling the boundary stays whole; one longer than a part still splits", () => {
		const url = `https://x.test/${"u".repeat(280)}`;
		const body = `${"a".repeat(1900)}${url} tail ${"b".repeat(800)}`;
		const parts = renderDiscordParts(body, false);
		expect(parts.length).toBeGreaterThan(1);
		for (const part of parts) expect(part.length).toBeLessThanOrEqual(2000);
		expect(parts.some((part) => part.includes(url))).toBe(true);
		const long = `https://x.test/${"u".repeat(2100)}`;
		const longParts = renderDiscordParts(`${"a".repeat(100)} ${long} tail`, false);
		expect(longParts.some((part) => part.includes(long))).toBe(false);
	});

	test("r23 F8: a ZWJ emoji and a combining-mark sequence straddling the boundary stay whole in one part", () => {
		const family = "👨‍👩‍👧‍👦";
		const body = `${"a".repeat(1910)}${family} tail ${"b".repeat(800)}`;
		const parts = renderDiscordParts(body, false);
		expect(parts.length).toBeGreaterThan(1);
		for (const part of parts) expect(part.length).toBeLessThanOrEqual(2000);
		expect(parts.some((part) => part.includes(family))).toBe(true);
		expect(parts.filter((part) => part.includes("👨") || part.includes("👩")).length).toBe(1);
		const comb = "e\u0301";
		const body2 = `${"a".repeat(1914)}${comb} tail ${"b".repeat(800)}`;
		const parts2 = renderDiscordParts(body2, false);
		expect(parts2.some((part) => part.includes(comb))).toBe(true);
		expect(parts2.filter((part) => part.includes("e") && part.includes("\u0301")).length).toBe(1);
	});

	test("a code fence cut by a split is closed in every part", () => {
		const code = Array.from({ length: 300 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
		const parts = renderDiscordParts(`앞\n\n\`\`\`ts\n${code}\n\`\`\`\n\n뒤`, false);
		expect(parts.length).toBeGreaterThan(1);
		for (const part of parts) {
			expect(part.length).toBeLessThanOrEqual(2000);
			expect((part.match(/```/g) ?? []).length % 2).toBe(0);
		}
	});

	test("r23 F3: an inline code span and a bold span straddling the boundary stay whole in one part", () => {
		const code = `\`${"x --verbose --all ".repeat(15).trim()}\``;
		const body = `${"a ".repeat(950)}${code} tail ${"b ".repeat(900)}`;
		const parts = renderDiscordParts(body, false);
		expect(parts.length).toBeGreaterThan(1);
		for (const part of parts) expect(part.length).toBeLessThanOrEqual(2000);
		const holder = parts.find((part) => part.includes(code));
		expect(holder).toBeDefined();
		expect(parts.filter((part) => part.includes("`")).length).toBe(1);
		const bold = `**${"강조 ".repeat(99)}강조**`;
		const body2 = `${"가 ".repeat(950)}${bold} 끝 ${"나 ".repeat(900)}`;
		const parts2 = renderDiscordParts(body2, false);
		expect(parts2.length).toBeGreaterThan(1);
		for (const part of parts2) expect(part.length).toBeLessThanOrEqual(2000);
		expect(parts2.find((part) => part.includes(bold))).toBeDefined();
		expect(parts2.filter((part) => part.includes("**")).length).toBe(1);
	});

	test("emoji (surrogate pairs) are never cut in half", () => {
		const parts = renderDiscordParts("😀".repeat(3000), false);
		expect(parts.length).toBeGreaterThan(1);
		for (const part of parts) {
			expect(part.length).toBeLessThanOrEqual(2000);
			expect(LONE_SURROGATE.test(part)).toBe(false);
		}
		expect(parts.join("")).toBe("😀".repeat(3000));
	});

	test("the redelivery mark opens only the first part and the footer closes only the last", () => {
		const body = Array.from({ length: 12 }, (_, i) => `${i} ${"내용 ".repeat(100)}`).join("\n\n");
		const parts = renderDiscordParts(body, true, "✅ 00:42");
		expect(parts.length).toBeGreaterThan(1);
		parts.forEach((part, i) => {
			expect(part.startsWith(REDELIVERED_PREFIX)).toBe(i === 0);
			expect(part.endsWith("_✅ 00:42_")).toBe(i === parts.length - 1);
			expect(part.length).toBeLessThanOrEqual(2000);
		});
		const single = renderDiscordParts("짧은 답", false, "✅ 00:01");
		expect(single).toEqual(["짧은 답\n_✅ 00:01_"]);
	});

	test("a resume re-renders the same body chunks whatever the footer became (round 14 F1)", () => {
		// A long paragraph with no line break: the cut is a hard cut at the chunk limit, so any limit change moves
		// every boundary. The first send carried a footer; after a restart the status is gone, so the resume has no
		// footer but the redelivered mark — with a per-render limit the two renders chunk differently and `sentParts`
		// then skips the wrong text (a slice is lost or posted twice).
		const body = "가".repeat(4000);
		const chunksOf = (parts: string[], redelivered: boolean, footer: string | undefined): string[] =>
			parts.map((part, i) => {
				const head = i === 0 && redelivered ? `${REDELIVERED_PREFIX}\n` : "";
				const tail = i === parts.length - 1 && footer !== undefined ? `\n_${footer}_` : "";
				expect(part.startsWith(head)).toBe(true);
				expect(part.endsWith(tail)).toBe(true);
				return part.slice(head.length, part.length - tail.length);
			});
		const footer = "✅ 00:42 · 도구 6회";
		const first = chunksOf(renderDiscordParts(body, false, footer), false, footer);
		const resumed = chunksOf(renderDiscordParts(body, true), true, undefined);
		expect(resumed).toEqual(first);
		for (const part of [...renderDiscordParts(body, false, footer), ...renderDiscordParts(body, true)]) {
			expect(part.length).toBeLessThanOrEqual(MESSAGE_CONTENT_LIMIT);
		}
	});

	test("even the longest footer the reserve covers keeps every part within 2000", () => {
		const body = "가".repeat(4000);
		for (const part of renderDiscordParts(body, false, "x".repeat(61))) {
			expect(part.length).toBeLessThanOrEqual(MESSAGE_CONTENT_LIMIT);
		}
	});

	/** No part carries a cut fence mark or a language tag torn from its fence. */
	const expectFencesWhole = (parts: string[], label: string) => {
		for (const [i, part] of parts.entries()) {
			const inner = part.replace(/^```\n/, "").replace(/\n```$/, "");
			expect(part.length, label).toBeLessThanOrEqual(MESSAGE_CONTENT_LIMIT);
			expect((part.match(/```/g) ?? []).length % 2, `${label} #${i} fences`).toBe(0);
			expect(inner.endsWith("`"), `${label} #${i} ends in a cut fence: ${JSON.stringify(inner.slice(-8))}`).toBe(false);
			expect(/^(`{1,2}js|js\b)/.test(inner), `${label} #${i} starts with a cut fence or its tag`).toBe(false);
		}
		expect(
			parts.some((part) => part.includes("```js\n")),
			`${label}: js tag on the opening fence's line`,
		).toBe(true);
	};

	test("a code fence sliding across the 2000-character boundary is never cut and keeps its js tag", () => {
		const budget = MESSAGE_CONTENT_LIMIT - FENCE_RESERVE;
		for (let at = budget - 6; at <= budget + 2; at++) {
			const parts = renderDiscordParts(`${"a".repeat(at)}\`\`\`js\nconst x = 1;\n\`\`\`\nend`, false);
			expect(parts.length, `at ${at}`).toBeGreaterThan(1);
			expectFencesWhole(parts, `at ${at}`);
		}
	});

	test("a stacked table right before a code fence: the table stays whole, the fence uncut", () => {
		const table = "| 도구 | 횟수 |\n|---|---|\n| bash | 10 |";
		const stacked = "**도구**: bash\n- 횟수: 10";
		const budget = MESSAGE_CONTENT_LIMIT - FENCE_RESERVE;
		for (let at = budget - 90; at <= budget + 2; at++) {
			const parts = renderDiscordParts(
				`${"a".repeat(at)}\n\n${table}\n\`\`\`js\nconst x = 1;\n\`\`\`\n${"끝".repeat(100)}`,
				false,
			);
			expect(parts.length, `at ${at}`).toBeGreaterThan(1);
			expectFencesWhole(parts, `at ${at}`);
			expect(
				parts.some((part) => part.includes(stacked)),
				`at ${at}: table whole`,
			).toBe(true);
		}
	});

	test("a link, timestamp and spoiler straddling the 2000-character boundary stay whole", () => {
		const budget = MESSAGE_CONTENT_LIMIT - FENCE_RESERVE;
		const constructs = [
			"[긴 링크 라벨](https://example.com/some/very/long/path?x=1)",
			"<t:1764057600:R>",
			"||스포일러 내용||",
		];
		for (const construct of constructs) {
			for (let at = budget - construct.length - 4; at <= budget + 2; at++) {
				// No spaces around the construct: the natural cut would land inside it.
				const body = `${"a".repeat(at)}${construct}${"b".repeat(100)}`;
				const parts = renderDiscordParts(body, false);
				expect(parts.length, `${construct} at ${at}`).toBeGreaterThan(1);
				for (const part of parts) expect(part.length).toBeLessThanOrEqual(2000);
				expect(
					parts.some((part) => part.includes(construct)),
					`${construct} at ${at}: whole in one part`,
				).toBe(true);
				expect(parts.join("")).toBe(body);
			}
		}
	});

	test("an emoji right before an inline construct straddling 2000 chars never splits a surrogate pair", () => {
		const budget = MESSAGE_CONTENT_LIMIT - FENCE_RESERVE;
		const constructs = [
			"[긴 링크 라벨](https://example.com/some/very/long/path?x=1)",
			"<t:1764057600:R>",
			"||스포일러 내용||",
		];
		for (const construct of constructs) {
			for (let at = budget - construct.length - 6; at <= budget; at++) {
				const body = `${"a".repeat(at)}😀${construct}${"b".repeat(100)}`;
				const parts = renderDiscordParts(body, false);
				expect(parts.length, `${construct} at ${at}`).toBeGreaterThan(1);
				for (const part of parts) {
					expect(part.length).toBeLessThanOrEqual(2000);
					expect(LONE_SURROGATE.test(part)).toBe(false);
				}
				expect(parts.some((part) => part.includes(construct))).toBe(true);
				expect(parts.join("")).toBe(body);
			}
		}
	});

	test("adjacent inline constructs straddling 2000 chars keep both whole", () => {
		const budget = MESSAGE_CONTENT_LIMIT - FENCE_RESERVE;
		const second = "[second](https://b.com/very/long/path)";
		for (const first of ["[first](https://a.com)", "||secret||"]) {
			for (let at = budget - first.length - second.length - 4; at <= budget - first.length + 2; at++) {
				const body = `${"a".repeat(at)}${first}${second}${"b".repeat(100)}`;
				const parts = renderDiscordParts(body, false);
				expect(parts.length, `${first} at ${at}`).toBeGreaterThan(1);
				for (const part of parts) expect(part.length).toBeLessThanOrEqual(2000);
				expect(parts.some((part) => part.includes(first))).toBe(true);
				expect(parts.some((part) => part.includes(second))).toBe(true);
				expect(parts.join("")).toBe(body);
			}
		}
	});

	test("logical || operators ~1500 chars apart inside a ts code fence do not force a mid-line split", () => {
		const lead = Array.from({ length: 25 }, (_, i) => `const lead_${String(i).padStart(2, "0")} = ${i};`).join("\n");
		const gap = Array.from({ length: 80 }, (_, i) => `const line_${String(i).padStart(2, "0")} = ${i};`).join("\n");
		const tail = Array.from({ length: 30 }, (_, i) => `const tail_${String(i).padStart(2, "0")} = ${i};`).join("\n");
		const body = `\`\`\`ts\n${lead}\nif (a || b) step1();\n${gap}\nif (c || d) step2();\n${tail}\n\`\`\``;
		expect(gap.length).toBeGreaterThan(1450);
		const parts = renderDiscordParts(body, false);
		expect(parts.length).toBeGreaterThan(1);
		expect((parts[0] ?? "").length).toBeGreaterThanOrEqual(1500);
		for (const part of parts) {
			expect(part.length).toBeLessThanOrEqual(2000);
			expect((part.match(/```/g) ?? []).length % 2).toBe(0);
		}
		expect(parts.some((part) => part.includes("if (a || b) step1();"))).toBe(true);
		expect(parts.some((part) => part.includes("if (c || d) step2();"))).toBe(true);
	});
});

describe("renderDiscordMessages", () => {
	const card = (title: string): string =>
		`\`\`\`card\n{"root":"c","elements":{"c":{"type":"Card","props":{"title":"${title}"},"children":[]}}}\n\`\`\``;

	test("a card whose embed rendering throws stays its fence text with an issue; the other card is still an embed", () => {
		const real = discordCard.cardToEmbed;
		const spy = spyOn(discordCard, "cardToEmbed").mockImplementation((element) => {
			if (element.title === "터짐") throw new Error("render boom");
			return real(element);
		});
		try {
			const body = `앞\n${card("터짐")}\n중간\n${card("정상")}\n뒤`;
			const parts = renderDiscordMessages(body, false);
			expect(parts.cardIssues).toEqual(["card 1: render boom"]);
			expect(parts.map((p) => p.embeds?.length ?? 0)).toEqual([0, 1, 0]);
			expect(parts[0]?.content).toBe(`앞\n${card("터짐")}\n중간`);
			expect(parts[1]?.embeds?.[0]?.title).toBe("정상");
			expect(parts[2]?.content).toBe("뒤");
			for (const part of parts) expect(part.content.length).toBeLessThanOrEqual(MESSAGE_CONTENT_LIMIT);
		} finally {
			spy.mockRestore();
		}
	});

	test("r23 F1: an unclosed card fence stays text and the valid card after it still becomes an embed", () => {
		const body = `앞\n\`\`\`card\n{"root":\n${card("정상")}\n뒤`;
		const parts = renderDiscordMessages(body, false);
		expect(parts.cardIssues).toBeUndefined();
		expect(parts.map((p) => p.embeds?.length ?? 0)).toEqual([0, 1, 0]);
		expect(parts[1]?.embeds?.[0]?.title).toBe("정상");
		expect(parts[0]?.content).toContain('```card\n{"root":');
		expect(parts[2]?.content).toBe("뒤");
	});
});

describe("qa50b K-9: tables without outer pipes", () => {
	test("a GFM table without leading/trailing pipes is stacked too", () => {
		const body = "name | value\n--- | ---\na | 1\nb | 2";
		expect(renderDiscordParts(body, false)).toEqual(["**name**: a\n- value: 1\n\n**name**: b\n- value: 2"]);
	});

	test("a line with a pipe over a plain --- rule (no pipe, one cell) stays text", () => {
		const body = "a | b\n---\n끝";
		expect(renderDiscordParts(body, false)).toEqual([body]);
	});
});

describe("renderDiscordParts qa-i low", () => {
	test("a fence opened and closed on one line does not stop a later table from being stacked", () => {
		const body = "```bash npm test```\n\n| a | b |\n| --- | --- |\n| 1 | 2 |";
		expect(renderDiscordParts(body, false)).toEqual(["```bash npm test```\n\n**a**: 1\n- b: 2"]);
	});
});

describe("stacked table rendering and header markdown stripping", () => {
	test("renders multi-row Hangul and ASCII tables as stacked row blocks", () => {
		const body = "| 도구 | 횟수 |\n|---|---|\n| bash | 10 |\n| 읽기 | 7 |";
		const [part, ...rest] = renderDiscordParts(body, false);
		expect(rest).toHaveLength(0);
		expect(part).toBe("**도구**: bash\n- 횟수: 10\n\n**도구**: 읽기\n- 횟수: 7");
	});

	test("strips inline markdown in headers while keeping inline formatting inside stacked cells", () => {
		const body = [
			"| **항목** | __상태__ | `값` | [문서](https://x.test/a_(b)) |",
			"|---|---|---|---|",
			"| **굵게** | __밑줄__ | `코드` | [이름](https://x) |",
			"| *기울임* | a__b__c | `__proto__` | ~~취소~~ |",
			"| **[링크](https://x)** | [`코드링크`](https://y) | a \\| b | _유지_ |",
		].join("\n");
		const [part] = renderDiscordParts(body, false);
		expect(part).toBe(
			[
				"**항목**: **굵게**\n- 상태: __밑줄__\n- 값: `코드`\n- 문서: [이름](https://x)",
				"**항목**: *기울임*\n- 상태: a__b__c\n- 값: `__proto__`\n- 문서: ~~취소~~",
				"**항목**: **[링크](https://x)**\n- 상태: [`코드링크`](https://y)\n- 값: a | b\n- 문서: _유지_",
			].join("\n\n"),
		);
	});

	test("omits blank trailing cells on short rows and drops extra cells past the header width", () => {
		const body = "| a | b | c |\n|---|---|---|\n| 1 |\n| 1 | 2 | 3 | 4 |";
		expect(renderDiscordParts(body, false)).toEqual(["**a**: 1\n\n**a**: 1\n- b: 2\n- c: 3"]);
	});

	test("keeps an aligned table under 2000 chars whole even when alignment expands it past original length", () => {
		const table = [
			"| col1 | col2 |",
			"|---|---|",
			`| ${"가".repeat(30)} | 1 |`,
			...Array.from({ length: 15 }, (_, i) => `| r${i} | v${i} |`),
		].join("\n");
		const prefix = "a".repeat(1900 - table.length);
		const parts = renderDiscordParts(`${prefix}\n\n${table}\n\n끝`, false);
		expect(parts.length).toBeGreaterThan(1);
		for (const part of parts) expect(part.length).toBeLessThanOrEqual(MESSAGE_CONTENT_LIMIT);
		expect(parts.some((part) => part.includes("col1") && part.includes("r14") && part.includes("v14"))).toBe(true);
	});

	test("splits an aligned table exceeding 2000 chars cleanly with closed fences per part", () => {
		const rows = Array.from({ length: 90 }, (_, i) => `| 행${String(i).padStart(2, "0")} | ${"내용".repeat(10)} |`);
		const body = ["| 번호 | 설명 |", "|---|---|", ...rows].join("\n");
		const parts = renderDiscordParts(body, false);
		expect(parts.length).toBeGreaterThan(1);
		for (const part of parts) {
			expect(part.length).toBeLessThanOrEqual(MESSAGE_CONTENT_LIMIT);
			expect((part.match(/```/g) ?? []).length % 2).toBe(0);
		}
	});
});

describe("quadratic input (qa-z #30, #33, #34)", () => {
	const SIZE = 65_536;
	const table = (cell: string): string => `| a | b |\n|---|---|\n| x | ${cell} |`;
	const elapsed = (run: () => unknown): number => {
		const start = cpuNow();
		run();
		return cpuNow() - start;
	};

	test.each(["<!a", "<#1|", "<http:a", "<https://x|"])(
		"an unclosed Slack token %p repeated to 64KB converts in bounded time",
		(unit) => {
			const text = unit.repeat(Math.ceil(SIZE / unit.length));
			expect(elapsed(() => mrkdwnToDiscord(text))).toBeLessThan(250);
		},
	);

	test("an unclosed token still converts when it is closed", () => {
		expect(mrkdwnToDiscord("<!here> <!subteam^S1|@dev> <#9|x>")).toBe("here @dev <#9>");
	});

	test.each(["[", "**a ", "__a ", "`a", "[a]("])(
		"a table cell of %p repeated to 64KB renders in bounded time",
		(unit) => {
			const cell = unit.repeat(Math.ceil(SIZE / unit.length));
			expect(elapsed(() => renderDiscordMessages(table(cell), false))).toBeLessThan(250);
		},
	);

	test("a 10000-character underscore cell renders instead of overflowing the stack", () => {
		const out = renderDiscordMessages(table("_".repeat(10_000)), false);
		expect(out.length).toBeGreaterThan(0);
	});

	test("header markdown is still stripped inside the span caps", () => {
		const out = renderDiscordMessages(
			"| **굵게** `코드` [라벨](https://x.y) __밑줄__ | b |\n|---|---|\n| x | y |",
			false,
		);
		expect(out[0]?.content).toContain("**굵게 코드 라벨 밑줄**: x");
	});
});

describe("renderDiscordMessages copy blocks", () => {
	const copy = (text: string): string => `\`\`\`copy\n${text}\n\`\`\``;
	const contents = (body: string, redelivered = false, footer?: string): string[] =>
		renderDiscordMessages(body, redelivered, footer).map((part) => part.content);

	test("a copy fence stays inline as a code block in the same message with surrounding text", () => {
		const id = "/resolve discord:1234567890123456789/9876543210987654321";
		const body = `앞 글\n${copy(id)}\n뒷 글`;
		expect(contents(body)).toEqual([body]);
	});

	test("several copy fences stay in one text message; only cards become separate embeds", () => {
		const card = '```card\n{"root":"c","elements":{"c":{"type":"Card","props":{"title":"T"},"children":[]}}}\n```';
		const parts = renderDiscordMessages(`${copy("a")}\n${card}\n${copy("b c")}\n${copy("d")}`, false);
		expect(parts.map((p) => (p.embeds ? "embed" : p.content))).toEqual([
			copy("a"),
			"embed",
			`${copy("b c")}\n${copy("d")}`,
		]);
	});

	test("blank and over-long copy fences stay inline and chunk within MESSAGE_CONTENT_LIMIT", () => {
		const long = "x".repeat(MESSAGE_CONTENT_LIMIT + 1);
		expect(contents(`가\n${copy("")}\n나`)).toEqual([`가\n${copy("")}\n나`]);
		const out = contents(copy(long));
		expect(out.length).toBeGreaterThan(1);
		expect(out.every((part) => part.length <= MESSAGE_CONTENT_LIMIT)).toBe(true);
		const fit = copy("x".repeat(1900));
		expect(contents(fit)).toEqual([fit]);
	});

	test("a plain code block stays inside its text message", () => {
		expect(contents("가\n```\nlog\n```\n나")).toEqual(["가\n```\nlog\n```\n나"]);
	});

	test("a copy fence inside another fence is not cut out", () => {
		const body = `\`\`\`\`md\n${copy("a")}\n\`\`\`\``;
		expect(contents(body)).toEqual([body]);
	});

	test("redelivered line and footer attach directly to the message containing a copy fence", () => {
		expect(contents(copy("cmd"), true, "3s")).toEqual([`${REDELIVERED_PREFIX}\n${copy("cmd")}\n_3s_`]);
		expect(contents(`${copy("cmd")}\n끝`, false, "3s")).toEqual([`${copy("cmd")}\n끝\n_3s_`]);
		expect(contents(`시작\n${copy("cmd")}`, true)).toEqual([`${REDELIVERED_PREFIX}\n시작\n${copy("cmd")}`]);
	});
});

describe("discord-mobile-ui", () => {
	const tempDirs: string[] = [];
	const cleanups: Array<() => Promise<void> | void> = [];

	const makeTempDir = (prefix: string): string => trackedTempDir(tempDirs, prefix);

	afterEach(async () => {
		while (cleanups.length > 0) {
			const fn = cleanups.pop();
			if (fn !== undefined) await fn();
		}
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function writeAgyAccountsFixture(
		root: string,
		orderText: string,
		names: readonly string[],
	): {
		accDir: string;
		geminiDir: string;
	} {
		const accDir = join(root, "agy-accounts");
		const geminiDir = join(root, "gemini");
		mkdirSync(accDir, { recursive: true });
		mkdirSync(geminiDir, { recursive: true });
		writeFileSync(join(accDir, "order"), orderText);
		for (const name of names) {
			writeFileSync(join(accDir, `${name}.token`), JSON.stringify({ fake: `tok-${name}` }), { mode: 0o600 });
		}
		return { accDir, geminiDir };
	}

	describe("1. Discord 모바일 stacked 표 변환", () => {
		test("한글·ASCII·이모지 다열 표를 빈 셀·빈 행을 건너뛰어 행별 블록으로 변환한다", () => {
			const md = [
				"| **항목** | `상태` | [비고](https://x.test) |",
				"|---|---|---|",
				"| bash | ✅ 10회 | ok |",
				"|   |   |   |",
				"| **read** | ⚠️ |   |",
			].join("\n");
			const out = renderStackedTables(md);
			expect(out.text).toBe("**항목**: bash\n- 상태: ✅ 10회\n- 비고: ok\n\n**항목**: **read**\n- 상태: ⚠️");
			expect(out.spans).toHaveLength(1);
		});

		test("r23 F2: GFM tables with 1–2 hyphen delimiters stack like 3-hyphen ones", () => {
			for (const delim of ["|--|--|", "|---|--|", "|-|-|"]) {
				const md = ["| 이름 | 설명 |", delim, "| 가 | 나 |"].join("\n");
				expect(renderStackedTables(md).text).toBe("**이름**: 가\n- 설명: 나");
			}
			// A 3-dash delimiter with alignment markers still stacks.
			expect(renderStackedTables("| 이름 | 설명 |\n|:--|--:|\n| 가 | 나 |").text).toBe("**이름**: 가\n- 설명: 나");
		});

		test("데이터 행이 없는 헤더 전용 표와 3개 이상 백틱 셀, 펜스 안 표를 안전하게 처리한다", () => {
			expect(stripTableHeaderMarkdown("**이름** · `[링크](https://a_(b))`")).toBe("이름 · [링크](https://a_(b))");
			expect(formatStackedTable(["이름", "상태"], [])).toBe("**이름** · **상태**");
			const fenced = "```\n| a | b |\n|---|---|\n| 1 | 2 |\n```";
			expect(renderStackedTables(fenced).text).toBe(fenced);
			const ticks = renderStackedTables("| col | code |\n|---|---|\n| x | ```` |").text;
			expect(ticks).not.toContain("```");
			expect(ticks).toContain("**col**: x");
		});

		test("2000자 이하 표는 한 메시지로 유지하고 2000자를 넘는 큰 표는 행 경계에서 나눈다", () => {
			const shortRows = Array.from({ length: 12 }, (_, i) => `| 행${i} | 값${i} |`);
			const shortMd = ["| 항목 | 값 |", "|---|---|", ...shortRows].join("\n");
			const shortParts = renderDiscordParts(shortMd, false);
			expect(shortParts).toHaveLength(1);
			expect(shortParts[0]?.length).toBeLessThanOrEqual(2000);

			const longRows = Array.from(
				{ length: 65 },
				(_, i) => `| r${String(i).padStart(2, "0")} | ${"가나다라".repeat(8)} |`,
			);
			const longMd = ["| 번호 | 내용 |", "|---|---|", ...longRows].join("\n");
			const longParts = renderDiscordParts(longMd, false);
			expect(longParts.length).toBeGreaterThan(1);
			for (const part of longParts) expect(part.length).toBeLessThanOrEqual(2000);
			expect(longParts.join("\n")).toContain("**번호**: r64");
		});
	});

	describe("2. 버튼 컴포넌트 직렬화", () => {
		test("buttonRows는 5개씩 행을 나누고 6행째와 너무 긴 custom_id를 거부한다", () => {
			const buttons = (count: number) =>
				Array.from({ length: count }, (_, i) => ({ actionId: `b${i}`, label: `${i}` }));
			expect(buttonRows([{ actionId: "b1", label: "확인", style: "primary" }])).toEqual([
				{ type: 1, components: [{ type: 2, custom_id: "b1", label: "확인", style: 1 }] },
			]);
			expect(buttonRows(buttons(21))).toHaveLength(5);
			expect(() => buttonRows(buttons(26))).toThrow(DiscordCallError);
			expect(() => buttonRows([{ actionId: "x".repeat(101), label: "a" }])).toThrow(DiscordCallError);
		});
	});

	test("AgyAccountPool.clearBlocked는 계정 하나나 전체의 차단을 풀고 다시 읽어도 유지된다", () => {
		const agyRoot = makeTempDir("jabbu-agy-reset-");
		const { accDir, geminiDir } = writeAgyAccountsFixture(
			agyRoot,
			"acct1 agy/gemini-4-neon\nacct2 agy/gemini-4-neon\n",
			["acct1", "acct2"],
		);
		const openPool = () =>
			new AgyAccountPool({
				config: () => ({ dir: accDir }),
				statePath: join(agyRoot, "agy-state.json"),
				geminiDir,
				now: () => 1_000_000,
			});
		const pool = openPool();
		pool.markExhausted("acct1", 2_000_000);
		pool.markExhausted("acct2", 2_000_000);
		expect(pool.clearBlocked("acct1", 1_000_000)).toEqual(["acct1"]);
		const reloaded = openPool();
		expect(reloaded.isBlocked("acct1")).toBe(false);
		expect(reloaded.isBlocked("acct2")).toBe(true);
		expect(reloaded.clearBlocked("*", 1_000_000)).toEqual(["acct2"]);
		expect(openPool().isBlocked("acct2")).toBe(false);
	});

	// Cards the removed command picker posted before the update are still in the chat with live controls.
	test("지운 고르기 카드의 메뉴와 버튼을 누르면 만료 안내만 오너에게 보이고 카드·모델은 그대로다", async () => {
		const home = makeHome("jabbu-old-picker-");
		cleanups.push(() => home.remove());
		const transport = new WaitingDiscordTransport();
		const drivers: FakeOmpDriver[] = [];
		const lines: string[] = [];
		const daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			log: createLogger({ sink: (line) => lines.push(line), clock: { now: () => Date.now() }, redact }),
			driverFactory: (_originKey, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir });
				drivers.push(driver);
				return driver;
			},
		});
		await daemon.start();
		cleanups.push(() => daemon.stop());
		// An interaction id older than 14 minutes is answered in the channel, so each click carries a snowflake of now.
		const snowflake = (n: number): string => String((BigInt(Date.now() - 1_420_070_400_000) << 22n) + BigInt(n));

		const clicks = [
			{ custom_id: "jabbu:picker:sel:abc", component_type: 3, values: ["2"] },
			...["ok", "next", "prev", "cancel"].map((op) => ({ custom_id: `jabbu:picker:${op}:abc`, component_type: 2 })),
		];
		for (const [i, data] of clicks.entries()) {
			const before = transport.calls.length;
			await transport.emitInteraction({
				id: snowflake(i),
				application_id: "600000000000000000",
				type: 3,
				token: `tok-${i}`,
				channel_id: OWNER_DM,
				user: { id: OWNER, username: "owner" },
				data,
				message: { id: "710000000000000009", channel_id: OWNER_DM },
			});
			const fresh = transport.calls.slice(before);
			expect(fresh.filter((call) => call.method === "followupInteraction")).toMatchObject([
				{ content: expect.stringContaining("만료된 버튼입니다"), flags: 64 },
			]);
			expect(fresh.filter((call) => call.method === "createMessage" || call.method === "editMessage")).toEqual([]);
		}
		// A settled approval card clicked again is not a removed picker: no "명령을 다시 보내세요" after an approved command.
		const before = transport.calls.length;
		await transport.emitInteraction({
			id: snowflake(clicks.length),
			application_id: "600000000000000000",
			type: 3,
			token: "tok-approve",
			channel_id: OWNER_DM,
			user: { id: OWNER, username: "owner" },
			data: { custom_id: approvalActionId("approve", OWNER_DM, "710000000000000009"), component_type: 2 },
			message: { id: "710000000000000009", channel_id: OWNER_DM },
		});
		expect(lines.filter((line) => line.includes("event=action_ignored") && line.includes("approval"))).toHaveLength(1);
		expect(transport.calls.slice(before).filter((call) => call.method === "followupInteraction")).toEqual([]);
		expect(drivers).toEqual([]);
		expect(lines.filter((line) => line.includes("level=error"))).toEqual([]);
	});
});
