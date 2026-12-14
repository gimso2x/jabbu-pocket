import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";

describe("r26-cli-f5", () => {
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
});

describe("r26-cli-f7", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-r26-f7-");
		// A corrupt ledger: garbage bytes where jabbu.db should be.
		writeFileSync(join(home.dir, "jabbu.db"), "garbage-not-a-database-bytes");
	});
	afterEach(() => home.remove());

	describe("r26 F7: a corrupt jabbu.db", () => {
		test("onboarding names the file instead of a raw SQLiteError", async () => {
			const run = await runMain(home.dir, ["onboarding"]);
			expect(run.code, run.stderr).toBe(1);
			expect(run.stderr).toBe("onboarding: jabbu.db cannot be opened: file is not a database\n");
			expect(run.stderr).not.toContain("SQLiteError");
		});

		test("lanes watch names the file instead of a raw SQLiteError", async () => {
			const run = await runMain(home.dir, ["lanes", "watch", "foo"]);
			expect(run.code, run.stderr).toBe(1);
			expect(run.stderr).toBe("lanes watch: jabbu.db cannot be opened: file is not a database\n");
			expect(run.stderr).not.toContain("SQLiteError");
		});

		test("status still degrades to its ledger_unreadable report on the same home", async () => {
			const run = await runMain(home.dir, ["status"]);
			expect(run.code, run.stderr).toBe(0);
			expect(run.stdout).toContain("ledger_unreadable");
			expect(run.stderr).not.toContain("SQLiteError");
		});
	});
});
