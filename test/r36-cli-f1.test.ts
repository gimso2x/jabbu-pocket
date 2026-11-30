import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";

let home: TestHome;
beforeEach(() => {
	home = makeHome("jabbu-r36-f1-");
	// A corrupt ledger: garbage bytes where jabbu.db should be.
	writeFileSync(join(home.dir, "jabbu.db"), "garbage-not-a-database-bytes");
});
afterEach(() => home.remove());

describe("r36 F1: monitors on a corrupt jabbu.db", () => {
	test("monitors list names the file instead of a raw SQLiteError", async () => {
		const run = await runMain(home.dir, ["monitors", "list"]);
		expect(run.code, run.stderr).toBe(1);
		expect(run.stderr).toBe("monitors list: jabbu.db cannot be opened: file is not a database\n");
		expect(run.stderr).not.toContain("SQLiteError");
	});

	test("monitors show names the file instead of a raw SQLiteError", async () => {
		const run = await runMain(home.dir, ["monitors", "show", "foo"]);
		expect(run.code, run.stderr).toBe(1);
		expect(run.stderr).toBe("monitors show: jabbu.db cannot be opened: file is not a database\n");
		expect(run.stderr).not.toContain("SQLiteError");
	});

	test("monitors export names the file instead of a raw SQLiteError", async () => {
		const run = await runMain(home.dir, ["monitors", "export", "--dir", join(home.dir, "out")]);
		expect(run.code, run.stderr).toBe(1);
		expect(run.stderr).toBe("monitors export: jabbu.db cannot be opened: file is not a database\n");
		expect(run.stderr).not.toContain("SQLiteError");
	});
});
