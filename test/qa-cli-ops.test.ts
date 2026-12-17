import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	lutimesSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { doctorCommand } from "../src/cli/index";
import { initCommand } from "../src/cli/init";
import { skillsCommand } from "../src/cli/skills";
import { unitsCommand } from "../src/cli/units";
import { defaultHomeDir, loadConfig, workspaceOverlapsHome } from "../src/config";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import { herdrOptionsOf, taskRuntimeOf } from "../src/daemon/daemon-task-resume";
import { checkDiscord, runDoctor } from "../src/daemon/doctor";
import { checkOmpVersion } from "../src/daemon/omp-boot";
import { RestartLauncher } from "../src/daemon/restart";
import { WORKER_CALL_TIMEOUT_MS } from "../src/dispatch/worker-status";
import { createLogger } from "../src/log";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { checkOmpRuntimeSync } from "../src/omp/runtime-check";
import { APPLY_LOCK_FILE, releaseApplyLock } from "../src/ops/apply-lock";
import { acquireApplyLock } from "../src/ops/apply-lock-wait";
import { clearFreeze, freezePath, frozenMessage, readFreeze, unfrozenAtPath, writeFreeze } from "../src/ops/freeze";
import { collectGates, gateOptionsFromConfig } from "../src/ops/gates";
import { gcSessions } from "../src/ops/gc";
import { SweepHeartbeatWriter } from "../src/ops/heartbeat";
import { MEDIA_MAX_AGE_MS, pruneTree, sweepMedia } from "../src/ops/media-prune";
import { resolveRestoreSource, runRestore } from "../src/ops/restore";
import { redact } from "../src/redact";
import { jabbuCli, PINNED_OWNER_DOCS_FILE, pinPrefix } from "../src/safety/prompt";
import { countIncident, incidentSignature } from "../src/store/incidents";
import { chain } from "../src/turn/cgroup-fs";
import { sampleCgroupMemory } from "../src/turn/cgroup-memory";
import { gcLedger } from "../src/turn/gc-ledger";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { makeHome } from "./helpers/bot-home";
import { runBounded } from "./helpers/bounded-child";
import { runCliCaptured } from "./helpers/cli-captured";
import { ROOMY_STATFS } from "./helpers/disk";
import { OFFLINE_DOCTOR } from "./helpers/doctor-network";
import { isRoot } from "./helpers/privileges";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

describe("qa-ab-cli-ops", () => {
	const OWNER = "100000000000000001";
	const APP = "200000000000000002";

	let tempRoot: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "jabbu-qa-ab-cli-"));
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	function fakeOmp(): string {
		const path = join(tempRoot, "fake-omp");
		writeFileSync(path, "#!/bin/sh\nexit 0\n");
		chmodSync(path, 0o755);
		return path;
	}

	describe("qa-ab CLI·홈·ops 수정", () => {
		test("#3: defaultHomeDir expands ~ and ~/ and refuses a relative JABBU_HOME", () => {
			expect(defaultHomeDir({ JABBU_HOME: "~" })).toBe(homedir());
			expect(defaultHomeDir({ JABBU_HOME: "~/my-jabbu" })).toBe(join(homedir(), "my-jabbu"));
			// "~other" is never expanded to another user's home: it is refused like any relative value.
			expect(() => defaultHomeDir({ JABBU_HOME: "~other/.jabbu" })).toThrow("JABBU_HOME must be absolute");
			expect(() => defaultHomeDir({ JABBU_HOME: "myhome" })).toThrow("JABBU_HOME must be absolute");
		});

		test("#1: init refuses a dangling config.json symlink with exit 2 and leaves no trace", () => {
			const home = join(tempRoot, "home-cfg-link");
			mkdirSync(home, { recursive: true });
			symlinkSync("nowhere", join(home, "config.json"));
			const code = initCommand(["--owner", OWNER, "--app-id", APP, "--omp", fakeOmp()], { JABBU_HOME: home });
			expect(code).toBe(2);
			expect(existsSync(join(home, "secrets"))).toBe(false);
			expect(existsSync(join(home, "workspace"))).toBe(false);
		});

		test("#2: init refuses a symlink JABBU_HOME without changing the target directory's mode", () => {
			const target = join(tempRoot, "real-dir");
			mkdirSync(target, { mode: 0o755 });
			chmodSync(target, 0o755);
			const homeLink = join(tempRoot, "home-link");
			symlinkSync(target, homeLink);
			const code = initCommand(["--owner", OWNER, "--app-id", APP, "--omp", fakeOmp()], { JABBU_HOME: homeLink });
			expect(code).toBe(2);
			expect(statSync(target).mode & 0o777).toBe(0o755);
			expect(existsSync(join(target, "config.json"))).toBe(false);
			expect(existsSync(join(target, "secrets"))).toBe(false);
		});

		test("#19/#20: init refuses dangling --workspace symlinks (pointing to secrets/ or anywhere) with exit 2", () => {
			const home19 = join(tempRoot, "home19");
			const ws19 = join(tempRoot, "ws-to-secrets");
			symlinkSync(join(home19, "secrets"), ws19);
			expect(workspaceOverlapsHome(home19, ws19)).toBe(true);
			expect(
				initCommand(["--owner", OWNER, "--app-id", APP, "--omp", fakeOmp(), "--workspace", ws19], {
					JABBU_HOME: home19,
				}),
			).toBe(2);
			expect(existsSync(home19)).toBe(false);

			const home20 = join(tempRoot, "home20");
			const ws20 = join(tempRoot, "ws-dangling");
			symlinkSync("does-not-exist", ws20);
			expect(
				initCommand(["--owner", OWNER, "--app-id", APP, "--omp", fakeOmp(), "--workspace", ws20], {
					JABBU_HOME: home20,
				}),
			).toBe(2);
			expect(existsSync(home20)).toBe(false);
		});

		test("#4: doctor escapes control characters and OSC sequences from remote ssh/herdr output", async () => {
			const botHome = makeHome("jabbu-qa-ab-doc-");
			try {
				const cfgPath = join(botHome.dir, "config.json");
				const cfg = JSON.parse(await Bun.file(cfgPath).text()) as Record<string, unknown>;
				cfg.herdr = { bin: "/usr/local/bin/herdr" };
				cfg.dispatchHosts = {
					box1: { ssh: "host1" },
					box2: { ssh: "host2" },
				};
				writeFileSync(cfgPath, JSON.stringify(cfg));
				const run: ProcessRunner = async (argv) => {
					if (argv.includes("--version")) {
						return { code: 0, stdout: "herdr 1.0\r\u001b[2Kfake", stderr: "", timedOut: false };
					}
					if (argv.includes("integration")) {
						if (argv.includes("host1")) {
							return { code: 0, stdout: "omp: outdated\u001b]52;c;Yg==\u0007\n", stderr: "", timedOut: false };
						}
						return { code: 1, stdout: "", stderr: "\u001b[2K\rfake line", timedOut: false };
					}
					return { code: 1, stdout: "", stderr: "ssh err\r\u001b]52;c;Yw==\u0007", timedOut: false };
				};
				const lines: string[] = [];
				await doctorCommand(botHome.dir, (line) => lines.push(line), {
					doctor: async () => 0,
					run,
				});
				expect(lines.length).toBeGreaterThan(2);
				for (const line of lines) {
					expect(
						[...line].some((ch) => {
							const code = ch.charCodeAt(0);
							return code < 0x20 || (code >= 0x7f && code <= 0x9f);
						}),
					).toBe(false);
				}
			} finally {
				botHome.remove();
			}
		});

		test("#6: FIFO at apply.lock never blocks gates, acquireApplyLock, releaseApplyLock or RestartLauncher", async () => {
			const home = join(tempRoot, "fifo-home");
			mkdirSync(home, { recursive: true });
			const lockPath = join(home, APPLY_LOCK_FILE);
			expect(Bun.spawnSync(["mkfifo", lockPath]).exitCode).toBe(0);

			const writer = new SweepHeartbeatWriter(home);
			writer.beat(Date.now(), { draining: true });
			writer.stop();
			const gates = collectGates({
				homeDir: home,
				now: Date.now(),
				...gateOptionsFromConfig({
					timezone: "Asia/Seoul",
					offsite: undefined,
					costCap: undefined,
				}),
				statfs: ROOMY_STATFS,
				hostLoad: IDLE_HOST_LOAD,
			});
			const drainGate = gates.find((g) => g.name === "drain_orphaned");
			expect(drainGate).toEqual({ name: "drain_orphaned", state: "closed", detail: "apply_lock=unreadable" });

			const info = { pid: process.pid, stamp: "20261125-000000", startedAt: new Date().toISOString() };
			expect(() => releaseApplyLock(lockPath, info)).toThrow(/not a regular file/);
			await expect(
				acquireApplyLock(
					{ lockPath, lock: { info, held: false }, stamp: info.stamp, limitMs: 1_000 },
					{ now: () => 0, sleep: async () => {}, pid: process.pid, isAlive: () => true, log: () => {} },
				),
			).rejects.toThrow(/not a regular file/);

			const ctrl = new RestartLauncher({
				homeDir: home,
				repoDir: tempRoot,
				pathEnv: "/usr/bin",
				run: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
				isExecutable: () => true,
				isAlive: () => true,
				turnsRunning: () => false,
				now: () => Date.now(),
				log: createLogger({ sink: () => {}, clock: { now: () => Date.now() }, redact }),
			});
			await expect(ctrl.request("discord/dm/1", "1:1", "restart")).rejects.toThrow(/not a regular file/);
		});

		test("#23: readFreeze clips an oversized hand-edited reason to 200 chars", () => {
			const home = join(tempRoot, "freeze-home");
			mkdirSync(home, { recursive: true });
			writeFileSync(
				freezePath(home),
				JSON.stringify({ since: "2026-11-25T00:00:00Z", reason: "가".repeat(5000), by: "hand" }),
			);
			const state = readFreeze(home);
			expect(state).toBeDefined();
			if (state === undefined) return;
			expect(state.reason.length).toBe(200);
			expect(frozenMessage(state)).toContain("가".repeat(200));
			expect(frozenMessage(state).length).toBeLessThan(350);
		});

		test("#3: units render expands ~/ JABBU_HOME instead of resolving it under cwd", () => {
			const out = join(tempRoot, "units-out");
			const code = unitsCommand(["render", "--out", out], { JABBU_HOME: "~/bot-units-test", HOME: homedir() });
			expect(code).toBe(0);
			const service = readFileSync(join(out, "jabbu.service"), "utf8");
			expect(service).toContain(`Environment=JABBU_HOME=${join(homedir(), "bot-units-test")}`);
			expect(service).not.toContain("/~/");
		});
	});
});

