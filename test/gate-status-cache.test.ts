import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { GateSweep } from "../src/daemon/daemon-sweeps";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import {
	GATE_STATUS_CACHE_MS,
	GateSummaryCache,
	gateSummaryCacheFor,
	openGatesOf,
} from "../src/daemon/gate-summary-cache";
import type { StatusReport } from "../src/daemon/status";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { STAMP_FILE } from "../src/ops/backup";
import { writeFreeze } from "../src/ops/freeze";
import type { Gate } from "../src/ops/gates";
import { redact } from "../src/redact";
import { Store } from "../src/store/db";
import { discordBinding, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { daemonTestOptions } from "./helpers/disk";

const NOW = Date.parse("2026-12-07T01:00:00Z");
const gate = (name: string, state: Gate["state"]): Gate => ({ name, state, detail: `${name}=detail` });
const names = (report: StatusReport): string[] => report.openGates.map((open) => open.name);
const openNames = (gates: Gate[]): string[] => openGatesOf(gates).map((open) => open.name);

/** A home whose only open gate can be the freeze: a fresh backup stamp, nothing else to judge. */
function freshHome(prefix: string): string {
	const home = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(home, "backups"), { recursive: true });
	writeFileSync(join(home, "backups", "jabbu-x.db"), "x");
	writeFileSync(
		join(home, "backups", STAMP_FILE),
		`ts=${new Date(NOW).toISOString()} file=jabbu-x.db bytes=1 sha256=abc integrity=ok check=quick_check\n`,
	);
	return home;
}

describe("GateSummaryCache: status reuses one gate evaluation for a window", () => {
	let mono: number;
	let collects: number;
	let collectedAt: number[];
	beforeEach(() => {
		mono = 1_000;
		collects = 0;
		collectedAt = [];
	});
	const collectorOf = (gates: () => Gate[]) => (now: number) => {
		collects++;
		collectedAt.push(now);
		return openGatesOf(gates());
	};

	test("an empty cache collects once, then serves that projection inside the window", () => {
		const cache = new GateSummaryCache(
			collectorOf(() => [gate("frozen", "open"), gate("disk_low", "closed")]),
			() => mono,
		);
		expect(cache.open(7)).toEqual([{ name: "frozen", detail: "frozen=detail" }]);
		mono += GATE_STATUS_CACHE_MS - 1;
		expect(cache.open(99)).toEqual([{ name: "frozen", detail: "frozen=detail" }]);
		expect(collects).toBe(1);
		expect(collectedAt).toEqual([7]); // the second call never reached the collector, so its `now` never mattered
	});

	test("a call after the window collects again, and its result is the next entry", () => {
		let gates = [gate("frozen", "open")];
		const cache = new GateSummaryCache(
			collectorOf(() => gates),
			() => mono,
		);
		expect(cache.open(1)).toHaveLength(1);
		gates = [gate("frozen", "closed"), gate("disk_low", "open")];
		mono += GATE_STATUS_CACHE_MS;
		expect(cache.open(2).map((open) => open.name)).toEqual(["disk_low"]);
		expect(cache.open(3).map((open) => open.name)).toEqual(["disk_low"]);
		expect(collects).toBe(2); // the fresh collect became the entry, so the next call inside its window is free
	});

	test("record() serves the sweep's own judgement without collecting", () => {
		const cache = new GateSummaryCache(
			collectorOf(() => [gate("disk_low", "open")]),
			() => mono,
		);
		cache.record([gate("frozen", "open"), gate("lanes_stuck", "closed"), gate("sweep_stalled", "unknown")]);
		expect(cache.open(1)).toEqual([{ name: "frozen", detail: "frozen=detail" }]);
		expect(collects).toBe(0);
	});

	test("a collector that throws caches nothing, so the next call retries", () => {
		let fail = true;
		const cache = new GateSummaryCache(
			(now) => {
				collects++;
				collectedAt.push(now);
				if (fail) throw new Error("ledger busy");
				return openGatesOf([gate("frozen", "open")]);
			},
			() => mono,
		);
		expect(() => cache.open(1)).toThrow("ledger busy");
		fail = false;
		expect(cache.open(2).map((open) => open.name)).toEqual(["frozen"]);
		expect(collectedAt).toEqual([1, 2]);
	});

	test("mutating what a caller got back does not poison the entry", () => {
		const cache = new GateSummaryCache(
			collectorOf(() => [gate("frozen", "open")]),
			() => mono,
		);
		cache.open(1).push({ name: "invented", detail: "" });
		expect(cache.open(2).map((open) => open.name)).toEqual(["frozen"]);
	});
});

