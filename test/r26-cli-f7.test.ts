import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";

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

	test("trace-inputs names the file instead of a raw SQLiteError", async () => {
		const run = await runMain(home.dir, ["trace-inputs", "1"]);
		expect(run.code, run.stderr).toBe(1);
		expect(run.stderr).toBe("trace-inputs: jabbu.db cannot be opened: file is not a database\n");
		expect(run.stderr).not.toContain("SQLiteError");
	});

	test("status still degrades to its ledger_unreadable report on the same home", async () => {
		const run = await runMain(home.dir, ["status"]);
		expect(run.code, run.stderr).toBe(0);
		expect(run.stdout).toContain("ledger_unreadable");
		expect(run.stderr).not.toContain("SQLiteError");
	});
});