describe("qa-ac-cli-ops", () => {
	const isRoot = process.getuid?.() === 0;
	let tempRoot: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "jabbu-qa-ac-cli-"));
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	describe("qa-ac config·cli·ops·prompt 수정", () => {
		test("#1/#27: dispatchHosts는 빈 이름과 프로토타입 키를 거부하고 소비자는 own key만 읽는다", () => {
			const home = makeHome("jabbu-qa-ac-cfg-");
			try {
				const cfgPath = join(home.dir, "config.json");
				const base = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
				for (const badName of ["", "   ", "__proto__", "constructor", "prototype"]) {
					const next = { ...base, dispatchHosts: JSON.parse(`{"${badName}":{"ssh":"box1"}}`) };
					writeFileSync(cfgPath, JSON.stringify(next));
					expect(() => loadConfig(home.dir)).toThrow(/config_invalid/);
				}
				writeFileSync(cfgPath, JSON.stringify(base));
				const opt = herdrOptionsOf(
					{ options: { config: { ...loadConfig(home.dir), dispatchHosts: {} } } } as unknown as Parameters<
						typeof herdrOptionsOf
					>[0],
					{
						taskId: "T-1",
						host: "constructor",
						agent: "t-1",
						runtime: "herdr",
					} as unknown as Parameters<typeof herdrOptionsOf>[1],
				);
				expect(opt.sshTarget).toBeUndefined();
			} finally {
				rmSync(home.dir, { recursive: true, force: true });
			}
		});

		test("taskRuntimeOf: a removed dispatch host is an error, not a local-herdr fallback", () => {
			const row = (host: string | null) =>
				({ taskId: "T-1", host, agent: "t-1", runtime: "herdr" }) as unknown as Parameters<typeof taskRuntimeOf>[1];
			const ctx = (hosts: Record<string, { ssh: string }>) =>
				({ options: { config: { dispatchHosts: hosts } } }) as unknown as Parameters<typeof taskRuntimeOf>[0];
			expect(() => taskRuntimeOf(ctx({}), row("gone-host"))).toThrow("알 수 없는 호스트: gone-host");
			expect(() => taskRuntimeOf(ctx({}), row(null))).not.toThrow();
			expect(() => taskRuntimeOf(ctx({ box1: { ssh: "box1" } }), row("box1"))).not.toThrow();
		});

		test("taskRuntimeOf passes an explicit herdr timeout through to the runner", async () => {
			const timeouts: Array<number | undefined> = [];
			const run = async (_cmd: string[], opts: { timeoutMs?: number }) => {
				timeouts.push(opts.timeoutMs);
				return { code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false };
			};
			const ctx = {
				options: { config: { workspaceDir: "/tmp", dispatchHosts: {} }, hostRun: run },
			} as unknown as Parameters<typeof taskRuntimeOf>[0];
			const row = { taskId: "T-1", host: null, agent: "t-1", runtime: "herdr" } as unknown as Parameters<
				typeof taskRuntimeOf
			>[1];
			await expect(taskRuntimeOf(ctx, row, 20_000).status(row)).resolves.toEqual({ ok: true, status: "gone" });
			expect(timeouts).toEqual([20_000]);
			await taskRuntimeOf(ctx, row).status(row);
			expect(timeouts).toEqual([20_000, WORKER_CALL_TIMEOUT_MS]); // no explicit timeout: the start-path bound, not herdrRun's 120 s default
		});

		test("#2: sessionRetentionDays 정수 옵션에 상한(100_000)을 적용한다", () => {
			const home = makeHome("jabbu-qa-ac-int-");
			try {
				const cfgPath = join(home.dir, "config.json");
				const base = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
				writeFileSync(cfgPath, JSON.stringify({ ...base, sessionRetentionDays: 100_000 }));
				expect(loadConfig(home.dir).sessionRetentionDays).toBe(100_000);
				for (const bad of [1e308, 2 ** 53, 100_001]) {
					writeFileSync(cfgPath, JSON.stringify({ ...base, sessionRetentionDays: bad }));
					expect(() => loadConfig(home.dir)).toThrow(/config_invalid/);
				}
			} finally {
				rmSync(home.dir, { recursive: true, force: true });
			}
		});

		test("#3: jabbuCli가 JABBU_HOME의 ~와 ~/ 접두사를 homedir로 확장한다", () => {
			const tilde = jabbuCli({ JABBU_HOME: "~" });
			const sub = jabbuCli({ JABBU_HOME: "~/my-jabbu" });
			expect(tilde).toContain(`JABBU_HOME=${homedir()} `);
			expect(sub).toContain(`JABBU_HOME=${join(homedir(), "my-jabbu")} `);
		});

		test("#4: TMPDIR이 없어도 checkOmpRuntimeSync가 예외 대신 OmpRuntimeProblem을 돌려준다", () => {
			const exe = join(tempRoot, "fake-omp");
			writeFileSync(exe, "#!/bin/sh\necho 'omp/1.0.0'\n");
			chmodSync(exe, 0o755);
			const prev = process.env.TMPDIR;
			process.env.TMPDIR = join(tempRoot, "missing-tmp-dir");
			try {
				const prob = checkOmpRuntimeSync(exe, {}, 1000);
				expect(prob).toBeDefined();
				expect(prob?.code).toBe("omp_executable_missing");
				expect(prob?.detail).toContain("ENOENT");
			} finally {
				if (prev === undefined) delete process.env.TMPDIR;
				else process.env.TMPDIR = prev;
			}
		});

		test("#5: unfreeze는 알 수 없는 옵션과 위치 인자를 exit 2로 거부하고 동결을 유지한다", async () => {
			const home = makeHome("jabbu-qa-ac-unfreeze-");
			try {
				writeFreeze(home.dir, { by: "cli", now: Date.now(), reason: "test" });
				const r1 = await runCliCaptured(["unfreeze", "--dry-run"], { JABBU_HOME: home.dir });
				expect(r1.code).toBe(2);
				expect(existsSync(freezePath(home.dir))).toBe(true);

				const r2 = await runCliCaptured(["unfreeze", "extra"], { JABBU_HOME: home.dir });
				expect(r2.code).toBe(2);
				expect(existsSync(freezePath(home.dir))).toBe(true);

				const r3 = await runCliCaptured(["unfreeze"], { JABBU_HOME: home.dir });
				expect(r3.code).toBe(0);
				expect(existsSync(freezePath(home.dir))).toBe(false);
			} finally {
				rmSync(home.dir, { recursive: true, force: true });
			}
		});

		test("#6: restore가 대상 DB 옆 핫 -journal 파일을 pre-restore로 함께 옮긴다", async () => {
			const home = makeHome("jabbu-qa-ac-restore-");
			try {
				const dbPath = join(home.dir, "jabbu.db");
				const backupPath = join(home.dir, "backup.db");
				const live = openBotStore(dbPath, { now: () => 1_000 }, "Asia/Seoul");
				live.ensureOrigin("A-BACKUP", join(home.dir, "sessions", "A", "e1"));
				live.close();

				const bDb = new Database(dbPath, { strict: true });
				bDb.run("PRAGMA journal_mode = DELETE");
				bDb.close();
				copyFileSync(dbPath, backupPath);

				// Create a genuine hot rollback journal on target by capturing mid-transaction db + -journal.
				const staging = join(tempRoot, "staging.db");
				copyFileSync(backupPath, staging);
				const txDb = new Database(staging, { strict: true });
				txDb.run("PRAGMA journal_mode = DELETE");
				txDb.run("PRAGMA cache_size = 1");
				txDb.run("BEGIN IMMEDIATE");
				txDb.run("UPDATE origins SET origin_key = 'B-UNCOMMITTED' WHERE origin_key = 'A-BACKUP'");
				copyFileSync(staging, dbPath);
				copyFileSync(`${staging}-journal`, `${dbPath}-journal`);
				txDb.run("ROLLBACK");
				txDb.close();

				const result = await runRestore({
					homeDir: home.dir,
					source: backupPath,
					yes: true,
					probeDaemon: async () => {
						throw new Error("no daemon");
					},
				});
				expect(result.applied).toBe(true);
				expect(existsSync(`${dbPath}-journal`)).toBe(false);
				expect(existsSync(join(result.plan.preRestoreDir, "jabbu.db-journal"))).toBe(true);

				const reopened = new Database(dbPath, { readonly: true, strict: true });
				const row = reopened.query("SELECT origin_key FROM origins WHERE origin_key = 'A-BACKUP'").get();
				reopened.close();
				expect(row).not.toBeNull();
			} finally {
				rmSync(home.dir, { recursive: true, force: true });
			}
		});

		test("r27 F1: gcLedger on a ledger never migrated (inbound without thread_ref, approvals present) does not throw", () => {
			const NOW = 200 * 24 * 60 * 60 * 1000;
			const OLD = 1000;
			const db = new Database(":memory:", { strict: true });
			try {
				// A pre-`thread_ref` backup shape: `Store.migrate()` never ran, so `inbound` has no `thread_ref`
				// column even though the `approvals` table exists.
				db.run(
					"CREATE TABLE inbound (inbound_id INTEGER PRIMARY KEY AUTOINCREMENT, platform_message_id TEXT, origin_key TEXT NOT NULL, epoch INTEGER NOT NULL, text_ref TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL)",
				);
				db.run(
					"CREATE TABLE origins (origin_key TEXT PRIMARY KEY, epoch INTEGER NOT NULL, session_dir TEXT NOT NULL, updated_at INTEGER NOT NULL)",
				);
				db.run(
					"CREATE TABLE approvals (approval_id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT NOT NULL, origin_thread_ref TEXT)",
				);
				db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES ('o1', 1, '/s/o1', 1)");
				db.query(
					"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at) VALUES ('m-old', 'o1', 1, 'hi', 'answered', ?)",
				).run(OLD);
				db.run("INSERT INTO approvals (status, origin_thread_ref) VALUES ('pending', 'unrelated-thread')");
				const dry = gcLedger(db, { now: NOW, dryRun: true });
				expect(dry.inbound).toBe(1);
				const removed = gcLedger(db, { now: NOW });
				expect(removed.inbound).toBe(1);
				expect(db.query("SELECT COUNT(*) AS n FROM inbound").get()).toEqual({ n: 0 });
			} finally {
				db.close();
			}
		});

		test("r45 F5: gcLedger prunes resolved incident rows past retention and keeps alerted ones suppressing", () => {
			const NOW = 200 * 24 * 60 * 60 * 1000;
			const OLD = 1000;
			const RECENT = NOW - 60 * 60 * 1000;
			const REPEAT_MS = 24 * 60 * 60 * 1000;
			const db = new Database(":memory:", { strict: true });
			try {
				// gcLedger counts `inbound` unconditionally (a core table); the other tables are hasTable-guarded.
				db.run(
					"CREATE TABLE inbound (inbound_id INTEGER PRIMARY KEY AUTOINCREMENT, platform_message_id TEXT, origin_key TEXT NOT NULL, epoch INTEGER NOT NULL, text_ref TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL)",
				);
				db.run(
					"CREATE TABLE origins (origin_key TEXT PRIMARY KEY, epoch INTEGER NOT NULL, session_dir TEXT NOT NULL, updated_at INTEGER NOT NULL)",
				);
				db.run(
					"CREATE TABLE alert_incidents (incident_id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, signature TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'alerted' CHECK (status IN ('alerted','resolved')), count INTEGER NOT NULL DEFAULT 1, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, alerted_at INTEGER NOT NULL, UNIQUE (scope, signature))",
				);
				db.run(
					"CREATE TABLE monitor_incidents (incident_id INTEGER PRIMARY KEY AUTOINCREMENT, monitor_id TEXT NOT NULL, signature TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'alerted' CHECK (status IN ('alerted','resolved')), count INTEGER NOT NULL DEFAULT 1, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, alerted_at INTEGER NOT NULL, UNIQUE (monitor_id, signature))",
				);
				const seedAlert = (scope: string, sign: string, status: string, at: number) =>
					db
						.query(
							"INSERT INTO alert_incidents (scope, signature, status, count, first_at, last_at, alerted_at) VALUES (?, ?, ?, 1, ?, ?, ?)",
						)
						.run(scope, incidentSignature(scope, sign), status, at, at, at);
				const seedMonitor = (id: string, sign: string, status: string, at: number) =>
					db
						.query(
							"INSERT INTO monitor_incidents (monitor_id, signature, status, count, first_at, last_at, alerted_at) VALUES (?, ?, ?, 1, ?, ?, ?)",
						)
						.run(id, incidentSignature(id, sign), status, at, at, at);
				seedAlert("gate:cost_cap", "open", "resolved", OLD); // pruned: resolved long ago
				seedAlert("gate:backup_age", "open", "alerted", RECENT); // kept: standing, re-alerted recently
				seedAlert("gate:frozen", "stuck", "resolved", RECENT); // kept: resolved too recently
				seedMonitor("m1", "boom", "resolved", OLD); // pruned
				seedMonitor("m2", "boom", "alerted", RECENT); // kept
				const dry = gcLedger(db, { now: NOW, dryRun: true });
				expect(dry.alertIncidents).toBe(1);
				expect(dry.monitorIncidents).toBe(1);
				const removed = gcLedger(db, { now: NOW });
				expect(removed.alertIncidents).toBe(1);
				expect(removed.monitorIncidents).toBe(1);
				expect(db.query("SELECT COUNT(*) AS n FROM alert_incidents").get()).toEqual({ n: 2 });
				expect(db.query("SELECT COUNT(*) AS n FROM monitor_incidents").get()).toEqual({ n: 1 });
				// The standing row still suppresses a repeat within 24h; the pruned one alerts fresh again.
				expect(countIncident(db, "alert_incidents", "gate:backup_age", "open", NOW, REPEAT_MS)).toMatchObject({
					notify: false,
					count: 2,
				});
				expect(countIncident(db, "alert_incidents", "gate:cost_cap", "open", NOW, REPEAT_MS)).toMatchObject({
					notify: true,
					count: 1,
				});
				expect(countIncident(db, "monitor_incidents", "m2", "boom", NOW, REPEAT_MS)).toMatchObject({ notify: false });
			} finally {
				db.close();
			}
		});

		test.skipIf(isRoot)(
			"#8: gc에서 세션 디렉터리 삭제가 EACCES로 실패하면 origins 행을 롤백하고 gcLedger는 계속 돈다",
			() => {
				const home = makeHome("jabbu-qa-ac-gc-eacces-");
				const NOW = 200 * 24 * 60 * 60 * 1000;
				const OLD = 1000;
				const oldDate = new Date(OLD);
				const originKey = "discord/ch/100000000000000001/t/200000000000000002";
				const sessionsDir = join(home.dir, "sessions");
				const epochDir = sessionDirFor(sessionsDir, originKey, 1);
				const originDir = dirname(epochDir);
				try {
					mkdirSync(epochDir, { recursive: true });
					const sessFile = join(epochDir, "s.jsonl");
					writeFileSync(sessFile, "{}\n");
					utimesSync(sessFile, oldDate, oldDate);
					utimesSync(epochDir, oldDate, oldDate);
					utimesSync(originDir, oldDate, oldDate);

					const dbPath = join(home.dir, "jabbu.db");
					const store = openBotStore(dbPath, { now: () => OLD }, "Asia/Seoul");
					store.ensureOrigin(originKey, epochDir);
					store.close();

					const dbSeed = new Database(dbPath, { strict: true });
					dbSeed
						.query(
							"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at) VALUES ('m-old', ?, 1, 'hi', 'answered', ?)",
						)
						.run(originKey, OLD);
					dbSeed.close();

					chmodSync(originDir, 0o500);
					chmodSync(sessionsDir, 0o500);
					const result = gcSessions({ homeDir: home.dir, retentionDays: 30, now: NOW });
					chmodSync(sessionsDir, 0o700);
					chmodSync(originDir, 0o700);

					expect(result.threadOriginsRemoved).toEqual([]);
					expect(result.retained).toContain(originDir);
					expect(result.ledgerRemoved.inbound).toBe(1);

					const dbCheck = new Database(dbPath, { readonly: true, strict: true });
					const row = dbCheck.query("SELECT origin_key FROM origins WHERE origin_key = ?").get(originKey);
					dbCheck.close();
					expect(row).not.toBeNull();
				} finally {
					chmodSync(sessionsDir, 0o700);
					if (existsSync(originDir)) chmodSync(originDir, 0o700);
					rmSync(home.dir, { recursive: true, force: true });
				}
			},
		);

		test("#18: 다른 세션 디렉터리로 복사한 pinned sidecar는 MAC 검증에서 거부된다", () => {
			const dirA = join(tempRoot, "sess-a");
			const dirB = join(tempRoot, "sess-b");
			mkdirSync(dirA, { recursive: true });
			mkdirSync(dirB, { recursive: true });
			const key = Buffer.alloc(32, 11);
			const freshA = { floors: "FLOORS-A\n", owner: "OWNER-A\n" };
			const freshB = { floors: "FLOORS-B\n", owner: "OWNER-B\n" };
			const reports: unknown[] = [];

			expect(pinPrefix(dirA, freshA, true, (e) => reports.push(e), key).pin).toBe("none");
			copyFileSync(join(dirA, PINNED_OWNER_DOCS_FILE), join(dirB, PINNED_OWNER_DOCS_FILE));
			const res = pinPrefix(dirB, freshB, true, (e) => reports.push(e), key);
			expect(res).toEqual({ ...freshB, pin: "none" });
			expect(reports.length).toBe(1);
		});

		test("gcLedger prunes old board_posts, clamps surviving board_reads, and keeps open/recent reads", () => {
			const NOW = 200 * 24 * 60 * 60 * 1000;
			const OLD = NOW - 91 * 24 * 60 * 60 * 1000;
			const RECENT = NOW - 89 * 24 * 60 * 60 * 1000;
			const home = makeHome("jabbu-qa-ac-board-gc-");
			try {
				const dbPath = join(home.dir, "jabbu.db");
				const store = openBotStore(dbPath, { now: () => OLD }, "Asia/Seoul");
				store.ensureOrigin("discord/dm/alive", join(home.dir, "s-alive"));
				store.ensureOrigin("jabbu/work/open-lane", join(home.dir, "s-open"));
				store.insertLane({
					name: "open-lane",
					title: "open",
					threadRef: "1:open",
					originKey: "jabbu/work/open-lane",
					cwd: "/tmp/repo",
					sessionDir: join(home.dir, "s-open"),
					meta: { startedAt: OLD, lastProgressAt: OLD, steerSeq: 0 },
				});
				store.insertLane({
					name: "old-closed",
					title: "old",
					threadRef: "1:old",
					originKey: "jabbu/work/old-closed",
					cwd: "/tmp/repo",
					sessionDir: join(home.dir, "s-old"),
					meta: { startedAt: OLD, lastProgressAt: OLD, steerSeq: 0 },
				});
				store.transitionLane("old-closed", "done-claimed", { event: "claim" });
				store.transitionLane("old-closed", "closed", { event: "closed" });
				store.insertLane({
					name: "recent-closed",
					title: "recent",
					threadRef: "1:recent",
					originKey: "jabbu/work/recent-closed",
					cwd: "/tmp/repo",
					sessionDir: join(home.dir, "s-recent"),
					meta: { startedAt: OLD, lastProgressAt: OLD, steerSeq: 0 },
				});
				store.transitionLane("recent-closed", "done-claimed", { event: "claim" });
				store.transitionLane("recent-closed", "closed", { event: "closed" });
				store.close();

				const db = new Database(dbPath, { strict: true });
				try {
					db.query("UPDATE lanes SET updated_at = ? WHERE name = 'old-closed'").run(OLD);
					db.query("UPDATE lanes SET updated_at = ? WHERE name = 'recent-closed'").run(RECENT);
					db.query(
						"INSERT INTO board_posts (id, channel, author_origin, author_label, text, created_at) VALUES (1, 'general', 'a', 'a', 'p1', ?), (2, 'general', 'a', 'a', 'p2', ?)",
					).run(OLD, RECENT);
					db.query(
						"INSERT INTO board_reads (origin_key, channel, last_read, last_noticed) VALUES ('discord/dm/alive', 'general', 2, 2), ('discord/ch/1/t/orphan', 'general', 2, 2), ('jabbu/work/open-lane', 'general', 2, 0), ('jabbu/work/old-closed', 'general', 2, 0), ('jabbu/work/recent-closed', 'general', 2, 0)",
					).run();
					expect(gcLedger(db, { now: NOW, dryRun: true })).toMatchObject({ boardPosts: 1, boardReads: 2 });
					expect(gcLedger(db, { now: NOW })).toMatchObject({ boardPosts: 1, boardReads: 2 });
					expect(db.query("SELECT id FROM board_posts").all()).toEqual([{ id: 2 }]);
					expect(
						db.query("SELECT origin_key, last_read, last_noticed FROM board_reads ORDER BY origin_key").all() as Array<{
							origin_key: string;
							last_read: number;
							last_noticed: number;
						}>,
					).toEqual([
						{ origin_key: "discord/dm/alive", last_read: 2, last_noticed: 2 },
						{ origin_key: "jabbu/work/open-lane", last_read: 2, last_noticed: 0 },
						{ origin_key: "jabbu/work/recent-closed", last_read: 2, last_noticed: 0 },
					]);
					// When all posts age out, cursors clamp to 0 so a reused id=1 stays unread.
					expect(gcLedger(db, { now: RECENT + 91 * 24 * 60 * 60 * 1000 })).toMatchObject({ boardPosts: 1 });
					expect(db.query("SELECT COUNT(*) AS n FROM board_posts").get()).toEqual({ n: 0 });
					expect(
						db.query("SELECT last_read, last_noticed FROM board_reads WHERE origin_key = 'discord/dm/alive'").get(),
					).toEqual({
						last_read: 0,
						last_noticed: 0,
					});
					db.query(
						"INSERT INTO board_posts (id, channel, author_origin, author_label, text, created_at) VALUES (1, 'general', 'a', 'a', 'reused', ?)",
					).run(NOW);
					expect(
						db
							.query(
								"SELECT id FROM board_posts WHERE channel = 'general' AND id > (SELECT last_read FROM board_reads WHERE origin_key = 'discord/dm/alive' AND channel = 'general')",
							)
							.all(),
					).toEqual([{ id: 1 }]);
				} finally {
					db.close();
				}

				// Old post deletion keeps newer posts & preserves cursor up to surviving MAX(id), and missing tables return 0.
				const legacy = new Database(":memory:", { strict: true });
				legacy.run(
					"CREATE TABLE inbound (inbound_id INTEGER PRIMARY KEY AUTOINCREMENT, platform_message_id TEXT, origin_key TEXT NOT NULL, epoch INTEGER NOT NULL, text_ref TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL)",
				);
				legacy.run(
					"CREATE TABLE origins (origin_key TEXT PRIMARY KEY, epoch INTEGER NOT NULL, session_dir TEXT NOT NULL, updated_at INTEGER NOT NULL)",
				);
				expect(gcLedger(legacy, { now: NOW })).toMatchObject({ boardPosts: 0, boardReads: 0 });
				legacy.close();
			} finally {
				rmSync(home.dir, { recursive: true, force: true });
			}
		});

		test("gcSessions dry-run and run match on expiring thread origins with board_reads", () => {
			const NOW = 200 * 24 * 60 * 60 * 1000;
			const OLD = 1000;
			const home = makeHome("jabbu-qa-ac-board-sessions-");
			const originKey = "discord/ch/100000000000000001/t/200000000000000009";
			try {
				const dbPath = join(home.dir, "jabbu.db");
				const store = openBotStore(dbPath, { now: () => OLD }, "Asia/Seoul");
				store.ensureOrigin(originKey, sessionDirFor(join(home.dir, "sessions"), originKey, 1));
				store.laneBoard.markRead(originKey, "general", 5);
				store.close();

				const dry = gcSessions({ homeDir: home.dir, retentionDays: 30, now: NOW, dryRun: true });
				expect(dry.threadOriginsRemoved).toEqual([originKey]);
				expect(dry.ledgerRemoved.boardReads).toBe(1);

				const real = gcSessions({ homeDir: home.dir, retentionDays: 30, now: NOW });
				expect(real.threadOriginsRemoved).toEqual([originKey]);
				expect(real.ledgerRemoved.boardReads).toBe(1);
			} finally {
				rmSync(home.dir, { recursive: true, force: true });
			}
		});
	});
});

