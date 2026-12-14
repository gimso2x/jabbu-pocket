import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { packageVersion } from "../src/daemon/package-version";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { killSpawned, runMain, spawnDaemon } from "./helpers/daemon-process";

/** Open gates of the home only: `host_pressure`·`disk_low` read the test machine's real load and disk. */
const homeGates = <T extends { name: string }>(gates: T[]): T[] =>
	gates.filter((gate) => gate.name !== "host_pressure" && gate.name !== "disk_low");

let home: TestHome;

beforeEach(() => {
	home = makeHome("jabbu-proc-");
});

afterEach(() => {
	killSpawned();
	home.remove();
});

test("real daemon process: status --json schema, second instance refused, SIGTERM stops gracefully (exit 0, lock and socket gone)", async () => {
	const transportFile = join(home.dir, "transport.jsonl");
	const daemon = spawnDaemon(home.dir, transportFile);
	await daemon.waitLog(/event=daemon_ready/);

	const status = await runMain(home.dir, ["status", "--json"]);
	expect(status.code).toBe(0);
	const parsed = JSON.parse(status.stdout);
	parsed.openGates = homeGates(parsed.openGates);
	expect(parsed).toEqual({
		ompVersion: "omp/0.0.0-stub",
		version: packageVersion(),
		head: expect.stringMatching(/^[0-9a-f]{40}$|^unknown$/), // r34 F4: the daemon reports the HEAD it loaded
		slo: expect.objectContaining({ availabilityPct: 100, unplannedGaps: 0, restarts: 0 }),
		timezone: "Asia/Seoul",
		configDigest: expect.stringMatching(/^[0-9a-f]{64}$/), // 실데몬이 부팅 본문으로 남긴 digest
		daemonRunning: true,
		phase: "ready",
		origins: [],
		ledger: { pending: 0, inflight: 0, confirmed: 0, ambiguous: 0, expired: 0 },
		inbound: { pending: 0, dispatched: 0, answered: 0, failed_notified: 0, discarded: 0, uncertain: 0 },
		monitors: { count: 0, next: null },
		openGates: [], // makeHome writes no backup stamp; the boot backup writes the first one
		hostSessions: { count: expect.any(Number), ceiling: 8 },
		log: {
			path: join(home.dir, "logs", "jabbu.log"),
			sizeBytes: expect.any(Number),
			writable: true,
			rotated: 0,
		},
	});

	const second = spawnDaemon(home.dir, transportFile);
	expect(await second.exited).toBe(1);
	await second.waitLog(/already_running/);
	expect(daemon.logs()).not.toContain("daemon_stop");

	const badInject = await runMain(home.dir, ["inject", "--origin", "jabbu/work/x", "--as-owner", "--text", "hi"]);
	expect(badInject.code).toBe(1);
	expect(badInject.stderr).toContain("inject failed");
	const noOwner = await runMain(home.dir, ["inject", "--origin", "discord/dm/200000000000000001", "--text", "hi"]);
	expect(noOwner.code).toBe(2);

	daemon.signal("SIGTERM");
	expect(await daemon.exited).toBe(0);
	await daemon.waitLog(/event=daemon_stop/);
	expect(existsSync(join(home.dir, "jabbu.lock"))).toBe(false);
	expect(existsSync(join(home.dir, "jabbu.sock"))).toBe(false);

	const after = await runMain(home.dir, ["status", "--json"]);
	expect(after.code).toBe(0);
	expect(JSON.parse(after.stdout)).toMatchObject({ daemonRunning: false });
	// Six bun children start one after another: on a saturated host that alone outlasts bun's 5 s default.
}, 30_000);
