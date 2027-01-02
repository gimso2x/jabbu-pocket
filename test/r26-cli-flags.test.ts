import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ONBOARDING_CURSOR, RESET_STATE } from "../src/onboarding/state";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";

describe("r26-cli-f1", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-r26-f1-");
	});
	afterEach(() => home.remove());

	describe("r26 F1: gates --json --ko", () => {
		test("--json --ko is refused with exit 2 instead of silently dropping --ko", async () => {
			const run = await runMain(home.dir, ["gates", "--json", "--ko"]);
			expect(run.code, run.stderr).toBe(2);
			expect(run.stdout).toBe("");
			expect(run.stderr).toContain("--json");
			expect(run.stderr).toContain("--ko");
			expect(run.stderr).not.toContain("SQLiteError");
		});

		test("--json alone still prints JSON and --ko alone still prints the Korean last line", async () => {
			const json = await runMain(home.dir, ["gates", "--json"]);
			expect([0, 1]).toContain(json.code);
			expect(() => JSON.parse(json.stdout)).not.toThrow();
			expect(JSON.parse(json.stdout)).toHaveProperty("gates");

			const ko = await runMain(home.dir, ["gates", "--ko"]);
			expect([0, 1]).toContain(ko.code);
			expect(ko.stdout).toContain("게이트");
		});
	});
});

describe("r26-cli-f2", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-r26-f2-");
	});
	afterEach(() => home.remove());

	describe("r26 F2: monitors list --json=<value>", () => {
		test("--json=true prints JSON like bare --json", async () => {
			const run = await runMain(home.dir, ["monitors", "list", "--json=true"]);
			expect(run.code, run.stderr).toBe(0);
			expect(JSON.parse(run.stdout)).toEqual({ monitors: [], schedules: {} });
		});

		test("--json=false prints the text form", async () => {
			const run = await runMain(home.dir, ["monitors", "list", "--json=false"]);
			expect(run.code, run.stderr).toBe(0);
			expect(run.stdout).toBe("no monitors\n");
		});

		test("--json=1 and --json=banana are refused with exit 2 instead of silently printing text", async () => {
			for (const value of ["--json=1", "--json=banana"]) {
				const run = await runMain(home.dir, ["monitors", "list", value]);
				expect(run.code, run.stderr).toBe(2);
				expect(run.stdout).toBe("");
				expect(run.stderr).toContain("--json");
			}
		});

		test("bare --json still prints JSON", async () => {
			const run = await runMain(home.dir, ["monitors", "list", "--json"]);
			expect(run.code, run.stderr).toBe(0);
			expect(JSON.parse(run.stdout)).toEqual({ monitors: [], schedules: {} });
		});
	});
});

describe("r26-cli-f6", () => {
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
});
