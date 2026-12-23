import { describe, expect, test } from "bun:test";
import { chartToAscii, tableToAscii, validateCard } from "../src/channel/card";
import { graphIssues, repeatIssues, reservedIds } from "../src/channel/card-graph";
import { cpuNow } from "./helpers/cpu-time";

const el = (type: string, props: Record<string, unknown> = {}, children: string[] = []) => ({ type, props, children });
const chartSpec = (extra: Record<string, unknown>, type = "bar"): string =>
	JSON.stringify({
		root: "c",
		elements: {
			c: el("Card", {}, ["p"]),
			p: el("Chart", {
				title: "t",
				chart: {
					type,
					categories: ["a"],
					series: [{ name: "s", values: [1] }],
					...extra,
				},
			}),
		},
	});

describe("validateCard chart axis labels", () => {
	test("an xLabel or yLabel over 20 UTF-16 units is rejected with an issue naming the field", () => {
		const long = "x".repeat(21);
		for (const field of ["xLabel", "yLabel"] as const) {
			const result = validateCard(chartSpec({ [field]: long }));
			expect(result.ok).toBe(false);
			const issues = result.ok ? [] : result.issues;
			expect(issues.some((issue) => issue.includes(field) && issue.includes("21"))).toBe(true);
			expect(issues.some((issue) => /\bcharacters\b/.test(issue))).toBe(false);
		}
		for (const type of ["bar", "line"]) {
			const both = validateCard(chartSpec({ xLabel: long, yLabel: long }, type));
			expect(both.ok).toBe(false);
			const issues = both.ok ? [] : both.issues;
			expect(issues.some((issue) => issue.includes("xLabel"))).toBe(true);
			expect(issues.some((issue) => issue.includes("yLabel"))).toBe(true);
		}
	});

	test("labels of exactly 20 units validate", () => {
		const exact = "y".repeat(20);
		expect(validateCard(chartSpec({ xLabel: exact, yLabel: exact })).ok).toBe(true);
	});
});

describe("tableToAscii padding cap", () => {
	test("one huge header does not pad every short row to its width", () => {
		const huge = "x".repeat(50_000);
		const rows = Array.from({ length: 100 }, () => ["y"]);
		const out = tableToAscii({ headers: [huge], rows });
		expect(out.length).toBeLessThan(50_000 + 100 * 500 + 1000);
		expect(out.startsWith(huge)).toBe(true);
	});

	test("a long cell in one column of a two-column table caps padding and rule width", () => {
		const huge = "z".repeat(10_000);
		const rows = [[huge, "b"], ...Array.from({ length: 100 }, () => ["y", "c"])];
		const out = tableToAscii({ headers: ["h1", "h2"], rows }, { rule: true });
		expect(out.length).toBeLessThan(10_000 + 100 * 500 + 1000);
		expect(out.split("\n")[1]).toBe(`${"-".repeat(120)}-+-${"-".repeat(2)}`);
		expect(out).toContain(`y${" ".repeat(119)} | c`);
	});

	test("columns within the cap keep exact padding", () => {
		expect(tableToAscii({ headers: ["ab", "c"], rows: [["d", "efg"]] }, { rule: true })).toBe(
			"ab | c\n---+----\nd  | efg",
		);
	});
});

describe("chartToAscii", () => {
	test("a bar chart with valid labels renders its title over an aligned table", () => {
		const result = validateCard(chartSpec({ xLabel: "cat", yLabel: "val" }));
		if (!result.ok) throw new Error(result.issues.join("; "));
		const chart = result.card.children.find((child) => child.type === "chart");
		if (chart?.type !== "chart") throw new Error("no chart child");
		const lines = chartToAscii(chart).split("\n");
		expect(lines[0]).toBe("t");
		expect(lines[1]).toBe("cat | s");
		expect(lines[2]).toBe("a   | 1");
	});
});

