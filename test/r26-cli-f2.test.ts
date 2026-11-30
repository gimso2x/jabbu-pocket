import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";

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