describe("gateSummaryCacheFor: a home's own gates on the daemon's monotonic clock", () => {
	let home: string;
	let mono: number;
	let ctx: DaemonContext;

	beforeEach(() => {
		home = freshHome("jabbu-gate-cache-");
		mono = 1_000;
		ctx = testContext(home, () => mono);
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	test("a freeze opens its gate, and the entry lasts one window after the freeze is lifted", () => {
		const cache = gateSummaryCacheFor(() => ctx);
		writeFreeze(home, { by: "cli", now: NOW });
		expect(cache.open(NOW).map((open) => open.name)).toEqual(["frozen"]);
		rmSync(join(home, "FROZEN"));
		expect(cache.open(NOW).map((open) => open.name)).toEqual(["frozen"]); // same entry, inside the window
		mono += GATE_STATUS_CACHE_MS;
		expect(cache.open(NOW).map((open) => open.name)).toEqual([]); // a fresh collect sees the lifted freeze
	});
});

describe("the gate sweep hands its judgement to the cache", () => {
	let home: string;
	let mono: number;
	let store: Store;
	let ctx: DaemonContext;

	beforeEach(() => {
		home = freshHome("jabbu-gate-sweep-return-");
		mono = 1_000;
		store = new Store({ path: ":memory:", clock: { now: () => NOW }, timezone: "UTC", redact });
		ctx = testContext(home, () => mono, store);
	});

	afterEach(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	test("sweep() returns what it judged (so status can serve it); a throttled sweep returns undefined", async () => {
		writeFreeze(home, { by: "cli", now: NOW });
		const sweep = new GateSweep(ctx);
		const judged = await sweep.sweep();
		if (judged === undefined) throw new Error("the sweep judged nothing");
		expect(judged.find((each) => each.name === "frozen")?.state).toBe("open");
		expect(judged.some((each) => each.name === "backup_age" && each.state === "closed")).toBe(true);
		expect(await sweep.sweep()).toBeUndefined(); // mono has not passed gateSweepMs: nothing was judged
		const cache = gateSummaryCacheFor(() => ctx);
		cache.record(judged);
		expect(cache.open(NOW).map((open) => open.name)).toEqual(openNames(judged));
	});
});

describe("daemon status() serves the gate cache", () => {
	let home: TestHome;
	let daemon: Daemon | undefined;
	let mono: number;
	const clock = { now: () => NOW };

	beforeEach(() => {
		home = makeHome("jabbu-status-gate-cache-");
		mono = 1_000;
	});

	afterEach(async () => {
		await daemon?.stop();
		daemon = undefined;
		home.remove();
	});

	/** A daemon on this home whose gate sweeps only run when the test moves the monotonic clock. */
	async function boot(gateSweepMs: number): Promise<Daemon> {
		// The gate sweep needs an owner target to post to: an alert channel on the (fake) Discord binding.
		const config = {
			...home.config,
			channels: { discord: { ...home.config.channels.discord, alertChannelId: "alert-channel" } },
		} as JabbuConfig;
		const d = new Daemon({
			...daemonTestOptions(),
			config,
			channels: [discordBinding(new WaitingDiscordTransport())],
			log: createLogger({ sink: () => undefined, clock, redact }),
			ompVersion: "omp-test 0",
			bootId: "boot",
			clock,
			monoNow: () => mono,
			gateSweepMs,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: new FakeSessionStore() }),
		});
		daemon = d;
		await d.start();
		return d;
	}

	test("a poll inside the window repeats the last evaluation; after it, a freeze and its lift show up", async () => {
		const d = await boot(60 * 60_000); // the cache is filled by status here, not by a sweep
		expect(names(d.status())).not.toContain("frozen");
		writeFreeze(home.dir, { by: "cli", now: clock.now() });
		// Inside the window the gate line is the cached judgement: the report's own `frozen` field is live, the gate is not.
		const cached = d.status();
		expect(names(cached)).not.toContain("frozen");
		expect(cached.frozen).toBeDefined();
		mono += GATE_STATUS_CACHE_MS;
		const fresh = d.status();
		expect(names(fresh)).toContain("frozen");
		expect(fresh.frozen).toBeDefined();
		rmSync(join(home.dir, "FROZEN"));
		expect(names(d.status())).toContain("frozen"); // still the frozen entry inside the new window
		expect(d.status().frozen).toBeUndefined();
		mono += GATE_STATUS_CACHE_MS;
		expect(names(d.status())).not.toContain("frozen");
	});

	test("the daemon records what its gate sweep judged, so status serves it without waiting for the window", async () => {
		const d = await boot(1_000);
		writeFreeze(home.dir, { by: "cli", now: clock.now() });
		mono += 1_000; // past `gateSweepMs`: the daemon's sweep judges the freeze
		await d.sweep();
		rmSync(join(home.dir, "FROZEN"));
		// No monotonic time passed, so only the sweep's own entry can answer this: a status that collected here would
		// see the lifted freeze and lose the gate.
		expect(names(d.status())).toContain("frozen");
	});
});

/** A `DaemonContext` carrying only what the gate sweep, `collectGates` and the cache read. */
function testContext(home: string, monoNow: () => number, store: Store | undefined = undefined): DaemonContext {
	const clock = { now: () => NOW };
	const config = {
		homeDir: home,
		timezone: "Asia/Seoul",
		channels: { discord: { alertChannelId: "alert-channel" } },
	} as unknown as JabbuConfig;
	const options = {
		config,
		gateSweepMs: 60_000,
		monoNow,
		hostLoad: { loadavg: () => [0, 0, 0], cpuCount: () => 4, meminfo: () => undefined, cgroup: () => undefined },
		statfs: () => ({ bavail: 50 * 262_144, blocks: 100 * 262_144, bsize: 4096 }),
	} as unknown as DaemonOptions;
	return {
		options,
		clock,
		clockFormat: new Intl.DateTimeFormat("en-US", { timeZone: "UTC" }),
		log: createLogger({ sink: () => {}, clock, redact }),
		channels: {},
		adapters: new Map([["discord", { postNotice: async () => true }]]),
		frozen: () => undefined,
		store,
		router: undefined,
		lanes: undefined,
		broker: undefined,
		wikiNotes: undefined,
		taskGates: undefined,
		lander: undefined,
		checkRunner: undefined,
		remoteCheckRunner: undefined,
		taskSweeper: undefined,
		requestIdleSweep: () => {},
	} as unknown as DaemonContext;
}
