import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";

let home: TestHome;
beforeEach(() => {
	home = makeHome("jabbu-r26-f5-");
	// A home where only `monitors add` wrote jabbu.db: no `tasks` table at all.
	const db = new Database(join(home.dir, "jabbu.db"));
	try {
		db.exec(
			"CREATE TABLE monitors (id TEXT); CREATE TABLE slack_cursors (cursor_key TEXT PRIMARY KEY, last_ts TEXT, updated_at INTEGER);",
		);
	} finally {
		db.close();
	}
});
afterEach(() => home.remove());

describe("r26 F5: tasks land on a ledger without the tasks table", () => {
	test("land says task not found instead of a raw SQLiteError", async () => {
		const run = await runMain(home.dir, ["tasks", "land", "T-20260101-01"]);
		expect(run.code, run.stderr).toBe(1);
		expect(run.stderr).toBe("tasks land: task not found: T-20260101-01\n");
		expect(run.stderr).not.toContain("SQLiteError");
		expect(run.stdout).toBe("");
	});

	test("show and list agree on the same home", async () => {
		const show = await runMain(home.dir, ["tasks", "show", "T-20260101-01"]);
		expect(show.code).toBe(1);
		expect(show.stderr).toBe("tasks show: task not found: T-20260101-01\n");
		const list = await runMain(home.dir, ["tasks", "list"]);
		expect(list.code).toBe(0);
		expect(list.stdout).toBe("no tasks\n");
	});
});
