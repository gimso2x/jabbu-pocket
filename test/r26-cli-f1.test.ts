import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";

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
