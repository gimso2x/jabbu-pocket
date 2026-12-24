import { describe, expect, test } from "bun:test";
import { CARD_LIMITS, validateCard } from "../src/channel/card";
import { loadJsonRender } from "../src/channel/card-graph";
import { renderDiscordMessages } from "../src/discord/messages";

const TOO_MANY_ROWS = "t: at most 100 rows including the header";
const TOO_MANY_COLUMNS = "t: at most 50 columns";

const spec = (props: Record<string, unknown>, state?: Record<string, unknown>): string =>
	JSON.stringify({
		root: "c",
		elements: {
			c: { type: "Card", props: { title: "T" }, children: ["t"] },
			t: { type: "Table", props },
		},
		...(state === undefined ? {} : { state }),
	});
const names = (n: number): string[] => Array.from({ length: n }, (_, i) => `h${i}`);
const many = <T>(n: number, value: T): T[] => Array.from({ length: n }, () => value);
const issuesOf = (json: string): string[] => {
	const result = validateCard(json);
	return result.ok ? [] : result.issues;
};
const table = (props: Record<string, unknown>): unknown => {
	const result = validateCard(spec(props));
	return result.ok ? result.card.children[0] : result.issues;
};

/** How often the table's cell builder looks into its rows while the props are parsed. */
function rowLookups(headers: string[], rowCount: number): number {
	let lookups = 0;
	const row = new Proxy<Record<string, unknown>>(
		{},
		{
			ownKeys: (target) => {
				lookups += 1;
				return Reflect.ownKeys(target);
			},
			getOwnPropertyDescriptor: (target, key) => {
				lookups += 1;
				return Reflect.getOwnPropertyDescriptor(target, key);
			},
		},
	);
	loadJsonRender(CARD_LIMITS).components.Table.props.safeParse({
		headers: { held: headers },
		rows: many(rowCount, row),
	});
	return lookups;
}

describe("card table size is checked before cells are built", () => {
	test("no row is read when there are too many rows or columns", () => {
		expect(rowLookups(names(3000), 99)).toBe(0);
		expect(rowLookups(names(2), 1000)).toBe(0);
		expect(rowLookups(names(51), 1)).toBe(0);
		expect(rowLookups(names(2), 1)).toBeGreaterThan(0);
	});

	test("3000 headers with 1000 empty object rows are refused with the two size issues only", () => {
		expect(issuesOf(spec({ headers: names(3000), rows: many(1000, {}) }))).toEqual([TOO_MANY_ROWS, TOO_MANY_COLUMNS]);
	});

	test("50 columns pass and 51 are refused, for array rows, object rows and no rows", () => {
		const full = (n: number) => Object.fromEntries(names(n).map((name) => [name, "v"]));
		for (const rows of [[many(50, "v")], [full(50)], []])
			expect(validateCard(spec({ headers: names(50), rows })).ok).toBe(true);
		for (const rows of [[many(51, "v")], [full(51)], []])
			expect(issuesOf(spec({ headers: names(51), rows }))).toEqual([TOO_MANY_COLUMNS]);
	});

	test("an array row longer than the column limit is refused, however few the headers", () => {
		expect(issuesOf(spec({ headers: ["A"], rows: [many(100_000, "v")] }))).toEqual([TOO_MANY_COLUMNS]);
		expect(issuesOf(spec({ headers: ["A"], rows: [["x", "y"]] }))).toEqual(["t: row 0 has 2 cells, expected 1"]);
	});

	test("rows counted with the header: 99 data rows pass, 100 are refused, also from state", () => {
		expect(validateCard(spec({ headers: ["A"], rows: many(99, ["v"]) })).ok).toBe(true);
		expect(issuesOf(spec({ headers: ["A"], rows: many(100, ["v"]) }))).toEqual([TOO_MANY_ROWS]);
		const state = spec({ headers: ["A"], rows: { $state: "/rows" } }, { rows: many(100, { A: 1 }) });
		expect(issuesOf(state)).toEqual([TOO_MANY_ROWS]);
	});

	test("object rows with different keys per row are refused by the row count", () => {
		const rows = Array.from({ length: 1000 }, (_, i) => ({ [`k${i}`]: i }));
		expect(issuesOf(spec({ headers: ["A"], rows }))).toEqual([TOO_MANY_ROWS]);
	});

	test("the answer path sends a refused card as its raw text", () => {
		const body = `\`\`\`card\n${spec({ headers: names(51), rows: [many(51, "v")] })}\n\`\`\``;
		const parts = renderDiscordMessages(body, false);
		expect(parts.map((part) => part.content).join("\n")).toBe(body);
		expect(parts.some((part) => part.embeds !== undefined)).toBe(false);
		expect(parts.cardIssues).toEqual([`card 1: ${TOO_MANY_COLUMNS}`]);
	});
});

describe("ordinary tables are unchanged", () => {
	test("array rows with numeric cells, alignment and caption", () => {
		const props = {
			headers: ["A", "B"],
			rows: [
				["x", 1],
				["y", 2.5],
			],
			align: ["left", "right"],
			caption: "cap",
		};
		expect(table(props)).toEqual({
			type: "table",
			headers: ["A", "B"],
			rows: [
				["x", "1"],
				["y", "2.5"],
			],
			align: ["left", "right"],
			caption: "cap",
		});
	});

	test("object rows: exact and loose keys, leftover keys in order", () => {
		const korean = {
			headers: ["Name", "Count", "비고"],
			rows: [
				{ name: "a", count: 3, 비고: "ok" },
				{ id: "b", COUNT: 0, 비고: "" },
			],
		};
		expect(table(korean)).toEqual({
			type: "table",
			headers: ["Name", "Count", "비고"],
			rows: [
				["a", "3", "ok"],
				["b", "0", ""],
			],
			align: undefined,
			caption: undefined,
		});
	});

	test("a row with a missing key is refused cell by cell as before", () => {
		expect(table({ headers: ["Name", "Count"], rows: [{ name: "a" }, { COUNT: 2 }, {}] })).toEqual([
			"t.props.rows.0.1: Invalid input",
			"t.props.rows.1.0: Invalid input",
			"t.props.rows.2.0: Invalid input",
			"t.props.rows.2.1: Invalid input",
		]);
	});

	test("header objects and unclear keys are refused as before", () => {
		expect(table({ headers: [{ key: "a", label: "A" }], rows: [{ a: 1 }] })).toEqual([
			"t.props.headers.0: Invalid input: expected string, received object",
			"t.props.rows.0: Invalid input: expected array, received object",
		]);
		expect(table({ headers: ["가", "나"], rows: [{ x: 1 }] })).toEqual([
			"t.props.rows.0: keys do not match the headers; use each header's exact text as the key, or give the row as an array",
		]);
	});
});
