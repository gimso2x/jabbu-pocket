import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfigIfPresent } from "../src/cli/home-config";
import { openBotStore } from "../src/core/origin";
import { renderStatusText } from "../src/daemon/status-render";
import { readStatusFromDb } from "../src/ops/status";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runCliCaptured } from "./helpers/cli-captured";

let home: TestHome;
let scratch: string;
beforeEach(() => {
	home = makeHome("jabbu-cli-diag-");
	scratch = mkdtempSync(join(tmpdir(), "jabbu-cli-diag-scratch-"));
});
afterEach(() => {
	home.remove();
	rmSync(scratch, { recursive: true, force: true });
});

const cli = (args: string[], dir: string = home.dir) => runCliCaptured(args, { JABBU_HOME: dir });
const dbOf = (dir: string) => join(dir, "jabbu.db");
const seedDb = (dir: string) => openBotStore(dbOf(dir), { now: Date.now }).close();
const configPath = () => join(home.dir, "config.json");

describe("a config.json link that leads nowhere", () => {
	for (const [name, target] of [
		["looping", "config.json"],
		["dangling", "nowhere.json"],
	] as const) {
		test(`a ${name} link is a config error, not a home without config`, async () => {
			rmSync(configPath());
			symlinkSync(join(home.dir, target), configPath());
			expect(() => loadConfigIfPresent(home.dir)).toThrow(/^config_(unreadable|missing)/);
			const gates = await cli(["gates"]);
			expect(gates.code).toBe(2);
			expect(gates.stdout).toContain("gates_done error=config_");
		});
	}

	test("an absent config.json is still no config", () => {
		rmSync(configPath());
		expect(loadConfigIfPresent(home.dir)).toBeUndefined();
	});
});
