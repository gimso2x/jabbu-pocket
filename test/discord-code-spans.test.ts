import { describe, expect, test } from "bun:test";
import { findLinkSpans } from "../src/channel/fence";
import { clampFenceRuns, outsideCode } from "../src/discord/code-spans";
import { mrkdwnToDiscord } from "../src/discord/format";
import { closerCheck } from "../src/discord/opener-count";

describe("discord-code-spans", () => {
	/**
	 * Direct coverage for the code-span scanner behind `format.ts`: what it calls
	 * code is never rewritten, what it calls plain always is, and clamping only
	 * ever inserts ZWSP. The fuzz loop is bounded and seeded: 20k cases run in
	 * well under a second.
	 */

	let seed = 0xc0de1234;
	function rnd(): number {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		return seed / 0x7fffffff;
	}
	const longestBacktickRun = (text: string): number =>
		Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
	const longestTildeRun = (text: string): number => Math.max(0, ...(text.match(/~+/g) ?? []).map((run) => run.length));
	const alphabet = ["`", "\\", "\n", "a", "가", " ", "~", "*", "```", "``", "x", "\t", "|"];

	function gen(): string {
		const n = Math.floor(rnd() * 24);
		let s = "";
		for (let i = 0; i < n; i++) s += alphabet[Math.floor(rnd() * alphabet.length)];
		return s;
	}

	describe("outsideCode", () => {
		test("identity over 20k backtick/escape/fence soups: never loses or reorders a byte", () => {
			for (let i = 0; i < 20_000; i++) {
				const text = gen();
				expect(outsideCode(text, (x) => x)).toBe(text);
			}
		});

		test("convert never touches fenced or inline code", () => {
			const mask = (plain: string) => plain.replace(/[a-z]/g, "#");
			expect(outsideCode("```\nconst a = 1;\n```\nhello", mask)).toBe("```\nconst a = 1;\n```\n#####");
			// a 4-backtick fence wraps 3-backtick lines: everything inside stays verbatim
			expect(outsideCode("````\n```\nnested\n```\n````\ntail", mask)).toBe("````\n```\nnested\n```\n````\n####");
			expect(outsideCode("pre `inline code` post", mask)).toBe("### `inline code` ####");
			// an unclosed fence keeps the rest of the message verbatim
			expect(outsideCode("```\nunclosed stays\nverbatim", mask)).toBe("```\nunclosed stays\nverbatim");
			// a run closes only on an unescaped run of the exact same length
			expect(outsideCode("`a` b ``c`` d", mask)).toBe("`a` # ``c`` #");
		});

		test("an escaped opener is not an opener: the whole line converts", () => {
			const mask = (plain: string) => plain.replace(/[a-z]/g, "#");
			expect(outsideCode("\\`escaped` plain", mask)).toBe("\\`#######` #####");
		});
	});

	describe("clampFenceRuns", () => {
		test("no run reaches the cap, and stripping ZWSP restores the input", () => {
			for (let i = 0; i < 20_000; i++) {
				const text = gen();
				const cap = 2 + Math.floor(rnd() * 4);
				const clamped = clampFenceRuns(text, cap);
				expect(longestBacktickRun(clamped)).toBeLessThan(cap);
				expect(longestTildeRun(clamped)).toBeLessThan(cap);
				expect(clamped.replaceAll("\u200B", "")).toBe(text);
			}
		});

		test("a run exactly at the cap is split once, shorter runs pass through", () => {
			expect(clampFenceRuns("````x``", 4)).toBe("```\u200B`x``");
			expect(clampFenceRuns("```x`", 4)).toBe("```x`");
			expect(clampFenceRuns("~~~~x~~", 4)).toBe("~~~\u200B~x~~");
			expect(clampFenceRuns("~~~x~", 4)).toBe("~~~x~");
		});
	});
});

