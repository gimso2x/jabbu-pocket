import { describe, expect, test } from "bun:test";
import { CARD_LIMITS, cardUrlIssues, chartToAscii, validateCard } from "../src/channel/card";

const el = (type: string, props: Record<string, unknown> = {}, children: string[] = []) => ({ type, props, children });
const spec = (elements: Record<string, unknown>, root = "c"): string => JSON.stringify({ root, elements });
const issues = (json: string): string[] => {
	const checked = validateCard(json);
	return checked.ok ? [] : checked.issues;
};

describe("validateCard reference graph (qa-i 34, 78, 79)", () => {
	test("a cycle is refused", () => {
		const json = spec({
			c: el("Card", { title: "t" }, ["a"]),
			a: el("Section", {}, ["b"]),
			b: el("Section", {}, ["a"]),
		});
		expect(issues(json)).toEqual([expect.stringContaining('"a" is referenced more than once')]);
	});

	test("a root self reference is refused", () => {
		expect(issues(spec({ c: el("Card", { title: "t" }, ["c"]) }))).toEqual([
			expect.stringContaining('"c" is referenced more than once'),
		]);
	});

	test("a child referenced twice is refused", () => {
		const json = spec({
			c: el("Card", { title: "t" }, ["s", "s"]),
			s: el("Section", {}, []),
		});
		expect(issues(json)).toEqual([expect.stringContaining('"s" is referenced more than once')]);
	});

	test("a tree passes", () => {
		const json = spec({
			c: el("Card", { title: "t" }, ["a", "b"]),
			a: el("Section", {}, []),
			b: el("Section", {}, []),
		});
		expect(validateCard(json).ok).toBe(true);
	});

	test("an element id with # is refused", () => {
		const json = spec({
			c: el("Card", { title: "t" }, ["leaf#0"]),
			"leaf#0": el("Text", { text: "고유 항목" }),
		});
		expect(issues(json)).toEqual([expect.stringContaining('"leaf#0" must not contain "#"')]);
	});
});

describe("chart category limit (qa-i 80)", () => {
	const chart = (count: number): string =>
		spec({
			c: el("Card", { title: "t" }, ["g"]),
			g: el("Chart", {
				title: "일별",
				chart: {
					type: "bar",
					categories: Array.from({ length: count }, (_, i) => `d${i}`),
					series: [{ name: "n", values: Array.from({ length: count }, (_, i) => i) }],
				},
			}),
		});

	test("more categories than CARD_LIMITS.chartPoints are refused", () => {
		expect(validateCard(chart(CARD_LIMITS.chartPoints)).ok).toBe(true);
		expect(issues(chart(CARD_LIMITS.chartPoints + 1))).toEqual([expect.stringContaining("categories")]);
	});

	test("chartToAscii draws each category with its series value", () => {
		const checked = validateCard(chart(2));
		if (!checked.ok) throw new Error("expected a card");
		const child = checked.card.children[0];
		if (child?.type !== "chart" || child.chart.type === "pie") throw new Error("expected a chart");
		expect(chartToAscii(child).split("\n").slice(1)).toEqual(["   | n", "d0 | 0", "d1 | 1"]);
	});
});

describe("validateCard on a huge child list (qa-q #5)", () => {
	test("a million children are judged without throwing", () => {
		const children = Array.from({ length: 1_000_000 }, (_, i) => `k${i}`);
		const json = spec({ c: el("Card", { title: "t" }, children) });
		expect(() => validateCard(json)).not.toThrow();
		expect(validateCard(json).ok).toBe(false);
	}, 30_000);
});

describe("Link urls (qa-r #21)", () => {
	// json-render's catalog has no Link element (LinkButton only lives in the removed Actions), so no spec reaches
	// validateCard with one today; the check validateCard runs on the converted card is tested on a card of its own.
	const card = (children: unknown[]) => ({ type: "card", children }) as unknown as Parameters<typeof cardUrlIssues>[0];
	const link = (url: string) => ({ type: "link", label: "x", url });

	test.each(["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd"])("a Link url %s is refused", (url) => {
		expect(cardUrlIssues(card([link(url)]))).toEqual([expect.stringContaining("must be an http(s) URL")]);
		expect(cardUrlIssues(card([{ type: "section", children: [link(url)] }]))).toEqual([
			expect.stringContaining("must be an http(s) URL"),
		]);
	});

	test("an https Link url passes, at the top and inside a Section", () => {
		expect(
			cardUrlIssues(card([link("https://x.test/a"), { type: "section", children: [link("http://x.test")] }])),
		).toEqual([]);
	});
});

describe("repeat shares a child (qa-z #36)", () => {
	const rep = { repeat: { statePath: "/items", key: "id" } };
	const withState = (elements: Record<string, unknown>): string =>
		JSON.stringify({
			root: "c",
			state: {
				items: [
					{ id: "1", n: "하나" },
					{ id: "2", n: "둘" },
				],
			},
			elements,
		});
	const item = el("Text", { content: { $item: "n" } });

	test("a child shared by a repeat parent and a plain parent passes and keeps every copy", () => {
		const checked = validateCard(
			withState({
				c: el("Card", { title: "t" }, ["a", "y"]),
				a: { ...el("Section", {}, ["x", "y"]), ...rep },
				x: item,
				y: el("Text", { content: "고정" }),
			}),
		);
		expect(checked.ok).toBe(true);
		expect(JSON.stringify(checked)).toContain("하나");
		expect(JSON.stringify(checked).match(/고정/g)).toHaveLength(3);
	});

	test("two repeat parents sharing a child are still refused: their id#n keys collide and a copy would vanish", () => {
		const json = withState({
			c: el("Card", { title: "t" }, ["a", "b"]),
			a: { ...el("Section", {}, ["x"]), ...rep },
			b: { ...el("Section", {}, ["x"]), ...rep },
			x: item,
		});
		expect(issues(json)).toEqual([expect.stringContaining('"x" is referenced more than once')]);
	});
});

describe("repeat validation (qa-ae B2)", () => {
	const build = (repeat: unknown, state: unknown = { items: [{ n: "하나" }, { n: "둘" }] }): string =>
		JSON.stringify({
			root: "c",
			state,
			elements: {
				c: el("Card", { title: "t" }, ["s"]),
				s: { ...el("Section", {}, ["x"]), repeat },
				x: el("Text", { content: { $item: "n" } }),
			},
		});

	test("a malformed repeat is refused", () => {
		const bad: unknown[] = [
			"yes",
			true,
			false,
			null,
			[],
			{},
			{ itemVar: "x" },
			{ statePath: "/nope" },
			{ statePath: "/title" },
			{ statePath: 3 },
		];
		for (const repeat of bad) expect(validateCard(build(repeat, { items: [{ n: "a" }], title: "x" })).ok).toBe(false);
	});

	test("a well-formed repeat still renders its children", () => {
		const checked = validateCard(build({ statePath: "/items", key: "n" }));
		expect(checked.ok).toBe(true);
		expect(JSON.stringify(checked)).toContain("둘");
	});
});
