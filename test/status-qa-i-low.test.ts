import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cachedLogHealth } from "../src/ops/log-health";
import { seedDb } from "./helpers/backup-fixtures";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runBounded } from "./helpers/bounded-child";
import { killSpawned, runMain } from "./helpers/daemon-process";

const homes: TestHome[] = [];
afterEach(() => {
	killSpawned();
	for (const h of homes.splice(0)) h.remove();
});

function home(): TestHome {
	const h = makeHome("status-qa-i-");
	homes.push(h);
	return h;
}

describe("status (qa-i low)", () => {
	test("daemon log health expires after two elapsed seconds even if wall time moves backwards", () => {
		const { dir } = home();
		const logs = join(dir, "logs");
		mkdirSync(logs, { recursive: true });
		const file = join(logs, "jabbu.log");
		const wall = Date.now();
		const elapsed = spyOn(performance, "now").mockReturnValue(100);
		try {
			setSystemTime(new Date(wall));
			writeFileSync(file, "one");
			expect(cachedLogHealth(dir)?.sizeBytes).toBe(3);
			writeFileSync(file, "updated");
			setSystemTime(new Date(wall - 3_600_000));
			elapsed.mockReturnValue(2_099);
			expect(cachedLogHealth(dir)?.sizeBytes).toBe(3);
			elapsed.mockReturnValue(2_100);
			expect(cachedLogHealth(dir)?.sizeBytes).toBe(7);
		} finally {
			elapsed.mockRestore();
			setSystemTime();
		}
	});

	test("a FIFO in the place of jabbu.db reports ledger_unreadable instead of blocking", async () => {
		const h = home();
		const db = join(h.dir, "jabbu.db");
		expect(Bun.spawnSync(["mkfifo", db]).exitCode).toBe(0);
		const src = join(import.meta.dir, "..", "src");
		const result = await runBounded(
			`const { readStatusFromDb } = await import(${JSON.stringify(join(src, "ops", "status"))});
			 const { IDLE_HOST_LOAD } = await import(${JSON.stringify(join(src, "turn", "host-resources"))});
			 const { ROOMY_STATFS } = await import(${JSON.stringify(join(src, "ops", "test-host-hooks"))});
			 const report = readStatusFromDb(${JSON.stringify(db)}, "v", "Asia/Seoul", {}, IDLE_HOST_LOAD, ROOMY_STATFS);
			 console.log(JSON.stringify(report.openGates.map((g) => g.name)));`,
		);
		expect(result.timedOut).toBe(false);
		expect(JSON.parse(result.stdout.trim().split("\n").pop() as string)).toContain("ledger_unreadable");
	});

	test("a broken config.json still lets the database report come out", async () => {
		const h = home();
		seedDb(h.dir);
		writeFileSync(h.config.configPath, "{ not json", { mode: 0o600 });
		const result = await runMain(h.dir, ["status", "--json"]);
		expect(result.code).toBe(0);
		const report = JSON.parse(result.stdout) as { daemonRunning: boolean; ompVersion: string };
		expect(report.daemonRunning).toBe(false);
		expect(report.ompVersion).toBe("unknown");
		expect(result.stderr).toContain("config unreadable");
	});
});