describe("tilde code fences", () => {
	test("text inside a tilde fence is left untouched by mrkdwnToDiscord", () => {
		const body = "~~~js\nconst tag = '<!here>';  // ~a~ *b* &lt;\n~~~";
		expect(mrkdwnToDiscord(body)).toBe(body);
	});

	test("a longer tilde fence is closed only by an equal or longer tilde run, and backtick fences are unchanged", () => {
		const seen: string[] = [];
		const text = "a\n~~~~\n~~~\nraw\n~~~~\nafter\n```\nin\n```\nend";
		outsideCode(text, (plain) => {
			seen.push(plain);
			return plain;
		});
		expect(seen).toEqual(["a", "after", "end"]);
		// A backtick fence is not closed by tildes, nor a tilde fence by backticks.
		const mixed: string[] = [];
		outsideCode("```\n~~~\nx\n~~~\n```\nout\n~~~\n```\nx\n~~~\nz", (plain) => {
			mixed.push(plain);
			return plain;
		});
		expect(mixed).toEqual(["out", "z"]);
	});
});

describe("URL tail with a span closer", () => {
	const unit = "*https://e.com/a/b* ";

	test("keeps the closer outside the URL exactly as before", () => {
		expect(mrkdwnToDiscord("*see https://a/b*")).toBe("**see https://a/b**");
		expect(mrkdwnToDiscord("~gone https://a/b~ and https://c/d~")).toBe("~~gone https://a/b~~ and https://c/d~");
		expect(mrkdwnToDiscord("https://a/b* x")).toBe("https://a/b* x");
		const one = mrkdwnToDiscord(unit);
		expect(mrkdwnToDiscord(unit.repeat(5))).toBe(one.repeat(5));
	});

	test("an escaped star before the URL is a literal, never an opener", () => {
		expect(mrkdwnToDiscord("\\* https://a/b*")).toBe("\\* https://a/b*");
		expect(mrkdwnToDiscord("*a* \\* https://a/b*")).toBe("**a** \\* https://a/b*");
		expect(mrkdwnToDiscord("\\*https://a/b*")).toBe("\\*https://a/b*");
	});

	test("closerCheck skips escaped openers, and only escaped ones", () => {
		const isCloser = closerCheck();
		expect(isCloser("\\* https://a/b*", 3, "*")).toBe(false);
		expect(isCloser("*a* \\* https://a/b*", 7, "*")).toBe(false);
		expect(isCloser("\\\\* https://a/b*", 4, "*")).toBe(true);
		expect(isCloser("*see https://a/b*", 5, "*")).toBe(true);
		expect(isCloser("https://a/b*", 0, "*")).toBe(false);
	});

	test("a 128KB body of such URLs converts in linear time", () => {
		const n = Math.ceil(131072 / unit.length);
		const started = performance.now();
		const out = mrkdwnToDiscord(unit.repeat(n));
		const elapsed = performance.now() - started;
		expect(out).toBe(mrkdwnToDiscord(unit).repeat(n));
		expect(elapsed).toBeLessThan(1000);
	});
});

describe("findLinkSpans URL bound", () => {
	const URL_MAX = 4096;
	const link = (urlLen: number): string => `[a](${"u".repeat(urlLen)})`;

	test("a URL of exactly the maximum length is a link and one longer is not", () => {
		expect(findLinkSpans(link(URL_MAX))).toEqual([[0, 4 + URL_MAX + 1]]);
		expect(findLinkSpans(link(URL_MAX + 1))).toEqual([]);
	});

	test("a closing paren beyond the bound does not hide a later link", () => {
		const text = `[a](${"u".repeat(URL_MAX + 5)} [b](x)`;
		expect(findLinkSpans(text)).toEqual([[URL_MAX + 10, URL_MAX + 10 + 6]]);
	});

	test("1MB of unclosed link openers is scanned in linear time", () => {
		const text = "[a](".repeat(262144);
		const started = performance.now();
		expect(findLinkSpans(text)).toEqual([]);
		expect(performance.now() - started).toBeLessThan(1000);
	});
});
