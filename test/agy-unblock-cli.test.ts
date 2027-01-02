import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgyAccountPool } from "../src/omp/agy-account-pool";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runCliCapture } from "./helpers/daemon-process";

describe("jabbu-pocket agy unblock", () => {
	let home: TestHome;

	beforeEach(() => {
		home = makeHome("jabbu-agy-unblock-");
	});

	afterEach(() => {
		home.remove();
	});

	test("unblocks the accounts of an agy bot, read by a pool that is already open", async () => {
		const liveNow = Date.now();
		const configPath = join(home.dir, "config.json");
		const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
		writeFileSync(configPath, JSON.stringify({ ...config, agent: "agy", agyAccounts: { dir: join(home.dir, "agy") } }));
		const statePath = join(home.dir, "agy-quota-state.json");
		const daemonPool = new AgyAccountPool({ config: () => undefined, statePath, now: () => liveNow });
		for (const name of ["Acct1", "acct2", "acct3"]) daemonPool.markExhausted(name, liveNow + 3_600_000);

		const one = await runCliCapture(home.dir, ["agy", "unblock", "Acct1"]);
		expect(one.code).toBe(0);
		expect(one.stdout).toContain("agy_unblocked accounts=Acct1\n");
		expect(["Acct1", "acct2", "acct3"].map((name) => daemonPool.isBlocked(name))).toEqual([false, true, true]);

		const all = await runCliCapture(home.dir, ["agy", "unblock"]);
		expect(all.stdout).toContain("agy_unblocked accounts=acct2,acct3\n");
		expect(["acct2", "acct3"].map((name) => daemonPool.isBlocked(name))).toEqual([false, false]);
		expect((await runCliCapture(home.dir, ["agy", "unblock"])).stdout).toContain("agy_unblocked accounts=none\n");
	});
});