describe("validateCard repeat expansion limit", () => {
	const run = (spec: unknown) => {
		const start = cpuNow();
		const result = validateCard(JSON.stringify(spec));
		return { result, ms: cpuNow() - start, issues: result.ok ? [] : result.issues };
	};
	const repeatEl = (statePath: unknown, children: string[]) => ({
		type: "Card",
		props: {},
		children,
		repeat: { statePath },
	});

	test("a same-path nested repeat chain is rejected quickly with the offending id and the limit", () => {
		const depth = 100;
		const elements: Record<string, unknown> = {};
		for (let i = 0; i < depth; i++) elements[`r${i}`] = repeatEl("/items", [`r${i + 1}`]);
		elements[`r${depth}`] = el("Text", { text: "x" });
		const { result, ms, issues } = run({
			root: "r0",
			elements,
			state: { items: Array.from({ length: 1000 }, (_, i) => i) },
		});
		expect(result.ok).toBe(false);
		expect(ms).toBeLessThan(1000);
		expect(issues.some((m) => /element "r\d+"/.test(m) && m.includes("repeat expansion exceeds limit (4000)"))).toBe(
			true,
		);
	});

	test("a repeat with a huge items array is rejected quickly with its element id", () => {
		const { result, ms, issues } = run({
			root: "r",
			elements: { r: repeatEl("/items", ["leaf"]), leaf: el("Text", { content: "x" }) },
			state: { items: new Array(2_000_000).fill(0) },
		});
		expect(result.ok).toBe(false);
		expect(ms).toBeLessThan(1000);
		expect(issues.some((m) => m.includes('element "r"') && m.includes("(4000)"))).toBe(true);
	});

	test("a repeat with empty children and a huge items array is rejected, not walked per item", () => {
		const { result, ms, issues } = run({
			root: "r",
			elements: { r: { ...repeatEl("/items", []), props: { title: "t" } } },
			state: { items: new Array(2_000_000).fill(0) },
		});
		expect(issues).toEqual(['element "r": repeat expansion exceeds limit (4000)']);
		expect(result.ok).toBe(false);
		expect(ms).toBeLessThan(1000);
	});

	test("a non-repeat element with an over-limit children array is rejected with its element id", () => {
		const { result, issues } = run({
			root: "c",
			elements: { c: el("Card", {}, new Array(4001).fill("missing")) },
		});
		expect(result.ok).toBe(false);
		expect(issues.some((m) => m.includes('element "c"') && m.includes("(4000)"))).toBe(true);
	});

	test("a huge children array is rejected without reading its elements", () => {
		let reads = 0;
		const huge = new Proxy(new Array(2_000_000).fill("missing"), {
			get(target, prop, receiver) {
				if (typeof prop === "string" && /^\d+$/.test(prop)) reads++;
				return Reflect.get(target, prop, receiver);
			},
		});
		const spec = { root: "c", elements: { c: el("Card", {}, huge) } };
		expect(reservedIds(spec)).toEqual([]);
		const issues = [...graphIssues(spec), ...repeatIssues(spec)];
		expect(issues.some((m) => m.includes('element "c"') && m.includes("(4000)"))).toBe(true);
		expect(reads).toBe(0);
	});

	test("repeatIssues accepts nested 50x50 and 100x20 expansions quickly", () => {
		for (const [rows, cells] of [
			[50, 50],
			[100, 20],
		] as const) {
			const start = cpuNow();
			const issues = repeatIssues({
				root: "outer",
				elements: {
					outer: repeatEl("/rows", ["inner"]),
					inner: repeatEl({ $item: "cells" }, ["leaf"]),
					leaf: el("Text", { content: "x" }),
				},
				state: { rows: Array.from({ length: rows }, () => ({ cells: new Array(cells).fill(0) })) },
			});
			expect(issues).toEqual([]);
			expect(cpuNow() - start).toBeLessThan(1000);
		}
	});

	test("a nested repeat of 20x20 expansions still validates", () => {
		const { result } = run({
			root: "outer",
			elements: {
				outer: repeatEl("/rows", ["inner"]),
				inner: repeatEl({ $item: "cells" }, ["leaf"]),
				leaf: el("Text", { content: "x" }),
			},
			state: { rows: Array.from({ length: 20 }, () => ({ cells: new Array(20).fill(0) })) },
		});
		expect(result.ok).toBe(true);
	});
});
