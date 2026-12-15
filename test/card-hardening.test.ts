import { describe, expect, test } from "bun:test";
import { chartToAscii, tableToAscii, validateCard } from "../src/channel/card";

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
