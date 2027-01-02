import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TASK_REMOVED_EXIT, TASK_REMOVED_NOTICE } from "../src/dispatch/removed-args";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";

describe("r26-cli-f5", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-r26-f5-");
	});
	afterEach(() => home.remove());

	describe("r26 F5: the removed tasks command", () => {
		test("every tasks subcommand prints the removal notice and exits 2 without opening jabbu.db", async () => {
			for (const args of [["land", "T-20260101-01"], ["show", "T-20260101-01"], ["list"]]) {
				const run = await runMain(home.dir, ["tasks", ...args]);
				expect(run.code, run.stderr).toBe(TASK_REMOVED_EXIT);
				expect(run.stderr).toBe(`${TASK_REMOVED_NOTICE}\n`);
				expect(run.stdout).toBe("");
			}
			expect(existsSync(join(home.dir, "jabbu.db"))).toBe(false);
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
