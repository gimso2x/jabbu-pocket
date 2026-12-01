import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";

let home: TestHome;
beforeEach(() => {
	home = makeHome("jabbu-r36-f2-");
	// A corrupt ledger: garbage bytes where jabbu.db should be.
	writeFileSync(join(home.dir, "jabbu.db"), "garbage-not-a-database-bytes");
});
afterEach(() => home.remove());

describe("r36 F2: deliveries on a corrupt jabbu.db", () => {
	test("deliveries list names the failure instead of a raw SQLiteError", async () => {
		const run = await runMain(home.dir, ["deliveries", "list"]);
		expect(run.code, run.stderr).toBe(1);
		expect(run.stderr).toBe("deliveries list: file is not a database\n");
		expect(run.stderr).not.toContain("SQLiteError");
	});

	test("deliveries ack names the failure instead of a raw SQLiteError", async () => {
		const run = await runMain(home.dir, ["deliveries", "ack", "1"]);
		expect(run.code, run.stderr).toBe(1);
		expect(run.stderr).toBe("deliveries ack: file is not a database\n");
		expect(run.stderr).not.toContain("SQLiteError");
	});
});
