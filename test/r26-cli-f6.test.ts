import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ONBOARDING_CURSOR, RESET_STATE } from "../src/onboarding/state";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";

let home: TestHome;
beforeEach(() => {
	home = makeHome("jabbu-r26-f6-");
	const db = new Database(join(home.dir, "jabbu.db"));
	try {
		db.exec("CREATE TABLE slack_cursors (cursor_key TEXT PRIMARY KEY, last_ts TEXT, updated_at INTEGER);");
		db.query("INSERT INTO slack_cursors (cursor_key, last_ts, updated_at) VALUES (?, ?, ?)").run(
			ONBOARDING_CURSOR,
			JSON.stringify({ step: "test-marker" }),
			Date.now(),
		);
	} finally {
		db.close();
	}
});
afterEach(() => home.remove());

function cursorRow(): string | null {
	const db = new Database(join(home.dir, "jabbu.db"), { readonly: true });
	try {
		return (
			(
				db.query("SELECT last_ts FROM slack_cursors WHERE cursor_key = ?").get(ONBOARDING_CURSOR) as {
					last_ts: string;
				} | null
			)?.last_ts ?? null
		);
	} finally {
		db.close();
	}
}

describe("r26 F6: --help swallowing trailing arguments", () => {
	test("onboarding --help extra is refused with exit 2", async () => {
		const run = await runMain(home.dir, ["onboarding", "--help", "extra"]);
		expect(run.code, run.stderr).toBe(2);
		expect(run.stdout).toBe("");
		expect(run.stderr).toContain("too many arguments");
	});

	test("onboarding --reset --help is refused and resets nothing", async () => {
		const before = cursorRow();
		expect(before).toContain("test-marker");
		const run = await runMain(home.dir, ["onboarding", "--reset", "--help"]);
		expect(run.code, run.stderr).toBe(2);
		expect(run.stderr).toContain("--reset");
		expect(cursorRow()).toBe(before);
	});

	test("onboarding --reset alone still resets, and bare --help still prints usage", async () => {
		const reset = await runMain(home.dir, ["onboarding", "--reset"]);
		expect(reset.code, reset.stderr).toBe(0);
		expect(cursorRow()).toBe(JSON.stringify(RESET_STATE));
		const help = await runMain(home.dir, ["onboarding", "--help"]);
		expect(help.code).toBe(0);
		expect(help.stdout).toContain("usage:");
		expect(help.stdout).toContain("onboarding [--reset]");
	});

	test("check-backup-migrates --help extra is refused with exit 2", async () => {
		const run = await runMain(home.dir, ["check-backup-migrates", "--help", "extra"]);
		expect(run.code, run.stderr).toBe(2);
		expect(run.stdout).toBe("");
		expect(run.stderr).toContain("--help");
	});

	test("check-backup-migrates --help alone still prints usage and exits 0", async () => {
		const run = await runMain(home.dir, ["check-backup-migrates", "--help"]);
		expect(run.code).toBe(0);
		expect(run.stdout).toContain("usage:");
		expect(run.stdout).toContain("check-backup-migrates <backup>");
	});
});
