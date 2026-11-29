import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { writeQuotaLift } from "../src/ops/quota-gate";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";

let home: TestHome;
beforeEach(() => {
	home = makeHome("jabbu-r26-f8-");
});
afterEach(() => home.remove());

describe("r26 F8: quota clear on a nonexistent home", () => {
	test("clear refuses a missing home directory with exit 1, like lift does", async () => {
		const missing = join(home.dir, "missing");
		const clear = await runMain(missing, ["quota", "clear"]);
		expect(clear.code, clear.stderr).toBe(1);
		expect(clear.stdout).toBe("");
		expect(clear.stderr).toBe(`quota clear: home directory does not exist: ${missing}\n`);
		const clearOne = await runMain(missing, ["quota", "clear", "anthropic"]);
		expect(clearOne.code).toBe(1);
		expect(clearOne.stderr).toContain("home directory does not exist");
	});

	test("lift on the same missing home also exits 1 (control)", async () => {
		const missing = join(home.dir, "missing");
		const lift = await runMain(missing, ["quota", "lift"]);
		expect(lift.code).toBe(1);
		expect(lift.stderr).toContain("home directory does not exist");
	});

	test("clear on an existing home with no lift file still reports count=0 and exits 0", async () => {
		const run = await runMain(home.dir, ["quota", "clear"]);
		expect(run.code, run.stderr).toBe(0);
		expect(run.stdout).toBe("quota_cleared provider=* count=0\n");
	});

	test("clear on an existing home still clears a real lift file", async () => {
		const at = Date.now();
		writeQuotaLift(home.dir, { provider: "anthropic", untilMs: at + 60_000, now: at });
		const run = await runMain(home.dir, ["quota", "clear", "anthropic"]);
		expect(run.code, run.stderr).toBe(0);
		expect(run.stdout).toBe("quota_cleared provider=anthropic count=1\n");
	});
});
