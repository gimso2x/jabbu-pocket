import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
	});
	afterEach(() => home.remove());

	describe("r26 F6: --help swallowing trailing arguments", () => {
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
