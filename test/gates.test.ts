import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GatesCommandDeps, gatesCommand } from "../src/cli/gates";
import type { JabbuConfig } from "../src/config";
import type { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { GateSweep } from "../src/daemon/daemon-sweeps";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import {
	GATE_STATUS_CACHE_MS,
	GateSummaryCache,
	gateSummaryCacheFor,
	openGatesOf,
} from "../src/daemon/gate-summary-cache";
import { currentBootId } from "../src/lock";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import type { RunProcessResult } from "../src/omp/process-runner-types";
import { checkOmpRuntime, checkOmpRuntimeSync } from "../src/omp/runtime-check";
import { isTransientSpawnError } from "../src/omp/runtime-problem";
import { APPLY_LOCK_FILE } from "../src/ops/apply-lock";
import { STAMP_FILE } from "../src/ops/backup";
import { clearFreeze, writeFreeze } from "../src/ops/freeze";
import { gateText } from "../src/ops/gate-text";
import {
	collectGates,
	DRAIN_ORPHANED_MS,
	GATE_NAMES,
	type Gate,
	type GateState,
	type GatesOptions,
	gateOptionsFromConfig,
	INBOUND_STARVATION_MS,
	MONITOR_OVERDUE_MS,
	ORIGIN_SILENT_MS,
	SOCKET_DOWN_MS,
	SWEEP_STALLED_MS,
} from "../src/ops/gates";
import { readSweepHeartbeat, SweepHeartbeatWriter } from "../src/ops/heartbeat";
import { HERDR_HEALTH_FILE, HERDR_HEALTH_STALE_MS, HerdrHealthProbe, readHerdrHealth } from "../src/ops/herdr-health";
import { readStatusFromDb, type StatusReport } from "../src/ops/status";
import { ROOMY_STATFS, testHostLoad, testStatfs } from "../src/ops/test-host-hooks";
import { redact } from "../src/redact";
import { Store } from "../src/store/db";
import { localDay } from "../src/time";
import { type HostLoadReader, IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { discordBinding, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { gateOf, seedLedger, writeStampAt } from "./helpers/gates-ledger";

describe("gates", () => {
	let home: string;
	let now: number;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gates-"));
		now = Date.now();
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	const seedDb = (mutate: (db: Database) => void) => seedLedger(home, mutate);
	const gateState = (name: string) => gateOf(home, now, name);
	const writeStamp = (ageMs: number) => writeStampAt(home, new Date(now - ageMs));

	/** Writes a sweep heartbeat `ageMs` old (fake clock: no waiting), optionally with an observed loop delay. */
	function writeHeartbeat(ageMs: number, loopMs = 0): void {
		writeFileSync(join(home, "sweep-heartbeat"), `ts=${new Date(now - ageMs).toISOString()} loop_ms=${loopMs}\n`, {
			mode: 0o600,
		});
	}

	/** Writes a heartbeat stamped now with extra raw fields (discord, draining). */
	function writeFields(fields: string): void {
		writeFileSync(join(home, "sweep-heartbeat"), `ts=${new Date(now).toISOString()} loop_ms=0 ${fields}\n`, {
			mode: 0o600,
		});
	}

	/** The gate `name` as `collectGates` judges this home at `now` with `options`; undefined when it does not exist. */
	const findGate = (name: string, options: Partial<GatesOptions> = {}) =>
		collectGates({ homeDir: home, now, ...options }).find((g) => g.name === name);
	/** A whole gate as `collectGates` reports it, to compare against. */
	const judged = (name: string, state: GateState, detail: string): Gate => ({ name, state, detail });

	/** Reopens the seeded ledger, applies `mutate` and closes it again. */
	function editDb(mutate: (db: Database) => void): void {
		const db = new Database(join(home, "jabbu.db"), { strict: true });
		mutate(db);
		db.close();
	}

	describe("collectGates", () => {
		describe("host resources", () => {
			const GIB = 1024 ** 3;
			/** `statfs` answering `[free, total]` GiB per path (4 KiB blocks); any other path cannot be asked. */
			const statfs =
				(disks: Record<string, [number, number]>) =>
				(path: string): { bavail: number; blocks: number; bsize: number } => {
					const disk = disks[path];
					if (disk === undefined) throw new Error(`ENOENT: ${path}`);
					return { bavail: (disk[0] * GIB) / 4096, blocks: (disk[1] * GIB) / 4096, bsize: 4096 };
				};
			/** `disk_low` over `options.diskPaths` when given, else the default paths: the home plus open lanes' repos. */
			const diskGateWith = (disks: Record<string, [number, number]>, options: Partial<GatesOptions> = {}) =>
				findGate("disk_low", { ...options, statfs: statfs(disks) });
			const diskGate = (disks: Record<string, [number, number]>, diskPaths = Object.keys(disks)) =>
				diskGateWith(disks, { diskPaths });
			/** Seeds lanes carrying `meta` and `cwd`, each `[name, status, meta, cwd]`, created and updated now. */
			const seedLanes = (...lanes: Array<[name: string, status: string, meta: string, cwd: string]>) =>
				seedDb((db) => {
					db.run("ALTER TABLE lanes ADD COLUMN meta TEXT NOT NULL DEFAULT '{}'");
					db.run("ALTER TABLE lanes ADD COLUMN cwd TEXT NOT NULL DEFAULT ''");
					for (const [name, status, meta, cwd] of lanes) {
						db.run("INSERT INTO lanes (name, status, created_at, updated_at, meta, cwd) VALUES (?, ?, ?, ?, ?, ?)", [
							name,
							status,
							now,
							now,
							meta,
							cwd,
						]);
					}
				});
			const MEMINFO = (availableKb: number, totalKb = 1_000_000) =>
				`MemTotal:       ${totalKb} kB\nMemFree:          1000 kB\nMemAvailable:   ${availableKb} kB\n`;
			/** A host reader: `load15` over `cpuCount` CPUs, `meminfo` text and a cgroup read (none by default). */
			const hostLoad = (
				load15: number,
				cpuCount: number,
				meminfo: string | undefined,
				cgroup: HostLoadReader["cgroup"] = () => undefined,
			) => ({ loadavg: () => [0, 0, load15], cpuCount: () => cpuCount, meminfo: () => meminfo, cgroup });
			const pressure = (...reader: Parameters<typeof hostLoad>) =>
				findGate("host_pressure", { hostLoad: hostLoad(...reader) });

			test("AC-6: disk_low opens under 5 GiB or under 10% free, whichever trips first", () => {
				expect(diskGate({ "/a": [4, 100] })).toEqual(judged("disk_low", "open", "path=/a free_gib=4.0 pct=4"));
				expect(diskGate({ "/a": [8, 50] })).toEqual(judged("disk_low", "closed", "path=/a free_gib=8.0 pct=16"));
				expect(diskGate({ "/a": [20, 400] })).toMatchObject({ state: "open", detail: "path=/a free_gib=20.0 pct=5" });
				// Exactly 5 GiB and exactly 10% are not low.
				expect(diskGate({ "/a": [5, 50] })?.state).toBe("closed");
			});

			test("disk_low: any low path opens it and the detail names the tightest; unreadable paths are skipped", () => {
				expect(diskGate({ "/home": [80, 100], "/agent": [4, 100], "/x": [9, 100] })).toMatchObject({
					state: "open",
					detail: "path=/agent free_gib=4.0 pct=4",
				});
				expect(diskGate({ "/home": [80, 100] }, ["/home", "/gone"])).toMatchObject({
					state: "closed",
					detail: "path=/home free_gib=80.0 pct=80",
				});
				expect(diskGate({}, ["/gone"])).toEqual({ name: "disk_low", state: "closed", detail: "statfs=unavailable" });
			});

			test("disk_low: an open lane's repo joins the judged paths (r47 L-F4)", () => {
				const gate = diskGateWith({ "/repo": [4, 100], [home]: [80, 100] }, { laneRepos: ["/repo"] });
				expect(gate).toEqual({ name: "disk_low", state: "open", detail: "path=/repo free_gib=4.0 pct=4" });
				// An explicit diskPaths list still wins: lane repos do not leak into it.
				expect(
					diskGateWith({ "/repo": [4, 100], [home]: [80, 100] }, { diskPaths: [home], laneRepos: ["/repo"] }),
				).toEqual({ name: "disk_low", state: "closed", detail: `path=${home} free_gib=80.0 pct=80` });
			});

			test("disk_low: open lanes' repos are read from the ledger; a closed lane's repo is not judged (r47 L-F4)", () => {
				seedLanes(
					["L-1", "working", JSON.stringify({ repo: "/repo" }), "/repo"],
					// The closed lane's repo is tighter: if it were judged, the detail would name it.
					["L-2", "closed", JSON.stringify({ repo: "/gone-repo" }), "/gone-repo"],
				);
				const gate = diskGateWith({ "/repo": [4, 100], "/gone-repo": [1, 100], [home]: [80, 100] });
				expect(gate).toEqual({ name: "disk_low", state: "open", detail: "path=/repo free_gib=4.0 pct=4" });
			});

			test("disk_low: a lane without meta.repo is judged by its cwd (r47 L-F4)", () => {
				seedLanes(["L-1", "paused", "{}", "/repo"]);
				const gate = diskGateWith({ "/repo": [1, 100], [home]: [80, 100] });
				expect(gate).toEqual({ name: "disk_low", state: "open", detail: "path=/repo free_gib=1.0 pct=1" });
			});

			test("disk_low: unparseable lane meta still falls back to the lane cwd (r47 L-F4)", () => {
				seedLanes(["L-1", "working", "not-json", "/repo"]);
				const gate = diskGateWith({ "/repo": [1, 100], [home]: [80, 100] });
				expect(gate).toEqual({ name: "disk_low", state: "open", detail: "path=/repo free_gib=1.0 pct=1" });
			});

			test("disk_low: only closed lanes means no lane repo is judged (r47 L-F4)", () => {
				seedLanes(["L-1", "closed", JSON.stringify({ repo: "/repo" }), "/repo"]);
				const gate = diskGateWith({ "/repo": [4, 100], [home]: [80, 100] });
				expect(gate).toEqual({ name: "disk_low", state: "closed", detail: `path=${home} free_gib=80.0 pct=80` });
			});

			test("AC-6: host_pressure opens at load15 >= 2 x cpus or MemAvailable under 5%, closed otherwise", () => {
				expect(pressure(8, 4, MEMINFO(500_000))).toEqual({
					name: "host_pressure",
					state: "open",
					detail: "load15=8.00 cpus=4 mem_avail_pct=50 cgroup=absent cgroup_high_free_pct=? cgroup_hard_free_pct=?",
				});
				expect(pressure(7.99, 4, MEMINFO(500_000))?.state).toBe("closed");
				expect(pressure(0.5, 4, MEMINFO(49_999))).toMatchObject({
					state: "open",
					detail: "load15=0.50 cpus=4 mem_avail_pct=4 cgroup=absent cgroup_high_free_pct=? cgroup_hard_free_pct=?",
				});
				expect(pressure(0.5, 4, MEMINFO(50_000))?.state).toBe("closed");
				expect(pressure(1, 4, undefined)).toMatchObject({
					state: "closed",
					detail:
						"load15=1.00 cpus=4 mem_avail_pct=unknown cgroup=absent cgroup_high_free_pct=? cgroup_hard_free_pct=?",
				});
			});

			test("host_pressure opens on a tight cgroup budget and names version·pcts·incompleteness in the detail", () => {
				const budget = (pct: number) => ({
					path: "/cg/app.slice",
					limitBytes: 1000,
					currentBytes: 1000 - Math.round(10 * pct),
					reclaimableBytes: 0,
					chargedFreePct: pct,
					freePct: pct,
				});
				const tight = (highPct: number | null, hardPct: number | null, incomplete = false) =>
					pressure(0, 4, MEMINFO(500_000), () => ({
						version: 2,
						hard: hardPct === null ? null : budget(hardPct),
						high: highPct === null ? null : budget(highPct),
						incomplete,
					}));
				// 9% free on the tightest visible budget: open at the 10% floor, with the pcts in the detail.
				expect(tight(null, 9)).toEqual({
					name: "host_pressure",
					state: "open",
					detail: "load15=0.00 cpus=4 mem_avail_pct=50 cgroup=v2 cgroup_high_free_pct=? cgroup_hard_free_pct=9",
				});
				expect(tight(9.9, 60)).toMatchObject({
					state: "open",
					detail: "load15=0.00 cpus=4 mem_avail_pct=50 cgroup=v2 cgroup_high_free_pct=9 cgroup_hard_free_pct=60",
				});
				// Exactly 10% is not under the floor; an incomplete read alone never opens the gate.
				expect(tight(10, 10)?.state).toBe("closed");
				expect(tight(null, null, true)).toMatchObject({
					state: "closed",
					detail:
						"load15=0.00 cpus=4 mem_avail_pct=50 cgroup=v2 cgroup_high_free_pct=? cgroup_hard_free_pct=? cgroup_incomplete=1",
				});
				// A read that found no hierarchy at all says so.
				expect(
					pressure(0, 4, MEMINFO(500_000), () => ({ version: null, hard: null, high: null, incomplete: false })),
				).toMatchObject({
					state: "closed",
					detail: "load15=0.00 cpus=4 mem_avail_pct=50 cgroup=none cgroup_high_free_pct=? cgroup_hard_free_pct=?",
				});
			});

			test("both gates sit with the filesystem gates, so a missing ledger still reports them", () => {
				const names = collectGates({
					homeDir: home,
					now,
					diskPaths: ["/a"],
					statfs: statfs({ "/a": [50, 100] }),
					hostLoad: hostLoad(0, 4, MEMINFO(500_000)),
				}).map((g) => g.name);
				expect(names.slice(names.indexOf("frozen"), names.indexOf("inbound_starved"))).toEqual([
					"frozen",
					"disk_low",
					"host_pressure",
				]);
			});
		});

		test("all gates close for a freshly backed-up, idle bot", () => {
			writeStamp(0);
			writeHeartbeat(0);
			seedDb((db) => {
				db.run(
					"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at) VALUES ('C:1.1', 'discord/dm/200000000000000001', 1, 't', 'answered', ?, ?)",
					[now, now],
				);
				db.run(
					"INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, state, next_at, created_at) VALUES ('discord/dm/200000000000000001', 'op1', 0, '1.1', 'b', 'confirmed', ?, ?)",
					[now, now],
				);
				db.run("INSERT INTO lanes (name, status, created_at, updated_at) VALUES ('l1', 'closed', ?, ?)", [now, now]);
			});
			for (const name of [
				"backup_age",
				"sweep_stalled",
				"inbound_starved",
				"deliveries_overdue",
				"lanes_stuck",
				"monitors_failed",
				"monitors_stalled",
				"turns_failing",
			]) {
				expect(gateState(name).state).toBe("closed");
			}
		});

		test("backup_age opens without a stamp and after the 36h window", () => {
			expect(gateState("backup_age").state).toBe("open");
			expect(gateState("backup_age").detail).toBe("stamp=missing");
			writeStamp(37 * 3_600_000);
			expect(gateState("backup_age").state).toBe("open");
			writeStamp(1 * 3_600_000);
			expect(gateState("backup_age").state).toBe("closed");
		});

		test("backup_age opens when the stamped db file is gone, even with a fresh stamp (r31 F1)", () => {
			writeStamp(1 * 3_600_000);
			expect(gateState("backup_age").state).toBe("closed");
			rmSync(join(home, "backups", "jabbu-x.db"));
			expect(gateState("backup_age")).toEqual({ state: "open", detail: "file=missing" });
		});

		test("sweep_stalled: missing stamp is unknown (nothing to judge); the gate opens past 3 sweeps", () => {
			writeStamp(0);
			expect(gateState("sweep_stalled")).toEqual({ state: "unknown", detail: "stamp=missing" });
			// The heartbeat ages on the fake clock alone: exactly three sweeps is still alive, one past opens.
			writeHeartbeat(SWEEP_STALLED_MS);
			expect(gateState("sweep_stalled").state).toBe("closed");
			writeHeartbeat(SWEEP_STALLED_MS + 1);
			expect(gateState("sweep_stalled").state).toBe("open");
			// A daemon dated ahead of `now` is corruption, not an immortal heartbeat (same rule as backup_age).
			writeHeartbeat(-2 * 60 * 60_000);
			expect(gateState("sweep_stalled")).toEqual({ state: "open", detail: "ts_in_future" });
		});

		test("readSweepHeartbeat parses the observed loop delay and falls back gracefully", () => {
			expect(readSweepHeartbeat(home)).toBeUndefined();
			writeHeartbeat(0, 137);
			expect(readSweepHeartbeat(home)).toMatchObject({ loopMs: 137 });
			// No usable ts= is no evidence of a sweep, not a fresh one from the file's mtime (qa-l #12).
			writeFileSync(join(home, "sweep-heartbeat"), "ts=not-a-date loop_ms=x\n");
			expect(readSweepHeartbeat(home)).toBeUndefined();
		});

		function resetDb(): void {
			rmSync(join(home, "jabbu.db"), { force: true });
		}

		const APPROVALS_DDL =
			"CREATE TABLE approvals (approval_id TEXT PRIMARY KEY, status TEXT NOT NULL, origin_key TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)";

		/** Creates `usage_daily` and books each `[day, cost, calls]` row on the owner DM. */
		function usageLedger(db: Database, ...rows: Array<[day: string, cost: number, calls: number]>): void {
			db.run(
				"CREATE TABLE usage_daily (day TEXT NOT NULL, origin_key TEXT NOT NULL, cost REAL NOT NULL, calls INTEGER NOT NULL, PRIMARY KEY(day, origin_key))",
			);
			for (const row of rows) {
				db.run(
					"INSERT INTO usage_daily (day, origin_key, cost, calls) VALUES (?, 'discord/dm/200000000000000001', ?, ?)",
					row,
				);
			}
		}

		/** `cost_cap` with a `dailyCapUsd` ceiling in Asia/Seoul; no ceiling when undefined. */
		const capGate = (dailyCapUsd: number | undefined) =>
			findGate("cost_cap", dailyCapUsd === undefined ? {} : { dailyCap: { usd: dailyCapUsd, timezone: "Asia/Seoul" } });

		/** Seeds confirmed deliveries on `origin`, each `[op, body, ageMs]`: created `ageMs` ago, the turns_failing window. */
		function seedNotices(origin: string, ...notices: Array<[op: string, body: string, ageMs: number]>): void {
			seedDb((db) => {
				for (const [op, body, ageMs] of notices) {
					db.run(
						"INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, state, next_at, created_at) VALUES (?, ?, 0, 't', ?, 'confirmed', ?, ?)",
						[origin, op, body, now, now - ageMs],
					);
				}
			});
		}
		const turnFailed = (reason: string) => `[turn failed] ${reason} — 다시 보내 주세요`;
		const peerFailed = (head: string, reason = "rpc_error") =>
			`${head} 응답 실패(${reason}) — 시간을 두고 다시 요청하거나 오너에게 알려 주세요`;

		/** A turn in flight on `origin`: dispatched and last heard from (null: never) at the given times. */
		function turn(
			db: Database,
			origin: string,
			dispatchedAt: number,
			lastEventAt: number | null,
			createdAt = dispatchedAt,
		) {
			db.run(
				"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, last_event_at) VALUES (?, ?, 1, 't', 'dispatched', ?, ?, ?)",
				[`${origin}:${dispatchedAt}`, origin, createdAt, dispatchedAt, lastEventAt],
			);
		}

		test("heartbeat round-trip: discord and draining fields parse; malformed or absent fields stay undefined", () => {
			writeFields(`discord=down discord_since=${new Date(now - 5_000).toISOString()} draining=1`);
			const parsed = readSweepHeartbeat(home);
			expect(parsed?.discord).toEqual({ state: "down", since: new Date(now - 5_000) });
			expect(parsed?.draining).toBe(true);
			writeFields(`discord=up discord_since=${new Date(now).toISOString()} draining=0`);
			expect(readSweepHeartbeat(home)).toMatchObject({ discord: { state: "up" }, draining: false });
			writeFields(`discord=connecting discord_since=${new Date(now - 5_000).toISOString()} draining=0`);
			expect(readSweepHeartbeat(home)).toMatchObject({ discord: { state: "connecting" }, draining: false });
			writeFields("discord=weird discord_since=nope draining=2");
			const bad = readSweepHeartbeat(home);
			expect(bad?.discord).toBeUndefined();
			expect(bad?.draining).toBeUndefined();
			writeHeartbeat(0);
			expect(readSweepHeartbeat(home)?.discord).toBeUndefined();
			expect(readSweepHeartbeat(home)?.draining).toBeUndefined();
		});

		test("heartbeat round-trip: the Discord gateway state is written only when given", () => {
			const writer = new SweepHeartbeatWriter(home);
			try {
				writer.beat(now, { discord: { state: "down", since: now - 4_000 }, draining: false });
				expect(readSweepHeartbeat(home)).toMatchObject({
					discord: { state: "down", since: new Date(now - 4_000) },
					draining: false,
				});
				writer.beat(now, { draining: false });
				expect(readSweepHeartbeat(home)?.discord).toBeUndefined();
			} finally {
				writer.stop();
			}
		});

		test("discord_disconnected (UX-22): only with channels.discord; no discord field is unknown, 10 minutes down opens, a future since opens", () => {
			const discordGate = (discordConfigured?: boolean) =>
				findGate("discord_disconnected", discordConfigured === undefined ? {} : { discordConfigured });
			/** A heartbeat whose gateway has been `state` since `sinceMs`. */
			const gateway = (state: string, sinceMs: number) =>
				writeFields(`discord=${state} discord_since=${new Date(sinceMs).toISOString()} draining=0`);
			gateway("down", now - 3 * SOCKET_DOWN_MS);
			expect(discordGate()).toBeUndefined();
			expect(discordGate(false)).toBeUndefined();
			expect(discordGate(true)).toEqual(judged("discord_disconnected", "open", "discord=down minutes=30"));
			gateway("down", now - SOCKET_DOWN_MS);
			expect(discordGate(true)).toEqual(judged("discord_disconnected", "open", "discord=down minutes=10"));
			gateway("down", now - SOCKET_DOWN_MS + 1);
			expect(discordGate(true)?.state).toBe("closed");
			gateway("down", now + 2 * 60 * 60_000);
			expect(discordGate(true)).toEqual(judged("discord_disconnected", "open", "discord=down ts_in_future"));
			gateway("connecting", now - 3 * SOCKET_DOWN_MS);
			expect(discordGate(true)).toEqual(judged("discord_disconnected", "open", "discord=connecting minutes=30"));
			gateway("connecting", now - 5 * 60_000);
			expect(discordGate(true)?.state).toBe("closed");
			gateway("up", now - 3 * SOCKET_DOWN_MS);
			expect(discordGate(true)).toEqual({ name: "discord_disconnected", state: "closed", detail: "discord=up" });
			// A stamp without the discord field: the gateway never reported, nothing to judge.
			writeFields("draining=0");
			expect(discordGate(true)).toEqual({ name: "discord_disconnected", state: "unknown", detail: "discord=missing" });
			rmSync(join(home, "sweep-heartbeat"));
			expect(discordGate(true)).toEqual({ name: "discord_disconnected", state: "unknown", detail: "stamp=missing" });
			expect(gateText("discord_disconnected")).toEqual({
				label: "Discord 게이트웨이가 10분 넘게 끊김",
				todo: "네트워크·Discord 토큰과 데몬 로그 확인",
			});
		});

		describe("monitors_stalled", () => {
			const CRON = '{"kind":"cron","schedule":"*/5 * * * *","timezone":"UTC"}';
			const INTERVAL = '{"kind":"script","command":["/bin/true"],"intervalMs":300000}';

			beforeEach(() => writeStamp(0));

			/** Interval trigger: next fire = cursor_at + intervalMs, so cursor_at is set to put it `overdueMs` in the past. */
			function seedMonitor(overdueMs: number, trigger = INTERVAL, cursorAt = now - overdueMs - 300_000): void {
				seedDb((db) => {
					db.run("ALTER TABLE monitors ADD COLUMN trigger_json TEXT");
					db.run("ALTER TABLE monitors ADD COLUMN cursor_at INTEGER");
					db.run(
						"INSERT INTO monitors (id, name, enabled, created_at, updated_at, trigger_json, cursor_at) VALUES ('m1', 'n1', 1, ?, ?, ?, ?)",
						[now, now, trigger, cursorAt],
					);
				});
			}

			test("a cron monitor 2h behind opens; draining closes it; a heartbeat without draining is closed heartbeat=old", () => {
				writeFields("draining=0");
				seedMonitor(0, CRON, now - 2 * 3_600_000);
				expect(gateState("monitors_stalled").state).toBe("open");
				expect(gateState("monitors_stalled").detail).toMatch(/^overdue=1$/);
				writeFields("draining=1");
				expect(gateState("monitors_stalled")).toEqual({ state: "closed", detail: "draining" });
				writeHeartbeat(0);
				expect(gateState("monitors_stalled")).toEqual({ state: "closed", detail: "heartbeat=old" });
			});

			test("frozen: a script monitor held back is closed with detail frozen, and stays closed right after unfreeze (#140)", () => {
				writeFields("draining=0");
				writeFreeze(home, { reason: "조사", by: "cli", now: now - 3 * 3_600_000 });
				// The scheduler does not move a script's cursor while frozen: its next fire is 2h past.
				seedMonitor(2 * 3_600_000, INTERVAL);
				expect(gateState("monitors_stalled")).toEqual({ state: "closed", detail: "frozen" });
				expect(gateState("frozen").state).toBe("open");
				clearFreeze(home, now);
				expect(gateState("monitors_stalled")).toEqual({ state: "closed", detail: "overdue=0" });
				// Still not fired a full overdue window after the unfreeze: now it is a stall.
				now += MONITOR_OVERDUE_MS - 1;
				expect(gateState("monitors_stalled")).toEqual({ state: "closed", detail: "overdue=0" });
				now += 1;
				expect(gateState("monitors_stalled")).toEqual({ state: "open", detail: "overdue=1" });
			});

			test("boundary: next fire exactly 15 minutes past opens, 1 ms less is closed", () => {
				writeFields("draining=0");
				seedMonitor(MONITOR_OVERDUE_MS);
				expect(gateState("monitors_stalled")).toEqual({ state: "open", detail: "overdue=1" });
				resetDb();
				seedMonitor(MONITOR_OVERDUE_MS - 1);
				expect(gateState("monitors_stalled")).toEqual({ state: "closed", detail: "overdue=0" });
			});

			/** An `at` one-shot due `overdueMs` ago, with `overlap` and `owed` owed predecessor events (the first `failed` when given). */
			function seedAtMonitor(overdueMs: number, overlap: string, owed: number, failedHead = false): void {
				seedDb((db) => {
					db.run("ALTER TABLE monitors ADD COLUMN trigger_json TEXT");
					db.run("ALTER TABLE monitors ADD COLUMN cursor_at INTEGER");
					db.run("ALTER TABLE monitors ADD COLUMN overlap TEXT");
					db.run(
						"INSERT INTO monitors (id, name, enabled, created_at, updated_at, trigger_json, cursor_at, overlap) VALUES ('m1', 'n1', 1, ?, ?, ?, ?, ?)",
						[now, now, `{"kind":"at","at":"${new Date(now - overdueMs).toISOString()}"}`, now, overlap],
					);
					for (let i = 0; i < owed; i++) {
						db.run(
							"INSERT INTO monitor_events (monitor_id, slot_at, stage, created_at, updated_at) VALUES ('m1', ?, ?, ?, ?)",
							[now - overdueMs, failedHead && i === 0 ? "failed" : "admitted", now, now],
						);
					}
				});
			}

			test("an overlap-held `at` one-shot (skip + owed predecessor) is waiting on purpose, not stalled (r62 monitor F5)", () => {
				writeFields("draining=0");
				seedAtMonitor(2 * 3_600_000, "skip", 1);
				expect(gateState("monitors_stalled")).toEqual({ state: "closed", detail: "overdue=0" });
				// Without the owed predecessor the same row is a real stall.
				resetDb();
				seedAtMonitor(2 * 3_600_000, "skip", 0);
				expect(gateState("monitors_stalled")).toEqual({ state: "open", detail: "overdue=1" });
				// `queue` never holds a one-shot: it fires (and disables) past its predecessor, so it still counts.
				resetDb();
				seedAtMonitor(2 * 3_600_000, "queue", 1);
				expect(gateState("monitors_stalled")).toEqual({ state: "open", detail: "overdue=1" });
			});

			test("a failed head holds only with a full backlog behind it (r62 monitor F5)", () => {
				writeFields("draining=0");
				// Failed head, 2 owed total: `skipBlocked` is false, so the monitor is not held.
				seedAtMonitor(2 * 3_600_000, "skip", 2, true);
				expect(gateState("monitors_stalled")).toEqual({ state: "open", detail: "overdue=1" });
				// Failed head, a full backlog (MONITOR_BACKLOG_MAX = 24) behind it: held, like an admitted head.
				resetDb();
				seedAtMonitor(2 * 3_600_000, "skip", 24, true);
				expect(gateState("monitors_stalled")).toEqual({ state: "closed", detail: "overdue=0" });
			});

			test("old schema is closed schema=old; unparsable trigger counts as overdue; disabled never counts", () => {
				writeFields("draining=0");
				seedDb(() => {});
				expect(gateState("monitors_stalled")).toEqual({ state: "closed", detail: "schema=old" });
				resetDb();
				seedMonitor(2 * 3_600_000, "not json");
				expect(gateState("monitors_stalled")).toEqual({ state: "open", detail: "overdue=1" });
				resetDb();
				seedMonitor(2 * 3_600_000);
				editDb((db) => db.run("UPDATE monitors SET enabled = 0"));
				expect(gateState("monitors_stalled")).toEqual({ state: "closed", detail: "overdue=0" });
			});

			test("db missing: unknown db=missing", () => {
				expect(gateState("monitors_stalled")).toEqual({ state: "unknown", detail: "db=missing" });
			});
		});

		test("a hung turn (old dispatched inbound) opens inbound_starved", () => {
			writeStamp(0);
			seedDb((db) => turn(db, "discord/dm/200000000000000001", now - 11 * 60_000, null, now - 60_000));
			expect(gateState("inbound_starved").state).toBe("open");
		});

		test("inbound_starved measures silence since the last omp event, not the turn's age", () => {
			writeStamp(0);
			seedDb((db) => turn(db, "discord/dm/200000000000000001", now - 35 * 60_000, now - 9 * 60_000, now - 36 * 60_000));
			expect(gateState("inbound_starved")).toEqual({ state: "closed", detail: "silent_old=0" });

			now += 2 * 60_000;
			expect(gateState("inbound_starved")).toEqual({ state: "open", detail: "silent_old=1" });
		});

		describe("origin_silent", () => {
			const pending = (db: Database, id: string, origin: string, ageMs: number) =>
				db.run(
					"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at) VALUES (?, ?, 1, 't', 'pending', ?)",
					[id, origin, now - ageMs],
				);

			beforeEach(() => writeStamp(0));

			test("a message pending 15 minutes opens it; one minute younger does not; monitor rows never count", () => {
				seedDb((db) => {
					pending(db, "C:10.1", "discord/dm/200000000000000001", ORIGIN_SILENT_MS - 60_000);
					pending(db, "C:10.2", "monitor/m1", 2 * ORIGIN_SILENT_MS);
				});
				expect(gateState("origin_silent")).toEqual({ state: "closed", detail: "waiting=0" });
				now += 60_000;
				expect(gateState("origin_silent")).toEqual({ state: "open", detail: "waiting=1 origins=1 oldest_min=15" });
			});

			test("queued behind a turn still emitting events is closed; behind a hung turn it opens", () => {
				seedDb((db) => {
					pending(db, "C:11.1", "discord/dm/200000000000000001", 20 * 60_000);
					turn(db, "discord/dm/200000000000000001", now - 30 * 60_000, now - 60_000);
				});
				expect(gateState("origin_silent").state).toBe("closed");
				now += INBOUND_STARVATION_MS;
				expect(gateState("origin_silent").state).toBe("open");
			});

			test("a restart drain holds pending rows on purpose: closed while draining", () => {
				seedDb((db) => pending(db, "C:12.1", "discord/dm/200000000000000001", 2 * ORIGIN_SILENT_MS));
				writeFields("draining=1");
				expect(gateState("origin_silent")).toEqual({ state: "closed", detail: "draining" });
				writeFields("draining=0");
				expect(gateState("origin_silent").state).toBe("open");
			});

			test("a freeze-held task row does not open it until 15 minutes after the unfreeze", () => {
				seedDb((db) => pending(db, "C:13.1", "jabbu/task/agent1", 30 * 60_000));
				writeFileSync(join(home, "unfrozen-at"), new Date(now - 60_000).toISOString());
				expect(gateState("origin_silent")).toEqual({ state: "closed", detail: "waiting=0" });
				now += 13 * 60_000;
				expect(gateState("origin_silent")).toEqual({ state: "closed", detail: "waiting=0" });
				now += 60_000;
				expect(gateState("origin_silent")).toEqual({ state: "open", detail: "waiting=1 origins=1 oldest_min=44" });
			});

			test("an owner row pending through the unfreeze still opens it: the grace is for held rows only", () => {
				seedDb((db) => pending(db, "C:14.1", "discord/dm/200000000000000001", 30 * 60_000));
				writeFileSync(join(home, "unfrozen-at"), new Date(now - 60_000).toISOString());
				expect(gateState("origin_silent")).toEqual({ state: "open", detail: "waiting=1 origins=1 oldest_min=30" });
			});

			test("a stale unfrozen-at stamp does not hold task rows", () => {
				seedDb((db) => pending(db, "C:15.1", "jabbu/task/agent1", 30 * 60_000));
				writeFileSync(join(home, "unfrozen-at"), new Date(now - 2 * 3_600_000).toISOString());
				expect(gateState("origin_silent")).toEqual({ state: "open", detail: "waiting=1 origins=1 oldest_min=30" });
			});
		});

		test("a turn waiting on a pending approval card is not starved; once the card is decided it is", () => {
			writeStamp(0);
			seedDb((db) => {
				turn(
					db,
					"discord/ch/300000000000000001/t/1700000000000000001",
					now - 20 * 60_000,
					now - 20 * 60_000,
					now - 21 * 60_000,
				);
				db.run(APPROVALS_DDL);
				db.run(
					"INSERT INTO approvals VALUES ('E:5.5', 'pending', 'discord/ch/300000000000000001/t/1700000000000000001', ?, ?), ('E:6.6', 'pending', NULL, ?, ?)",
					[now - 20 * 60_000, now + 10 * 60_000, now - 20 * 60_000, now + 10 * 60_000],
				);
			});
			expect(gateState("inbound_starved")).toEqual({ state: "closed", detail: "silent_old=0" });

			editDb((db) => db.run("UPDATE approvals SET status = 'approved' WHERE approval_id = 'E:5.5'"));
			expect(gateState("inbound_starved")).toEqual({ state: "open", detail: "silent_old=1" });
		});

		test("stuck delivery pump opens deliveries_overdue but sticky ambiguous does not", () => {
			writeStamp(0);
			seedDb((db) => {
				db.run(
					"INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, state, next_at, created_at) VALUES ('o', 'op1', 0, 't', 'b', 'pending', ?, ?)",
					[now - 11 * 60_000, now - 3_600_000],
				);
				db.run(
					"INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, state, next_at, created_at) VALUES ('o', 'op2', 0, 't', 'b', 'failed_ambiguous', ?, ?)",
					[now - 3_600_000, now - 3_600_000],
				);
			});
			expect(gateState("deliveries_overdue").state).toBe("open");
			expect(gateState("deliveries_overdue").detail).toBe("overdue=1");
			// Only the pending row gates; the ambiguous row is visible in status instead.
			editDb((db) => db.run("UPDATE deliveries SET state = 'confirmed' WHERE op_ref = 'op1'"));
			expect(gateState("deliveries_overdue").state).toBe("closed");
		});

		test("qa-l #12: empty or garbage stamp files are no evidence: sweep unknown, backup_age open, not closed by mtime", () => {
			mkdirSync(join(home, "backups"), { recursive: true });
			for (const content of ["", "\0\u0001binary\u00ff", "ts=not-a-date\n"]) {
				writeFileSync(join(home, "backups", STAMP_FILE), content);
				writeFileSync(join(home, "sweep-heartbeat"), content);
				expect(gateState("backup_age")).toEqual({ state: "open", detail: "stamp=missing" });
				expect(gateState("sweep_stalled")).toEqual({ state: "unknown", detail: "stamp=missing" });
			}
		});

		test("qa-l #13: a lane whose last history `at` is not a number falls back to updated_at", () => {
			writeStamp(0);
			const old = now - 25 * 3_600_000;
			seedDb((db) => {
				db.run("ALTER TABLE lanes ADD COLUMN history TEXT");
				for (const [name, at] of [
					["iso", new Date(now - 60_000).toISOString()],
					["nul", null],
				] as const) {
					db.run("INSERT INTO lanes (name, status, history, created_at, updated_at) VALUES (?, 'working', ?, ?, ?)", [
						name,
						JSON.stringify([{ at, event: "created" }]),
						old,
						old,
					]);
				}
			});
			expect(gateState("lanes_stuck").detail).toStartWith("working_old=2 ");
		});

		test("qa-l #14: with a daily ceiling and no ledger, cost_cap is unknown instead of missing", () => {
			expect(capGate(10)).toEqual({ name: "cost_cap", state: "unknown", detail: "db=missing" });
		});

		test("AC-1: a closed lane with land pending or blocked opens lanes_stuck after a day, not before", () => {
			writeStamp(0);
			const lane = (name: string, state: string, age: number) => (db: Database) => {
				db.run("INSERT INTO lanes (name, status, meta, created_at, updated_at) VALUES (?, 'closed', ?, ?, ?)", [
					name,
					JSON.stringify({ land: { state } }),
					now - age,
					now - age,
				]);
			};
			seedDb((db) => {
				db.run("ALTER TABLE lanes ADD COLUMN meta TEXT");
				lane("fresh", "pending", 3_600_000)(db);
				lane("landed", "landed", 25 * 3_600_000)(db);
			});
			expect(gateState("lanes_stuck").state).toBe("closed");
			editDb(lane("old", "pending", 25 * 3_600_000));
			expect(gateState("lanes_stuck").state).toBe("open");
			expect(gateState("lanes_stuck").detail).toContain("unlanded=1");
		});

		test("an old working lane opens lanes_stuck", () => {
			writeStamp(0);
			seedDb((db) => {
				db.run("INSERT INTO lanes (name, status, created_at, updated_at) VALUES ('l1', 'working', ?, ?)", [
					now - 25 * 3_600_000,
					now - 25 * 3_600_000,
				]);
			});
			expect(gateState("lanes_stuck").state).toBe("open");
		});

		test("windowNow (r50 F7): the SQL windows judge the guarded now while cost_cap still reads the wall day", () => {
			writeStamp(0);
			// A forward wall jump past the lane's 24 h window: by raw wall time the lane is 25 h stale.
			const jumped = now + 25 * 3_600_000;
			const day = localDay(jumped, "Asia/Seoul");
			seedDb((db) => {
				db.run("INSERT INTO lanes (name, status, created_at, updated_at) VALUES ('l1', 'working', ?, ?)", [now, now]);
				usageLedger(db, [day, 12.5, 3]);
			});
			const cap = { usd: 10, timezone: "Asia/Seoul" };
			const gates = (windowNow: number | undefined) =>
				collectGates({
					homeDir: home,
					now: jumped,
					...(windowNow === undefined ? {} : { windowNow }),
					dailyCap: cap,
				});
			// Control: raw wall now opens the lane gate — the jump manufactures 25 h of age.
			expect(gates(undefined).find((g) => g.name === "lanes_stuck")?.state).toBe("open");
			// Guarded: the lane is fresh at the guarded now, so the gate stays closed — but the cost ceiling still
			// reads the wall calendar day, so it stays open on the jumped day's spend.
			const guarded = gates(now);
			expect(guarded.find((g) => g.name === "lanes_stuck")).toMatchObject({ state: "closed" });
			expect(guarded.find((g) => g.name === "cost_cap")).toEqual(judged("cost_cap", "open", "today=12.50 cap=10.00"));
		});

		describe("lanes_stuck: orphan, running and approval-wait lanes", () => {
			const old = () => now - 25 * 3_600_000;

			/**
			 * The real ledger's columns on top of the shared DDL (pre-history lanes table, no approvals): lanes get
			 * origin_key and history, approvals the schema's status/origin_key/created_at/expires_at (ms epoch, like
			 * `ApprovalBroker`'s `now + timeoutMs`). Returns a working lane inserter whose last activity is `at`.
			 */
			function laneLedger(db: Database): (name: string, at: number) => void {
				db.run("ALTER TABLE lanes ADD COLUMN origin_key TEXT");
				db.run("ALTER TABLE lanes ADD COLUMN history TEXT");
				db.run(APPROVALS_DDL);
				return (name, at) =>
					db.run(
						"INSERT INTO lanes (name, status, origin_key, history, created_at, updated_at) VALUES (?, 'working', ?, ?, ?, ?)",
						[name, `jabbu/work/${name}`, JSON.stringify([{ at, event: "created" }]), at, at],
					);
			}

			function pendingApproval(db: Database, origin: string, expiresAt: number): void {
				db.run(
					"INSERT INTO approvals (approval_id, status, origin_key, created_at, expires_at) VALUES (?, 'pending', ?, ?, ?)",
					[`E:${origin}`, origin, expiresAt - 30 * 60_000, expiresAt],
				);
			}

			test("lanes_stuck counts only orphan working lanes: a running turn or a pending approval keeps it closed", () => {
				writeStamp(0);
				const seedLanes = (withOrphan: boolean) =>
					seedDb((db) => {
						const lane = laneLedger(db);
						lane("running", old());
						turn(db, "jabbu/work/running", now - 60_000, now - 60_000);
						lane("approval", old());
						pendingApproval(db, "jabbu/work/approval", now + 10 * 60_000);
						if (withOrphan) lane("orphan", old());
					});
				seedLanes(true);
				expect(gateState("lanes_stuck")).toEqual({
					state: "open",
					detail: "working_old=1 running=1 approval_wait=1 unlanded=0",
				});
				resetDb();
				seedLanes(false);
				expect(gateState("lanes_stuck")).toEqual({
					state: "closed",
					detail: "working_old=0 running=1 approval_wait=1 unlanded=0",
				});
			});

			test("an expired card still marked pending (expireStale failing, sweep alive) waits on nobody: the lane is an orphan, the turn starved", () => {
				writeStamp(0);
				writeHeartbeat(0);
				seedDb((db) => {
					laneLedger(db)("approval", old());
					pendingApproval(db, "jabbu/work/approval", now - 60_000);
					// A chat turn hung behind the same kind of stale card.
					turn(db, "discord/ch/300000000000000001/t/1700000000000000001", now - 20 * 60_000, now - 20 * 60_000);
					pendingApproval(db, "discord/ch/300000000000000001/t/1700000000000000001", now - 60_000);
				});
				expect(gateState("sweep_stalled").state).toBe("closed");
				expect(gateState("lanes_stuck")).toEqual({
					state: "open",
					detail: "working_old=1 running=0 approval_wait=0 unlanded=0",
				});
				expect(gateState("inbound_starved")).toEqual({ state: "open", detail: "silent_old=1" });
			});

			test("a turn that keeps emitting events but was dispatched before the lane's 24h silence does not exempt the lane", () => {
				writeStamp(0);
				seedDb((db) => {
					laneLedger(db)("busy", old());
					turn(db, "jabbu/work/busy", old(), now - 60_000);
				});
				expect(gateState("lanes_stuck")).toEqual({
					state: "open",
					detail: "working_old=1 running=0 approval_wait=0 unlanded=0",
				});
			});
		});

		/** A `stage` event of monitor `m1` whose slot, creation and last update are all `ageMs` ago. */
		const monitorEvent = (db: Database, stage: string, ageMs: number) =>
			db.run(
				"INSERT INTO monitor_events (monitor_id, slot_at, stage, created_at, updated_at) VALUES ('m1', ?, ?, ?, ?)",
				[now - ageMs, stage, now - ageMs, now - ageMs],
			);

		test("recent failed_no_retry on an enabled monitor opens monitors_failed", () => {
			writeStamp(0);
			seedDb((db) => {
				db.run("INSERT INTO monitors (id, name, enabled, created_at, updated_at) VALUES ('m1', '아침', 1, ?, ?)", [
					now,
					now,
				]);
				monitorEvent(db, "failed_no_retry", 3_600_000);
			});
			expect(gateState("monitors_failed").state).toBe("open");
			// Old failures do not gate: they already notified once.
			editDb((db) => db.run("UPDATE monitor_events SET updated_at = ?", [now - 48 * 3_600_000]));
			expect(gateState("monitors_failed").state).toBe("closed");
		});

		test("a monitor that succeeded after its recent failed_no_retry has recovered and does not gate", () => {
			writeStamp(0);
			seedDb((db) => {
				db.run("INSERT INTO monitors (id, name, enabled, created_at, updated_at) VALUES ('m1', '회고', 1, ?, ?)", [
					now,
					now,
				]);
				monitorEvent(db, "failed_no_retry", 3_600_000);
				monitorEvent(db, "no_report", 1_800_000);
			});
			expect(gateState("monitors_failed")).toEqual({ state: "closed", detail: "failed_recent=0" });
			// A failure after the success opens it again.
			editDb((db) => monitorEvent(db, "failed_no_retry", 600_000));
			expect(gateState("monitors_failed")).toEqual({ state: "open", detail: "failed_recent=1" });
		});

		test("three recent [turn failed] notices open turns_failing; fewer or older ones do not", () => {
			writeStamp(0);
			seedNotices(
				"discord/dm/200000000000000001",
				["op0", "ECHO fine", 5 * 60_000],
				["op1", turnFailed("rpc_error"), 10 * 60_000],
				["op2", turnFailed("rpc_error"), 20 * 60_000],
				["op3", turnFailed("omp_exited code=137"), 30 * 60_000],
			);
			expect(gateState("turns_failing")).toEqual({ state: "open", detail: "recent=3" });

			editDb((db) => db.run("UPDATE deliveries SET created_at = ? WHERE op_ref = 'op3'", [now - 2 * 3_600_000]));
			expect(gateState("turns_failing")).toEqual({ state: "closed", detail: "recent=2" });
		});

		test("provider-limit failures do not open turns_failing; other failures still do", () => {
			writeStamp(0);
			seedNotices(
				"discord/dm/200000000000000001",
				["op1", turnFailed("429 rate limit exceeded"), 5 * 60_000],
				["op2", turnFailed("quota exhausted"), 10 * 60_000],
				["op3", turnFailed("429 Too Many Requests"), 20 * 60_000],
			);
			expect(gateState("turns_failing")).toEqual({ state: "closed", detail: "recent=0" });

			// Two limit + one other failure: still closed (recent=1).
			editDb((db) => db.run("UPDATE deliveries SET body = ? WHERE op_ref = 'op3'", [turnFailed("rpc_error")]));
			expect(gateState("turns_failing")).toEqual({ state: "closed", detail: "recent=1" });

			// Three non-limit failures: open as before.
			editDb((db) =>
				db.run("UPDATE deliveries SET body = ? WHERE op_ref IN ('op1', 'op2')", [turnFailed("rpc_error")]),
			);
			expect(gateState("turns_failing")).toEqual({ state: "open", detail: "recent=3" });
		});

		test("peer-shaped provider-limit notices do not open turns_failing either", () => {
			writeStamp(0);
			seedNotices(
				"discord/ch/300000000000000001/t/1",
				["pf1", peerFailed("<@222222222222222222>", "429 rate limit exceeded"), 600_000],
				["pf2", peerFailed("<@222222222222222222>", "quota exhausted"), 600_000],
				["pf3", peerFailed("<@222222222222222222>"), 600_000],
			);
			expect(gateState("turns_failing")).toEqual({ state: "closed", detail: "recent=1" });
		});

		test("recent peer failure notices open turns_failing; quoting or discussing the mark does not", () => {
			writeStamp(0);
			seedNotices(
				"discord/ch/300000000000000001/t/1",
				["pf1", peerFailed("<@222222222222222222> <@111111111111111111>"), 600_000],
				["pf2", peerFailed("{{mention:222222222222222222}}"), 600_000],
				["pf3", peerFailed("<@222222222222222222>"), 600_000],
				// Not failure notices: an answer quoting the mark mid-body, a code block about it, a bare mention head.
				["q1", "방금 거기서 응답 실패(rpc_error)가 떴다고 하던데", 600_000],
				["q2", "```\n<@222222222222222222> 응답 실패(x)\n```", 600_000],
				["q3", "<@222222222222222222> 확인했어", 600_000],
				["q4", "<@222222222222222222> 아까 <@111111111111111111> 응답 실패(rpc_error) 봤어?", 600_000],
				["q5", "<@222222222222222222> 확인\n> 응답 실패(500)", 600_000],
			);
			expect(gateState("turns_failing")).toEqual({ state: "open", detail: "recent=3" });
		});

		test("inbound_identity_conflicts reports the last 24h and never opens; a ledger without the table reads zero", () => {
			writeStamp(0);
			seedDb(() => {});
			expect(gateState("inbound_identity_conflicts")).toEqual({ state: "closed", detail: "last24h=0" });
			editDb((db) => {
				db.run(
					"CREATE TABLE inbound_conflicts (conflict_id INTEGER PRIMARY KEY AUTOINCREMENT, platform_message_id TEXT NOT NULL, origin_key TEXT NOT NULL, created_at INTEGER NOT NULL)",
				);
				const insert =
					"INSERT INTO inbound_conflicts (platform_message_id, origin_key, created_at) VALUES (?, 'o1', ?)";
				db.run(insert, ["m1", now - 3_600_000]);
				db.run(insert, ["m2", now - 23 * 3_600_000]);
				db.run(insert, ["m3", now - 25 * 3_600_000]);
			});
			expect(gateState("inbound_identity_conflicts")).toEqual({ state: "closed", detail: "last24h=2" });
		});

		test("cost_cap exists only with a daily ceiling: open at the day's total, closed under it", () => {
			seedDb((db) => usageLedger(db, [localDay(now, "Asia/Seoul"), 12.5, 3], ["20200101", 99, 1]));
			expect(capGate(undefined)).toBeUndefined();
			expect(capGate(10)).toEqual({ name: "cost_cap", state: "open", detail: "today=12.50 cap=10.00" });
			expect(capGate(12.5)?.state).toBe("open");
			expect(capGate(12.51)).toMatchObject({ state: "closed", detail: "today=12.50 cap=12.51" });
		});

		test("cost_cap reads zero spend on a ledger without usage_daily (an older bot) instead of judging unknown", () => {
			seedDb(() => undefined);
			expect(capGate(10)).toEqual({ name: "cost_cap", state: "closed", detail: "today=0.00 cap=10.00" });
		});

		test("no database file leaves the db gates unknown while backup_age still reports", () => {
			expect(gateState("inbound_starved").detail).toBe("db=missing");
			expect(gateState("inbound_starved").state).toBe("unknown");
			expect(gateState("backup_age").state).toBe("open");
		});

		test("omp_runtime opens for a non-omp or missing executable, closes for one answering omp/<x.y.z>, and is omitted without omp", () => {
			const runtimeGate = (ompExecutable: string) => findGate("omp_runtime", { ompExecutable });
			const executable = (version: string) => {
				const root = mkdtempSync(join(home, "bin-"));
				writeFileSync(join(root, "omp"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
				return join(root, "omp");
			};
			expect(runtimeGate(executable("1.4.4"))).toMatchObject({ state: "open" });
			expect(runtimeGate(executable("1.4.4"))?.detail).toStartWith("omp_executable_missing version=unrecognized");
			expect(runtimeGate(executable("omp/19.0.0"))).toMatchObject({ state: "closed", detail: "ok" });
			expect(runtimeGate(join(home, "no-such-omp"))).toMatchObject({ state: "open" });
			expect(collectGates({ homeDir: home, now }).some((g) => g.name === "omp_runtime")).toBe(false);
		});
	});

	describe("jabbu-pocket gates: open, closed and unknown (판정불가)", () => {
		/** Disk and host load injected calm, so the exit code never depends on this machine. */
		const calm: GatesCommandDeps = {
			now: () => now,
			statfs: () => ({ bavail: 50 * 262_144, blocks: 100 * 262_144, bsize: 4096 }), // 50 of 100 GiB free
			hostLoad: IDLE_HOST_LOAD,
		};

		function runGates(args: string[]): { code: number; out: string } {
			const out: string[] = [];
			const write = process.stdout.write.bind(process.stdout);
			process.stdout.write = ((chunk: string) => {
				out.push(String(chunk));
				return true;
			}) as typeof process.stdout.write;
			try {
				return { code: gatesCommand(args, home, calm), out: out.join("") };
			} finally {
				process.stdout.write = write;
			}
		}
		const lastLine = (out: string) => out.trimEnd().split("\n").pop();

		test("a home no daemon ever ran in (fresh backup stamp only): exit 0, unknown=9; --strict exits 1; --json counts unknown", () => {
			writeStamp(0);
			const plain = runGates([]);
			expect(plain.code).toBe(0);
			expect(lastLine(plain.out)).toBe(
				"gates_done open=0 unknown=9 total=13 unknown_gates=sweep_stalled,inbound_starved,origin_silent,deliveries_overdue,deliveries_ambiguous_stuck,lanes_stuck,monitors_failed,monitors_stalled,turns_failing",
			);
			expect(runGates(["--strict"]).code).toBe(1);
			const json = runGates(["--json"]);
			expect(json.code).toBe(0);
			const parsed = JSON.parse(json.out) as { open: number; unknown: number; gates: Array<{ state: string }> };
			expect(parsed).toMatchObject({ open: 0, unknown: 9 });
			expect(parsed.gates.filter((gate) => gate.state === "unknown")).toHaveLength(9);
			expect(runGates(["--json", "--strict"]).code).toBe(1);
		});

		test("a healthy home passes --strict; a corrupt ledger still opens ledger_unreadable with exit 1", () => {
			writeStamp(0);
			writeFileSync(join(home, "sweep-heartbeat"), `ts=${new Date(now).toISOString()} loop_ms=0 draining=0\n`);
			seedDb(() => {});
			const strict = runGates(["--strict"]);
			expect(lastLine(strict.out)).toBe("gates_done open=0 unknown=0 total=14");
			expect(strict.code).toBe(0);

			writeFileSync(join(home, "jabbu.db"), "not a database at all\n".repeat(500));
			const corrupt = runGates([]);
			expect(corrupt.code).toBe(1);
			expect(corrupt.out).toContain("gate=ledger_unreadable state=open");
			expect(lastLine(corrupt.out)).toStartWith("gates_done open=1 unknown=0 total=6 opened=ledger_unreadable(");
			expect(runGates(["--strict"]).code).toBe(1);
		});

		test("--ko keeps the exit code and the gate lines, and names open and unjudged gates by their dashboard label", () => {
			writeStamp(0);
			const fresh = runGates(["--ko", "--strict"]);
			expect(fresh.code).toBe(1);
			expect(fresh.out).toContain("gate=lanes_stuck state=unknown");
			expect(lastLine(fresh.out)).toStartWith("판정 못 한 게이트 9개 — ");
			expect(lastLine(fresh.out)).toContain(gateText("lanes_stuck").label);

			writeFileSync(join(home, "sweep-heartbeat"), `ts=${new Date(now).toISOString()} loop_ms=0 draining=0\n`);
			seedDb(() => {});
			const healthy = runGates(["--ko", "--strict"]);
			expect(healthy.code).toBe(0);
			expect(lastLine(healthy.out)).toBe("게이트 14개 모두 정상");

			writeFileSync(join(home, "jabbu.db"), "not a database at all\n".repeat(500));
			const corrupt = runGates(["--ko"]);
			expect(corrupt.code).toBe(1);
			expect(lastLine(corrupt.out)).toStartWith(`게이트 1/6개 열림 — ${gateText("ledger_unreadable").label}(`);
			expect(lastLine(corrupt.out)).toEndWith(` · 할 일: ${gateText("ledger_unreadable").todo}`);
		});
	});

	describe("JABBU_TEST_HOST_LOAD test hook", () => {
		test("JABBU_TEST_HOST_LOAD is inert without JABBU_TEST_HOOKS=1, so production always reads this machine", () => {
			expect(testHostLoad({})).toBeUndefined();
			expect(testHostLoad({ JABBU_TEST_HOST_LOAD: "idle" })).toBeUndefined();
			expect(testHostLoad({ JABBU_TEST_HOOKS: "0", JABBU_TEST_HOST_LOAD: "idle" })).toBeUndefined();
			expect(testHostLoad({ JABBU_TEST_HOOKS: "1" })).toBeUndefined();
		});

		test("with JABBU_TEST_HOOKS=1, idle closes host_pressure and any other value is refused", () => {
			const idle = testHostLoad({ JABBU_TEST_HOOKS: "1", JABBU_TEST_HOST_LOAD: "idle" });
			expect(idle).toBe(IDLE_HOST_LOAD);
			const gate = findGate("host_pressure", { hostLoad: idle });
			expect(gate?.state).toBe("closed");
			expect(() => testHostLoad({ JABBU_TEST_HOOKS: "1", JABBU_TEST_HOST_LOAD: "busy" })).toThrow("unknown value busy");
		});
	});

	describe("JABBU_TEST_STATFS test hook", () => {
		test("JABBU_TEST_STATFS is inert without JABBU_TEST_HOOKS=1, so production always reads this machine", () => {
			expect(testStatfs({})).toBeUndefined();
			expect(testStatfs({ JABBU_TEST_STATFS: "roomy" })).toBeUndefined();
			expect(testStatfs({ JABBU_TEST_HOOKS: "0", JABBU_TEST_STATFS: "roomy" })).toBeUndefined();
			expect(testStatfs({ JABBU_TEST_HOOKS: "1" })).toBeUndefined();
		});

		test("with JABBU_TEST_HOOKS=1, roomy closes disk_low and any other value is refused", () => {
			const roomy = testStatfs({ JABBU_TEST_HOOKS: "1", JABBU_TEST_STATFS: "roomy" });
			expect(roomy).toBe(ROOMY_STATFS);
			const gate = findGate("disk_low", { statfs: roomy });
			expect(gate?.state).toBe("closed");
			expect(gate?.detail).toContain("free_gib=50.0 pct=50");
			expect(() => testStatfs({ JABBU_TEST_HOOKS: "1", JABBU_TEST_STATFS: "tight" })).toThrow("unknown value tight");
		});
	});

	describe("drain_orphaned", () => {
		const orphanGate = (isAlive: (pid: number) => boolean = () => false) => findGate("drain_orphaned", { isAlive });
		const beat = (draining: 0 | 1) => writeFields(`draining=${draining}`);
		const lock = (startedAgoMs: number, bootId = currentBootId(), pid = 4242) =>
			writeFileSync(
				join(home, APPLY_LOCK_FILE),
				`${JSON.stringify({ pid, stamp: "20261121-020000", startedAt: new Date(now - startedAgoMs).toISOString(), bootId })}\n`,
			);

		test("no drain and no apply lock: no gate; a drain without an apply lock (by hand) stays closed", () => {
			beat(0);
			expect(orphanGate()).toBeUndefined();
			beat(1);
			expect(orphanGate()).toEqual({ name: "drain_orphaned", state: "closed", detail: "apply=none" });
		});

		test("a drain whose apply died opens after DRAIN_ORPHANED_MS; a live apply or no drain keeps it closed", () => {
			beat(1);
			lock(DRAIN_ORPHANED_MS - 60_000);
			expect(orphanGate()).toMatchObject({ state: "closed" });
			lock(DRAIN_ORPHANED_MS + 60_000);
			expect(orphanGate()).toEqual(judged("drain_orphaned", "open", "apply=20261121-020000 pid=4242 gone minutes=11"));
			expect(orphanGate(() => true)).toMatchObject({ state: "closed", detail: "apply=20261121-020000 running" });
			beat(0);
			expect(orphanGate()).toMatchObject({ state: "closed", detail: "draining=0" });
			expect(gateText("drain_orphaned").label).toContain("10분");
		});

		test("an apply lock from before a reboot counts as dead even when its pid runs again", () => {
			beat(1);
			lock(DRAIN_ORPHANED_MS + 60_000, "boot-before-reboot");
			expect(orphanGate(() => true)).toMatchObject({ state: "open" });
		});

		test("a live pid reused after the lock's startedAt reads as a dead apply (r43 F3)", () => {
			// The lock names this very process, but recorded a day before it started: pid reuse, not a live apply.
			beat(1);
			lock(24 * 60 * 60_000, currentBootId(), process.pid);
			expect(orphanGate(() => true)).toEqual(
				judged("drain_orphaned", "open", `apply=20261121-020000 pid=${process.pid} gone minutes=1440`),
			);
			// Control: the same pid recorded at now is the live holder.
			lock(0, currentBootId(), process.pid);
			expect(orphanGate(() => true)).toMatchObject({ state: "closed", detail: "apply=20261121-020000 running" });
		});

		test("an apply lock without a heartbeat stamp has nothing to judge", () => {
			lock(DRAIN_ORPHANED_MS + 60_000);
			expect(orphanGate()).toEqual({ name: "drain_orphaned", state: "unknown", detail: "stamp=missing" });
		});
	});

	describe("herdr_unreachable (herdr-health stamp)", () => {
		const herdrGate = () => findGate("herdr_unreachable");
		const stamp = (ageMs: number, fails: number) =>
			writeFileSync(
				join(home, HERDR_HEALTH_FILE),
				`ts=${new Date(now - ageMs).toISOString()} ok=${fails === 0 ? 1 : 0} fails=${fails} since=2026-11-05T00:00:00.000Z\n`,
			);
		const down: RunProcessResult = { code: 1, stdout: "", stderr: "server not running\n", timedOut: false };
		/** A probe whose status checks answer off `answers` (then a bare exit 0), each bounded to 10 s and logged on `calls`. */
		const probe = (answers: RunProcessResult[], calls: string[][] = []) =>
			new HerdrHealthProbe({
				homeDir: home,
				bin: "/opt/herdr",
				run: async (cmd, opts) => {
					calls.push(cmd);
					expect(opts.timeoutMs).toBe(10_000);
					return answers.shift() ?? { code: 0, stdout: "", timedOut: false };
				},
				now: () => now,
			});

		test("no stamp: no gate; two failures closed, three open; a stamp older than three task sweeps is stale", () => {
			expect(herdrGate()).toBeUndefined();
			stamp(60_000, 2);
			expect(herdrGate()).toMatchObject({ state: "closed", detail: "ok" });
			stamp(60_000, 3);
			expect(herdrGate()).toEqual(judged("herdr_unreachable", "open", "fails=3 since=2026-11-05T00:00:00.000Z"));
			stamp(HERDR_HEALTH_STALE_MS + 1_000, 5);
			expect(herdrGate()).toMatchObject({ state: "closed", detail: "stamp=stale" });
			expect(HERDR_HEALTH_STALE_MS).toBe(15 * 60_000);
		});

		test("a future-dated stamp with three failures is unjudgeable, not open; just inside tolerance it opens", () => {
			stamp(-2 * 3_600_000, 3);
			expect(herdrGate()).toMatchObject({ state: "closed", detail: "ts_in_future" });
			stamp(-59 * 60_000, 3);
			expect(herdrGate()?.state).toBe("open");
			stamp(60_000, 3);
			expect(herdrGate()?.state).toBe("open");
		});

		test("the probe counts consecutive failed status checks, resets on success, and continues the streak after a restart", async () => {
			const answers: RunProcessResult[] = [];
			const calls: string[][] = [];
			const running: RunProcessResult = {
				code: 0,
				stdout: "status: running\nversion: 0.9.5\nsocket: /tmp/h.sock\n",
				timedOut: false,
			};

			const first = probe(answers, calls);
			answers.push(down, down);
			expect((await first.check()).fails).toBe(1);
			expect(await first.check()).toMatchObject({ ok: false, fails: 2, error: "server_not_running" });
			expect(calls[0]).toEqual(["/opt/herdr", "status", "server"]);
			expect(herdrGate()?.state).toBe("closed");

			const restarted = probe(answers, calls);
			answers.push(down);
			expect((await restarted.check()).fails).toBe(3);
			expect(herdrGate()?.state).toBe("open");
			expect(readHerdrHealth(home)?.since).toBe(new Date(now).toISOString());

			answers.push(running);
			expect(await restarted.check()).toMatchObject({ ok: true, fails: 0, since: "-" });
			expect(herdrGate()).toMatchObject({ state: "closed", detail: "ok" });
			// exit 0 without a running line still counts as a failure
			answers.push({ code: 0, stdout: "status: stopped\n", timedOut: false });
			expect((await restarted.check()).fails).toBe(1);
		});

		test("a stale pre-outage streak is not continued after a restart: one fresh failure starts at 1", async () => {
			stamp(HERDR_HEALTH_STALE_MS + 1_000, 2); // fails=2 from before a >15min outage
			const answers: RunProcessResult[] = [];
			const restarted = probe(answers);
			answers.push(down, down);
			expect((await restarted.check()).fails).toBe(1);
			expect(herdrGate()?.state).toBe("closed");
			expect((await restarted.check()).fails).toBe(2);
			expect(herdrGate()?.state).toBe("closed");
		});
	});

	describe("gateOptionsFromConfig: the sweep, /status, `jabbu-pocket status` and the dashboard judge the same gates", () => {
		test("maps the config to the omp, offsite and cost-cap options; none without a config", () => {
			const ompExecutable = join(home, "no-such-omp");
			expect(gateOptionsFromConfig({ timezone: "Asia/Seoul", ompExecutable, costCap: { dailyUsd: 5 } })).toEqual({
				ompExecutable,
				offsiteConfigured: false,
				discordConfigured: false,
				dailyCap: { usd: 5, timezone: "Asia/Seoul" },
				hostSessionCeiling: 8,
			});
			expect(
				gateOptionsFromConfig({
					timezone: "Asia/Seoul",
					ompExecutable,
					agent: "agy",
					ompProfile: "work",
					offsite: { ssh: "backup", remoteDir: "/b" },
					channels: { discord: { guildIds: ["1"] } },
				}),
			).toEqual({ ompProfile: "work", offsiteConfigured: true, discordConfigured: true, hostSessionCeiling: 8 });
			expect(gateOptionsFromConfig(undefined)).toEqual({});
		});

		test("an omp_runtime gate the sweep opens is listed by the status fallback too", () => {
			const options = gateOptionsFromConfig({ timezone: "Asia/Seoul", ompExecutable: join(home, "no-such-omp") });
			const report = readStatusFromDb(
				join(home, "jabbu.db"),
				"omp-test 0",
				"Asia/Seoul",
				options,
				IDLE_HOST_LOAD,
				ROOMY_STATFS,
			);
			expect(report.openGates.map((gate) => gate.name)).toContain("omp_runtime");
		});

		test("qa-l #11: an inbound row with state __proto__ stays in the status counts", () => {
			seedDb((db) => {
				db.run("CREATE TABLE origins (origin_key TEXT PRIMARY KEY, epoch INTEGER NOT NULL)");
				db.run(
					"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at) VALUES ('m1', 'o', 1, 't', '__proto__', 1)",
				);
			});
			const report = readStatusFromDb(
				join(home, "jabbu.db"),
				"omp-test 0",
				"Asia/Seoul",
				{},
				IDLE_HOST_LOAD,
				ROOMY_STATFS,
			);
			expect(Object.getOwnPropertyDescriptor(report.inbound, "__proto__")?.value).toBe(1);
		});
	});

	describe("gateText", () => {
		test("every gate `jabbu-pocket gates` can emit has a real Korean label, not the machine name", () => {
			for (const name of GATE_NAMES) {
				const { label } = gateText(name);
				expect(label, name).not.toBe(name);
			}
		});
	});
});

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
		const d = testDaemon({
			config,
			channels: [discordBinding(new WaitingDiscordTransport())],
			log: createLogger({ sink: () => undefined, clock, redact }),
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

describe("gates-malformed-history", () => {
	let home: string;
	const now = Date.now();

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gates-history-"));
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	const DDL = `
CREATE TABLE inbound (inbound_id INTEGER PRIMARY KEY AUTOINCREMENT, platform_message_id TEXT NOT NULL UNIQUE,
	origin_key TEXT NOT NULL, epoch INTEGER NOT NULL, text_ref TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
	created_at INTEGER NOT NULL, dispatched_at INTEGER, last_event_at INTEGER);
CREATE TABLE deliveries (delivery_id INTEGER PRIMARY KEY AUTOINCREMENT, origin_key TEXT NOT NULL, op_ref TEXT NOT NULL,
	part INTEGER NOT NULL, thread_ref TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
	attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, redelivered INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL, last_error TEXT, UNIQUE (origin_key, op_ref, part));
CREATE TABLE lanes (name TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'working', history TEXT,
	created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
`;

	test("a lane row whose history is not JSON does not blind the other ledger gates", () => {
		mkdirSync(join(home, "backups"), { recursive: true });
		// The stamp names a file the gate now checks exists (r31 F1).
		writeFileSync(join(home, "backups", "jabbu-x.db"), "x");
		writeFileSync(
			join(home, "backups", STAMP_FILE),
			`ts=${new Date(now).toISOString()} file=jabbu-x.db bytes=1 sha256=abc integrity=ok check=quick_check\n`,
		);
		const db = new Database(join(home, "jabbu.db"), { create: true, strict: true });
		db.run(DDL);
		const old = now - 25 * 3_600_000;
		db.run(
			"INSERT INTO lanes (name, status, history, created_at, updated_at) VALUES ('bad', 'working', 'not json', ?, ?)",
			[old, old],
		);
		db.run(
			"INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, state, next_at, created_at) VALUES ('o', 'r', 0, 't', 'b', 'pending', ?, ?)",
			[old, old],
		);
		db.close();
		const gates = collectGates({ homeDir: home, now });
		expect(gates.find((g) => g.name === "ledger_unreadable")).toBeUndefined();
		expect(gates.find((g) => g.name === "deliveries_overdue")?.state).toBe("open");
		expect(gates.find((g) => g.name === "lanes_stuck")?.detail).toStartWith("working_old=1 ");
	});
});

describe("r32-gates-f1-runtime-failure-cache", () => {
	const root = mkdtempSync(join(tmpdir(), "jabbu-r32-gates-f1-"));
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	/** An omp stand-in that counts its own spawns in a side file before running `body`. */
	function countingScript(name: string, body: string): { exe: string; counter: string } {
		const counter = join(root, `${name}.count`);
		writeFileSync(counter, "");
		const exe = join(root, name);
		writeFileSync(exe, `#!/bin/sh\necho x >> ${counter}\n${body}`);
		chmodSync(exe, 0o755);
		return { exe, counter };
	}

	const spawns = (counter: string): number => readFileSync(counter, "utf8").split("\n").filter(Boolean).length;

	describe("r32 gates F1: failed omp runtime verdicts are remembered like good ones", () => {
		test("checkOmpRuntimeSync: a hanging omp is spawned once; later calls return the remembered timeout", () => {
			const { exe, counter } = countingScript("hang-sync", "trap '' TERM\n(sleep 20) &\nsleep 20\n");
			const first = checkOmpRuntimeSync(exe, {}, 300);
			expect(first?.detail).toContain("error=timeout");
			expect(checkOmpRuntimeSync(exe, {}, 300)).toEqual(first);
			expect(spawns(counter)).toBe(1);
		});

		test("checkOmpRuntimeSync: an unrecognised version is spawned once; fixing the binary re-probes it", () => {
			const { exe, counter } = countingScript("bad-sync", 'echo "not-omp 1.0"\n');
			const first = checkOmpRuntimeSync(exe, {}, 1000);
			expect(first?.detail).toContain("version=unrecognized");
			expect(checkOmpRuntimeSync(exe, {}, 1000)).toEqual(first);
			expect(spawns(counter)).toBe(1);
			// Replacing the binary changes its identity (size), so the next call re-probes and succeeds.
			writeFileSync(exe, `#!/bin/sh\necho x >> ${counter}\necho omp/19.0.0\n`);
			expect(checkOmpRuntimeSync(exe, {}, 1000)).toBeUndefined();
			expect(spawns(counter)).toBe(2);
		});

		test("checkOmpRuntime: a timeout is remembered, and the sync path reuses the same memory", async () => {
			const { exe, counter } = countingScript("hang-async", "trap '' TERM\n(sleep 20) &\nsleep 20\n");
			const first = await checkOmpRuntime(exe, {}, 300);
			expect(first?.detail).toContain("error=timeout");
			expect(await checkOmpRuntime(exe, {}, 300)).toEqual(first);
			expect(checkOmpRuntimeSync(exe, {}, 300)).toEqual(first);
			expect(spawns(counter)).toBe(1);
		});

		test("checkOmpRuntime: an unrecognised version remembered by the sync path is reused by the async path", async () => {
			const { exe, counter } = countingScript("bad-async", 'echo "not-omp 1.0"\n');
			const first = checkOmpRuntimeSync(exe, {}, 1000);
			expect(first?.detail).toContain("version=unrecognized");
			expect(await checkOmpRuntime(exe, {}, 1000)).toEqual(first);
			expect(spawns(counter)).toBe(1);
		});

		test("collectGates: a broken omp keeps the omp_runtime gate open without re-spawning it", () => {
			const home = mkdtempSync(join(root, "home-"));
			const { exe, counter } = countingScript("bad-gate", 'echo "not-omp 1.0"\n');
			const now = Date.now();
			const first = collectGates({ homeDir: home, now, ompExecutable: exe }).find((g) => g.name === "omp_runtime");
			expect(first).toMatchObject({ state: "open" });
			expect(first?.detail).toContain("version=unrecognized");
			const second = collectGates({ homeDir: home, now, ompExecutable: exe }).find((g) => g.name === "omp_runtime");
			expect(second).toEqual(first);
			expect(spawns(counter)).toBe(1);
		});
	});

	describe("spawn failures are remembered like other verdicts, unless they may clear by themselves", () => {
		test("a spawn failure is remembered: the next check returns the same verdict instead of spawning again", async () => {
			// A directory passes the identity check (realpath, X_OK, stat) but cannot be run.
			const dir = mkdtempSync(join(root, "dir-"));
			const first = await checkOmpRuntime(dir);
			expect(first?.code).toBe("omp_executable_missing");
			expect(first?.detail).toMatch(/^error=EACCES /);
			expect(await checkOmpRuntime(dir)).toBe(first);
			expect(checkOmpRuntimeSync(dir)).toBe(first);
		});

		test("only an errno that may clear by itself is not a verdict to remember", () => {
			const spawnError = (code: string) => Object.assign(new Error("spawn failed"), { code });
			for (const code of ["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"])
				expect(isTransientSpawnError(spawnError(code))).toBe(true);
			for (const code of ["ENOENT", "EACCES", "E2BIG"]) expect(isTransientSpawnError(spawnError(code))).toBe(false);
			expect(isTransientSpawnError(new Error("spawn failed"))).toBe(false);
		});
	});
});