describe("qa-ad-cli-ops", () => {
	const DAY_MS = 24 * 60 * 60 * 1000;
	const OWNER = "100000000000000001";
	const APP = "600000000000000000";

	let tempRoot: string;
	const cleanups: Array<() => void> = [];

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "jabbu-qa-ad-cli-"));
	});

	afterEach(() => {
		for (const fn of cleanups.splice(0).reverse()) fn();
		rmSync(tempRoot, { recursive: true, force: true });
	});

	function fakeOmpExecutable(dir: string, body: string): string {
		const path = join(dir, "fake-omp");
		writeFileSync(path, `#!/bin/sh\n${body}\n`);
		chmodSync(path, 0o755);
		return path;
	}

	describe("qa-ad CLI & ops fixes", () => {
		test("#2: clearFreeze refuses symlinks (including dangling) at unfrozen-at without touching target or lifting FROZEN", () => {
			const homeA = join(tempRoot, "home-target");
			mkdirSync(homeA, { recursive: true });
			const outside = join(tempRoot, "outside.txt");
			writeFileSync(outside, "ORIGINAL-OUTSIDE-CONTENT\n");
			writeFreeze(homeA, { by: "cli", now: 1_000, reason: "test" });
			symlinkSync(outside, unfrozenAtPath(homeA));

			expect(() => clearFreeze(homeA, 2_000)).toThrow(/not a regular file/);
			expect(readFileSync(outside, "utf8")).toBe("ORIGINAL-OUTSIDE-CONTENT\n");
			expect(lstatSync(unfrozenAtPath(homeA)).isSymbolicLink()).toBe(true);
			expect(existsSync(freezePath(homeA))).toBe(true);

			const homeB = join(tempRoot, "home-dangling");
			mkdirSync(homeB, { recursive: true });
			const absent = join(tempRoot, "never-created.txt");
			writeFreeze(homeB, { by: "cli", now: 1_000, reason: "test" });
			symlinkSync(absent, unfrozenAtPath(homeB));

			expect(() => clearFreeze(homeB, 2_000)).toThrow(/not a regular file/);
			expect(existsSync(absent)).toBe(false);
			expect(existsSync(freezePath(homeB))).toBe(true);
		});

		test("#3: checkOmpVersion replaces symlinks, dangling symlinks and FIFOs atomically and tolerates directories", async () => {
			const home = makeHome("jabbu-qa-ad-ompver-");
			cleanups.push(home.remove);
			const events: string[] = [];
			const log = createLogger({ clock: { now: () => 1_000 }, redact, sink: (line) => void events.push(line) });
			const recorded = join(home.dir, "omp-version");

			// Existing target symlink: outside content stays intact and recorded becomes a 0600 regular file.
			const outside = join(tempRoot, "outside-secret.txt");
			writeFileSync(outside, "OUTSIDE-SECRET-CONTENT\n");
			symlinkSync(outside, recorded);
			const v1 = await checkOmpVersion(home.config, log);
			expect(v1).toBe("omp/0.0.0-stub");
			expect(readFileSync(outside, "utf8")).toBe("OUTSIDE-SECRET-CONTENT\n");
			expect(lstatSync(recorded).isSymbolicLink()).toBe(false);
			expect(lstatSync(recorded).isFile()).toBe(true);
			expect(statSync(recorded).mode & 0o777).toBe(0o600);
			expect(events.some((e) => e.includes("omp_version_changed"))).toBe(false);

			// Dangling symlink: outside target is never created.
			rmSync(recorded);
			const missingTarget = join(tempRoot, "missing-outside.txt");
			symlinkSync(missingTarget, recorded);
			await checkOmpVersion(home.config, log);
			expect(existsSync(missingTarget)).toBe(false);
			expect(lstatSync(recorded).isFile()).toBe(true);

			// Directory at omp-version: warns instead of throwing.
			rmSync(recorded);
			mkdirSync(recorded);
			expect(await checkOmpVersion(home.config, log)).toBe("omp/0.0.0-stub");
			expect(events.some((e) => e.includes("omp_version_write_failed"))).toBe(true);
			rmSync(recorded, { recursive: true });

			// FIFO at omp-version: never hangs (bounded child test).
			expect(Bun.spawnSync(["mkfifo", recorded]).exitCode).toBe(0);
			const runMod = JSON.stringify(join(import.meta.dir, "..", "src", "daemon", "omp-boot.ts"));
			const logMod = JSON.stringify(join(import.meta.dir, "..", "src", "log.ts"));
			const redactMod = JSON.stringify(join(import.meta.dir, "..", "src", "redact.ts"));
			const bounded = await runBounded(
				`const { checkOmpVersion } = await import(${runMod});
			 const { createLogger } = await import(${logMod});
			 const { redact } = await import(${redactMod});
			 const log = createLogger({ clock: { now: () => 0 }, redact, sink: () => {} });
			 console.log(await checkOmpVersion(${JSON.stringify(home.config)}, log));`,
				15_000,
			);
			expect(bounded.timedOut).toBe(false);
			expect(bounded.stdout.trim()).toBe("omp/0.0.0-stub");
			expect(lstatSync(recorded).isFile()).toBe(true);
		}, 30_000);

		test("#4: empty or multiline Discord token file still runs omp and discord checks in runDoctor", async () => {
			const home = makeHome("jabbu-qa-ad-doc-empty-");
			cleanups.push(home.remove);
			const tokenFile = home.config.channels.discord?.botTokenFile ?? "";
			for (const content of ["", "abc\ndef\n"]) {
				writeFileSync(tokenFile, content, { mode: 0o600 });
				const out: string[] = [];
				const code = await runDoctor(home.dir, (line) => void out.push(line), undefined, OFFLINE_DOCTOR);
				expect(code).toBe(1);
				expect(out.some((l) => l.startsWith("ok config: "))).toBe(true);
				expect(out.some((l) => l.startsWith("ok omp: "))).toBe(true);
				expect(out.some((l) => l === "ok discord token: mode=0600 expected=0600")).toBe(true);
				expect(out.some((l) => l === "fail discord token: config_invalid")).toBe(true);
			}
		});

		test("#36: checkDiscord and runDoctor escape control characters in omp judge and Discord outputs", async () => {
			const home = makeHome("jabbu-qa-ad-doc-esc-");
			cleanups.push(home.remove);
			const lines: string[] = [];
			const forgedFetch = Object.assign(
				async (input: string | URL | Request): Promise<Response> => {
					const url = String(input instanceof Request ? input.url : input);
					if (url.endsWith("/users/@me")) {
						return Response.json({ id: "500", username: "bot\nok omp: fake\u001b[2J" });
					}
					return Response.json({ url: "wss://gw\nfail forged: 1" });
				},
				{ preconnect: fetch.preconnect },
			) as typeof fetch;

			await checkDiscord(
				home.config,
				(ok, name, detail) => lines.push(`${ok ? "ok" : "fail"} ${name}: ${detail}`),
				forgedFetch,
			);
			expect(lines).toEqual([
				"ok discord token: mode=0600 expected=0600",
				"ok discord users/@me: bot_user_id=500 username=bot\\u000aok omp: fake\\u001b[2J",
				"ok discord gateway/bot: url=wss://gw\\u000afail forged: 1",
			]);

			const errLines: string[] = [];
			const failingFetch = Object.assign(
				async (): Promise<Response> => {
					throw new Error("boom\nok forged: yes\u001b");
				},
				{ preconnect: fetch.preconnect },
			) as typeof fetch;
			await checkDiscord(
				home.config,
				(ok, name, detail) => errLines.push(`${ok ? "ok" : "fail"} ${name}: ${detail}`),
				failingFetch,
			);
			for (const l of errLines) {
				expect(l).not.toContain("\n");
				expect(l).not.toContain("\u001b");
			}
			expect(errLines[1]).toContain("\\u000aok forged: yes\\u001b");

			// runDoctor escapes omp judge model values and overlay/unreadable details
			const overlayPath = join(home.dir, "overlay.yml");
			writeFileSync(overlayPath, "memory:\n  backend: off\n");
			const cfgPath = join(home.dir, "config.json");
			const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
			writeFileSync(cfgPath, JSON.stringify({ ...cfg, ompConfigOverlay: overlayPath }), { mode: 0o600 });
			writeFileSync(
				home.config.ompExecutable,
				`#!/bin/sh
case "$1" in
--version) echo 'omp/1.0.0' ;;
models) echo '{"models":[{"id":"a"}]}' ;;
*) printf '{"modelRoles":{"value":{"judge":"bad\\\\nok discord: forged"}}}\\n' ;;
esac
`,
			);
			chmodSync(home.config.ompExecutable, 0o755);
			const docOut: string[] = [];
			await runDoctor(home.dir, (line) => void docOut.push(line), undefined, OFFLINE_DOCTOR);
			const judgeLine = docOut.find((l) => l.includes("omp judge:"));
			expect(judgeLine).toBe("ok omp judge: bad\\u000aok discord: forged");
			for (const line of docOut) {
				expect(line).not.toContain("\n");
				expect(line).not.toContain("\u001b");
			}
		});

		test("#11: gc --dry-run counts inbound_orphans matching real gc, including >500 chunked origins", async () => {
			const home = makeHome("jabbu-qa-ad-gc-orphans-");
			cleanups.push(home.remove);
			const NOW = Date.now();
			const OLD = NOW - 45 * DAY_MS;
			const YOUNG = NOW - 5 * DAY_MS;
			const dbPath = join(home.dir, "jabbu.db");
			const store = openBotStore(dbPath, { now: () => OLD }, "Asia/Seoul");
			store.close();

			const totalExpired = 550;
			const expiredOrigins: string[] = [];
			const keptOrigin = "discord/ch/300000000000000001/t/9999";
			const sessionsRoot = join(home.dir, "sessions");
			const db = new Database(dbPath, { strict: true });
			const insOrigin = db.query(
				"INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)",
			);
			const ins = db.query(
				"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, thread_ref, state, created_at) VALUES (?, ?, 1, 'hi', ?, 'answered', ?)",
			);
			db.run("BEGIN");
			try {
				for (let i = 0; i < totalExpired; i++) {
					const key = `discord/ch/300000000000000001/t/${1000 + i}`;
					expiredOrigins.push(key);
					insOrigin.run(key, sessionDirFor(sessionsRoot, key, 1), OLD);
					ins.run(`m-${i}`, key, `300000000000000001:${1000 + i}`, YOUNG);
				}
				insOrigin.run(keptOrigin, sessionDirFor(sessionsRoot, keptOrigin, 1), YOUNG);
				// One young inbound row on an expired origin whose thread has a pending approval card must NOT be counted/deleted.
				ins.run("m-approval", expiredOrigins[0] ?? "", "300000000000000001:pending-card", YOUNG);
				db.query(
					"INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at, origin_thread_ref) VALUES ('a1', '300000000000000001', '1', 's', 'pending', ?, ?, '300000000000000001:pending-card')",
				).run(YOUNG, NOW + DAY_MS);
				// Young finished inbound on keptOrigin must NOT be counted.
				ins.run("m-kept", keptOrigin, "300000000000000001:9999", YOUNG);
				db.run("COMMIT");
			} catch (error) {
				db.run("ROLLBACK");
				throw error;
			} finally {
				db.close();
			}

			const dry = gcSessions({ homeDir: home.dir, retentionDays: 30, now: NOW, dryRun: true });
			expect(dry.threadOriginsRemoved).toHaveLength(totalExpired);
			expect(dry.ledgerRemoved.inboundOrphans).toBe(totalExpired);

			const cliDry = await runCliCaptured(["gc", "--dry-run"], { JABBU_HOME: home.dir });
			expect(cliDry.code, cliDry.stderr).toBe(0);
			expect(cliDry.stdout).toContain(`inbound_orphans=${totalExpired}`);

			const real = gcSessions({ homeDir: home.dir, retentionDays: 30, now: NOW });
			expect(real.threadOriginsRemoved).toHaveLength(totalExpired);
			expect(real.ledgerRemoved.inboundOrphans).toBe(totalExpired);
			// WSL2 in CI took 15.4 s here (>500 chunked origins, real gc twice); locally the same test finishes in ~2 s.
		}, 60_000);

		test.skipIf(isRoot /* root ignores permission bits, so the 0o000 dir gives no EACCES (qa-ad #12) */)(
			"#12: 0o000 EACCES session directories are skipped (never deleted in pass 2) while the rest of gc succeeds",
			async () => {
				const home = makeHome("jabbu-qa-ad-gc-skip-");
				cleanups.push(home.remove);
				const NOW = 200 * DAY_MS;
				const OLD = 1_000;
				const oldDate = new Date(OLD);
				const sessionsRoot = join(home.dir, "sessions");

				const badThread = "discord/ch/100000000000000001/t/200000000000000001";
				const goodThread = "discord/ch/100000000000000001/t/200000000000000002";
				const dmOrigin = "discord/dm/100000000000000001";

				const badEpoch = sessionDirFor(sessionsRoot, badThread, 1);
				const badDir = dirname(badEpoch);
				const goodEpoch = sessionDirFor(sessionsRoot, goodThread, 1);
				const goodDir = dirname(goodEpoch);
				const dmEpoch1 = sessionDirFor(sessionsRoot, dmOrigin, 1);
				const dmEpoch2 = sessionDirFor(sessionsRoot, dmOrigin, 2);

				for (const dir of [badEpoch, goodEpoch, dmEpoch1, dmEpoch2]) {
					mkdirSync(dir, { recursive: true });
					const f = join(dir, "s.jsonl");
					writeFileSync(f, "{}\n");
					utimesSync(f, oldDate, oldDate);
					utimesSync(dir, oldDate, oldDate);
					utimesSync(dirname(dir), oldDate, oldDate);
				}

				const dbPath = join(home.dir, "jabbu.db");
				const store = openBotStore(dbPath, { now: () => OLD }, "Asia/Seoul");
				store.ensureOrigin(badThread, badEpoch);
				store.ensureOrigin(goodThread, goodEpoch);
				store.ensureOrigin(dmOrigin, dmEpoch1);
				store.newEpoch(dmOrigin, dmEpoch2);
				store.close();

				chmodSync(badDir, 0o000);
				cleanups.push(() => {
					if (existsSync(badDir)) chmodSync(badDir, 0o700);
				});

				const dry = gcSessions({ homeDir: home.dir, retentionDays: 30, now: NOW, dryRun: true });
				expect(dry.sessionsSkipped).toEqual([badDir]);
				expect(dry.threadOriginsRemoved).toEqual([goodThread]);
				expect(dry.removed).toEqual([dmEpoch1]);

				const cli = await runCliCaptured(["gc"], { JABBU_HOME: home.dir });
				expect(cli.code, cli.stderr).toBe(0);
				expect(cli.stdout).toContain("sessions_skipped=1");
				expect(existsSync(badDir)).toBe(true);
				expect(existsSync(goodDir)).toBe(false);
				expect(existsSync(dmEpoch1)).toBe(false);
				expect(existsSync(dmEpoch2)).toBe(true);

				const db = new Database(dbPath, { readonly: true, strict: true });
				expect(db.query("SELECT origin_key FROM origins WHERE origin_key = ?").get(badThread)).not.toBeNull();
				expect(db.query("SELECT origin_key FROM origins WHERE origin_key = ?").get(goodThread)).toBeNull();
				db.close();
			},
		);

		test("#14: 24h media pruning removes expired files and symlinks (never followed) under the whole media root", () => {
			const mediaRoot = join(tempRoot, "media");
			const inboundDir = join(mediaRoot, "inbound");
			mkdirSync(inboundDir, { recursive: true });
			const oldFile = join(inboundDir, "old.jpg");
			const oldLink = join(inboundDir, "old-link");
			writeFileSync(oldFile, "old");
			symlinkSync(join(tempRoot, "absent"), oldLink);

			const now = 10 * DAY_MS;
			const oldDate = new Date(now - 3 * DAY_MS);
			utimesSync(oldFile, oldDate, oldDate);
			lutimesSync(oldLink, oldDate, oldDate);

			expect(sweepMedia(mediaRoot, now)).toBe(2);
			expect(existsSync(oldFile)).toBe(false);
			expect(lstatSync(oldLink, { throwIfNoEntry: false })).toBeUndefined();
			expect(pruneTree(mediaRoot, now - MEDIA_MAX_AGE_MS)).toBe(0);
		});

		test("#33: gc and backup succeed immediately after init without a Discord token file", async () => {
			const home = join(tempRoot, "fresh-home");
			const omp = fakeOmpExecutable(tempRoot, 'echo "omp/1.0.0"');
			const rcInit = initCommand(["--owner", OWNER, "--app-id", APP, "--omp", omp], { JABBU_HOME: home });
			expect(rcInit).toBe(0);

			const store = openBotStore(join(home, "jabbu.db"), { now: () => 1_000 }, "Asia/Seoul");
			store.close();

			const gcRes = await runCliCaptured(["gc", "--dry-run"], { JABBU_HOME: home });
			expect(gcRes.code, gcRes.stderr).toBe(0);
			expect(gcRes.stdout).toContain("gc_done");

			const backupRes = await runCliCaptured(["backup"], { JABBU_HOME: home });
			expect(backupRes.code, backupRes.stderr).toBe(0);
			expect(backupRes.stdout).toContain("backup_done");

			// Invalid config still fails gc instead of being silently ignored.
			const cfgPath = join(home, "config.json");
			const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
			writeFileSync(cfgPath, JSON.stringify({ ...cfg, sessionRetentionDays: "bad" }), { mode: 0o600 });
			const badRes = await runCliCaptured(["gc", "--dry-run"], { JABBU_HOME: home });
			expect(badRes.code).toBe(1);
			expect(badRes.stderr).toContain("config_invalid");
		});

		test("#34: gc exits 1 when home directory is missing, not a directory, or lacks jabbu.db", async () => {
			const absentHome = join(tempRoot, "no-such-home");
			const r1 = await runCliCaptured(["gc"], { JABBU_HOME: absentHome });
			expect(r1.code).toBe(1);
			expect(r1.stderr).toBe(`gc: no database at ${join(absentHome, "jabbu.db")}\n`);

			const fileHome = join(tempRoot, "file-home");
			writeFileSync(fileHome, "not-a-dir");
			const r2 = await runCliCaptured(["gc"], { JABBU_HOME: fileHome });
			expect(r2.code).toBe(1);
			expect(r2.stderr).toBe(`gc: no database at ${join(fileHome, "jabbu.db")}\n`);

			const emptyDirHome = join(tempRoot, "empty-dir-home");
			mkdirSync(emptyDirHome, { mode: 0o700 });
			const r3 = await runCliCaptured(["gc"], { JABBU_HOME: emptyDirHome });
			expect(r3.code).toBe(1);
			expect(r3.stderr).toBe(`gc: no database at ${join(emptyDirHome, "jabbu.db")}\n`);
		});

		test("#35: init rejects control characters in --workspace, JABBU_HOME and --omp with exit 2", () => {
			const omp = fakeOmpExecutable(tempRoot, 'echo "omp/1.0.0"');
			const home1 = join(tempRoot, "init-ws-ctl");
			const badWs = join(tempRoot, "ws\nx");
			const err: string[] = [];
			const origErr = process.stderr.write.bind(process.stderr);
			process.stderr.write = ((chunk: string | Uint8Array) => {
				err.push(String(chunk));
				return true;
			}) as typeof process.stderr.write;
			try {
				const rcWs = initCommand(["--owner", OWNER, "--app-id", APP, "--omp", omp, "--workspace", badWs], {
					JABBU_HOME: home1,
				});
				expect(rcWs).toBe(2);
				expect(existsSync(home1)).toBe(false);

				const badHome = join(tempRoot, "home\nx");
				const rcHome = initCommand(["--owner", OWNER, "--app-id", APP, "--omp", omp], { JABBU_HOME: badHome });
				expect(rcHome).toBe(2);
				expect(existsSync(badHome)).toBe(false);

				const home2 = join(tempRoot, "init-omp-ctl");
				const rcOmp = initCommand(["--owner", OWNER, "--app-id", APP, "--omp", `${omp}\n`], { JABBU_HOME: home2 });
				expect(rcOmp).toBe(2);
				expect(existsSync(home2)).toBe(false);
			} finally {
				process.stderr.write = origErr;
			}
			expect(err.join("")).toContain("init:");
		});

		test("#38: cgroup chain checks mount root segment boundary so sibling cgroups are never read", () => {
			const mount = { root: "/app.slice", point: "/sys/fs/cgroup" };
			expect(chain(mount, "/app.sliceZZ")).toEqual([]);
			expect(chain(mount, "/other/sub")).toEqual([]);
			expect(chain(mount, "/app.slice")).toEqual([{ dir: "/sys/fs/cgroup", label: "/app.slice" }]);
			expect(chain(mount, "/app.slice/sub")).toEqual([
				{ dir: "/sys/fs/cgroup/sub", label: "/app.slice/sub" },
				{ dir: "/sys/fs/cgroup", label: "/app.slice" },
			]);

			const seen: string[] = [];
			const mem = sampleCgroupMemory((path) => {
				seen.push(path);
				if (path === "/proc/self/cgroup") return "0::/app.sliceZZ";
				if (path === "/proc/self/mountinfo") return "30 23 0:26 /app.slice /sys/fs/cgroup rw - cgroup2 cgroup2 rw";
				if (path === "/sys/fs/cgroup/ZZ/memory.max") return "1000";
				if (path === "/sys/fs/cgroup/ZZ/memory.current") return "950";
				throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
			});
			expect(seen.filter((p) => p.startsWith("/sys/"))).toEqual([]);
			expect(mem).toEqual({ version: 2, hard: null, high: null, incomplete: false });
		});
	});
});

describe("qa-residue-ops", () => {
	const dirs: string[] = [];
	const tmp = (prefix: string): string => trackedTempDir(dirs, prefix);
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	describe("qa-aa 9: restore source with a rollback journal", () => {
		test("a `-journal` beside the source is refused like a `-wal`", () => {
			const home = tmp("jabbu-restore-journal-");
			const source = join(home, "x.db");
			writeFileSync(source, "x");
			writeFileSync(`${source}-journal`, "j");
			expect(() => resolveRestoreSource(home, source)).toThrow("-journal");
		});
	});

	describe("qa-aa 31: skills rollback with extra names", () => {
		test("a second name is a usage error, not silently dropped", () => {
			const root = tmp("jabbu-skills-extra-");
			expect(skillsCommand(["rollback", "a", "b"], { JABBU_TEST_HOOKS: "1", JABBU_SKILLS_DIR: root })).toBe(2);
		});
	});
});
