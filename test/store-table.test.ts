import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Col, col, expr, flag, hidden, Table } from "../src/store/table";

const strictWord: Col<string> = {
	ddl: "TEXT",
	read: (cell) => {
		if (cell === "broken") throw new Error("unreadable cell");
		return String(cell);
	},
	write: (value) => value,
};
const JOBS = new Table("jobs", {
	id: col<number>("INTEGER PRIMARY KEY"),
	state: col<string>("TEXT NOT NULL"),
	closedAt: col<number | null>("INTEGER"),
	tries: col<number>("INTEGER NOT NULL DEFAULT 0"),
	urgent: flag,
	word: strictWord,
	secretNote: hidden(col<string | null>("TEXT")),
});

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function open(path = ":memory:"): Database {
	const db = new Database(path, { strict: true });
	cleanups.push(() => db.close());
	db.run(JOBS.create());
	return db;
}

/** Three rows: 1 open, 2 open, 3 closed at 30. */
function seeded(): { db: Database; jobs: ReturnType<typeof JOBS.on>; stored: () => unknown[] } {
	const db = open();
	const jobs = JOBS.on(db);
	jobs.insert({ id: 1, state: "open", word: "a" });
	jobs.insert({ id: 2, state: "open", word: "b", urgent: true });
	jobs.insert({ id: 3, state: "closed", word: "c", closedAt: 30 });
	return { db, jobs, stored: () => db.query("SELECT * FROM jobs ORDER BY id").all() };
}

describe("a write without a usable filter", () => {
	const filters = [
		["no column", {}],
		["an undefined value", { id: undefined }],
		["an undefined value beside a usable one", { state: "open", id: undefined }],
	] as const;
	const tails: ReadonlyArray<readonly [string, ...number[]]> = [[""], ["AND tries < ?", 9]];
	for (const [what, where] of filters)
		for (const [tail, ...more] of tails)
			test(`${what}${tail === "" ? "" : " and a tail"}: patch, update and remove throw and every row stays`, () => {
				const { jobs, stored } = seeded();
				const before = stored();
				expect(before).toHaveLength(3);
				expect(() => jobs.patch(where, { state: "lost" }, tail, ...more)).toThrow(/filter/);
				expect(() => jobs.update(where, { state: "lost" }, tail, ...more)).toThrow(/filter/);
				expect(() => jobs.remove(where, tail, ...more)).toThrow(/filter/);
				expect(stored()).toEqual(before);
			});

	test("a read takes both as no filter", () => {
		const { jobs } = seeded();
		expect(jobs.count({})).toBe(3);
		expect(jobs.list({ id: undefined, state: "open" }).map((row) => row.id)).toEqual([1, 2]);
	});
});

describe("filters", () => {
	test("null means IS NULL, in reads and writes", () => {
		const { jobs } = seeded();
		expect(jobs.pluck<number>("id", { closedAt: null }, "ORDER BY id")).toEqual([1, 2]);
		expect(jobs.update({ closedAt: null }, { closedAt: 40 })).toBe(2);
		expect(jobs.pluck<number>("closed_at", {}, "ORDER BY id")).toEqual([40, 40, 30]);
		expect(jobs.patch({ closedAt: null }, { closedAt: 50 })).toEqual([]);
	});

	test("an empty list matches no row", () => {
		const { jobs, stored } = seeded();
		const before = stored();
		expect(jobs.list({ id: [] })).toEqual([]);
		expect(jobs.has({ id: [] })).toBe(false);
		expect(jobs.patch({ id: [] }, { state: "lost" })).toEqual([]);
		expect(jobs.update({ id: [] }, { state: "lost" })).toBe(0);
		expect(jobs.remove({ id: [] })).toBe(0);
		expect(stored()).toEqual(before);
	});

	test("a list matches each of its values and nothing else", () => {
		const { jobs } = seeded();
		expect(jobs.remove({ id: [1, 3] })).toBe(2);
		expect(jobs.pluck<number>("id", {})).toEqual([2]);
	});
});

describe("writes", () => {
	test("of two connections patching out of the same state only one gets the row", () => {
		const dir = mkdtempSync(join(tmpdir(), "store-table-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const [first, second] = [open(join(dir, "jobs.db")), open(join(dir, "jobs.db"))].map((db) => JOBS.on(db));
		first?.insert({ id: 1, state: "open", word: "a" });
		expect(second?.count({ state: "open" })).toBe(1);
		const won = first?.patch({ id: 1, state: "open" }, { state: "taken", tries: 1 });
		const lost = second?.patch({ id: 1, state: "open" }, { state: "taken", tries: 2 });
		expect(won).toEqual([{ id: 1, state: "taken", closedAt: null, tries: 1, urgent: false, word: "a" }]);
		expect(lost).toEqual([]);
		expect(second?.get({ id: 1 })?.tries).toBe(1);
	});

	test("undefined leaves a column alone, null clears it, expr computes from the stored row", () => {
		const { jobs } = seeded();
		const [row] = jobs.patch({ id: 3 }, { state: undefined, closedAt: null, tries: expr("tries + 5") });
		expect(row).toEqual({ id: 3, state: "closed", closedAt: null, tries: 5, urgent: false, word: "c" });
	});

	test("update writes a row that does not parse; patch on it throws", () => {
		const { db, jobs } = seeded();
		db.run("UPDATE jobs SET word = 'broken' WHERE id = 1");
		expect(jobs.update({ id: 1 }, { tries: 7 })).toBe(1);
		expect(jobs.pluck<number>("tries", { id: 1 })).toEqual([7]);
		expect(() => jobs.patch({ id: 1 }, { tries: 8 })).toThrow("unreadable cell");
	});

	test("insert gives the stored row with its defaults, without the hidden column", () => {
		const { db, jobs } = seeded();
		const row = jobs.insert({ id: 4, state: "open", word: "d", tries: undefined, secretNote: "kept" });
		expect(row).toEqual({ id: 4, state: "open", closedAt: null, tries: 0, urgent: false, word: "d" });
		expect(db.query("SELECT secret_note FROM jobs WHERE id = 4").get()).toEqual({ secret_note: "kept" });
		// @ts-expect-error a new row has no stored value to compute from
		const computed: Parameters<typeof jobs.insert>[0] = { tries: expr("tries + 1") };
		expect(computed.tries).toBeDefined();
	});
});
