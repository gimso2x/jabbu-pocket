import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import { openMonitorLedger } from "../src/monitors/ledger";
import { applyMonitors, exportMonitors } from "../src/monitors/portable";
import { trimmedHash } from "../src/monitors/script";
import { parseMonitorSpec } from "../src/monitors/spec";
import { runBackup } from "../src/ops/backup";
import { writeFreeze } from "../src/ops/freeze";
import { gcSessions } from "../src/ops/gc";
import { runRestore } from "../src/ops/restore";
import { redact } from "../src/redact";
import { openStore } from "../src/store/db";
import { dailyBackupNames, seedDb } from "./helpers/backup-fixtures";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runBounded } from "./helpers/bounded-child";
import { killSpawned, runCliCapture, runMain } from "./helpers/daemon-process";
import { STALE_EXPORT } from "./helpers/monitor-export";
import { isRoot } from "./helpers/privileges";
import { disposableTempDir } from "./helpers/tracked-temp-dir";

describe("qa-x-ops-store", () => {
	const cleanups: Array<() => void> = [];

	afterEach(() => {
		killSpawned();
		for (const cleanup of cleanups.splice(0)) cleanup();
	});

	const tempDir = (prefix: string): string => disposableTempDir(cleanups, prefix);

	function home(prefix: string): TestHome {
		const h = makeHome(prefix);
		cleanups.push(h.remove);
		return h;
	}

	describe("qa-x #9: freeze with a FIFO at FROZEN.tmp", () => {
		test("freeze completes instead of blocking on the FIFO", async () => {
			const h = home("qa-x-freeze-");
			const fifo = join(h.dir, "FROZEN.tmp");
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			// A blocked open never returns, so the write runs in a child with a hard timeout.
			const script = `import { writeFreeze } from ${JSON.stringify(join(import.meta.dir, "../src/ops/freeze.ts"))};
writeFreeze(${JSON.stringify(h.dir)}, { reason: "x", by: "cli", now: 0 });`;
			const child = Bun.spawnSync(["bun", "-e", script], { timeout: 15_000, killSignal: "SIGKILL" });
			expect(child.exitCode).toBe(0);
			expect(JSON.parse(readFileSync(join(h.dir, "FROZEN"), "utf8")).reason).toBe("x");
			expect(existsSync(fifo)).toBe(false);
		}, 30_000);

		test("a directory at FROZEN.tmp is a clear error and left alone", () => {
			const h = home("qa-x-freeze-dir-");
			mkdirSync(join(h.dir, "FROZEN.tmp"));
			writeFileSync(join(h.dir, "FROZEN.tmp", "keep"), "x");
			expect(() => writeFreeze(h.dir, { by: "cli", now: 0 })).toThrow("FROZEN.tmp is not a regular file");
			expect(existsSync(join(h.dir, "FROZEN.tmp", "keep"))).toBe(true);
			expect(existsSync(join(h.dir, "FROZEN"))).toBe(false);
		});
	});

	describe("qa-x #10: status without a database", () => {
		test("a frozen home without jabbu.db still shows FROZEN (rc stays 1)", async () => {
			const h = home("qa-x-status-");
			writeFreeze(h.dir, { reason: "점검", by: "cli", now: Date.parse("2026-11-20T00:00:00Z") });
			const result = await runMain(h.dir, ["status"]);
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("no database");
			expect(result.stdout).toContain("FROZEN · 2026-11-20T00:00:00.000Z · cli · 점검");
		});

		test("--json carries the frozen field", async () => {
			const h = home("qa-x-status-json-");
			writeFreeze(h.dir, { reason: "r", by: "cli", now: 0 });
			const result = await runMain(h.dir, ["status", "--json"]);
			expect(result.code).toBe(1);
			expect(JSON.parse(result.stdout).frozen).toMatchObject({ by: "cli", reason: "r" });
		});
	});

	describe("qa-x #11: restore picks up a -wal that appears before the lock", () => {
		test("the -wal born while the daemon probe runs moves aside with the db", async () => {
			const h = home("qa-x-restore-");
			const dbPath = join(h.dir, "jabbu.db");
			// A real ledger: the old three one-column-table stub passed the shallow checks but no daemon could open
			// it, and restore now refuses such a backup (U2).
			openBotStore(dbPath, { now: () => Date.now() }, "Asia/Seoul").close();
			const backup = join(h.dir, "backup.db");
			writeFileSync(backup, readFileSync(dbPath));
			const result = await runRestore({
				homeDir: h.dir,
				source: backup,
				yes: true,
				probeDaemon: async () => {
					writeFileSync(`${dbPath}-wal`, "late wal");
					throw new Error("nothing listening");
				},
			});
			expect(result.applied).toBe(true);
			expect(existsSync(`${dbPath}-wal`)).toBe(false);
			const pre = join(result.plan.preRestoreDir, "jabbu.db-wal");
			expect(readFileSync(pre, "utf8")).toBe("late wal");
		});
	});

	describe("qa-x #12: gc checks the schema before deleting", () => {
		test("a newer-schema ledger aborts gc with the old epoch directory still there", () => {
			const h = home("qa-x-gc-");
			const root = join(h.dir, "sessions");
			const origin = "discord/dm/200000000000000001";
			const store = openBotStore(join(h.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
			store.ensureOrigin(origin, sessionDirFor(root, origin, 1));
			store.newEpoch(origin, sessionDirFor(root, origin, 2));
			store.close();
			const old = sessionDirFor(root, origin, 1);
			mkdirSync(old, { recursive: true });
			writeFileSync(join(old, "session.jsonl"), "{}\n");
			const past = new Date(Date.now() - 90 * 86_400_000);
			utimesSync(join(old, "session.jsonl"), past, past);
			utimesSync(old, past, past);
			const db = new Database(join(h.dir, "jabbu.db"));
			db.run("PRAGMA user_version = 9999");
			db.close();
			expect(() => gcSessions({ homeDir: h.dir, retentionDays: 30, now: Date.now() })).toThrow("newer_schema");
			expect(existsSync(old)).toBe(true);
			expect(readdirSync(dirname(old))).toContain("e1");
		});
	});

	describe("qa-x #40: monitor name length counts characters", () => {
		const ctx = { scriptsRoot: "/tmp", workspaceDir: "/tmp", defaultTimezone: "Asia/Seoul" };
		const spec = (name: string) => ({ name, trigger: { kind: "cron", schedule: "30 9 * * *" }, instruction: "x" });

		test("80 emoji are accepted, 81 are refused", () => {
			expect(parseMonitorSpec(spec("😀".repeat(80)), ctx).name).toBe("😀".repeat(80));
			expect(() => parseMonitorSpec(spec("😀".repeat(81)), ctx)).toThrow("1-80 characters");
		});
	});

	describe("qa-x #41/#76: monitors add on an uninitialised home", () => {
		test("one line, no raw SQLiteError", async () => {
			const missing = join(tempDir("qa-x-nohome-"), "absent");
			const result = await runMain(missing, [
				"monitors",
				"add",
				"--json",
				JSON.stringify({ name: "m", trigger: { kind: "cron", schedule: "30 9 * * *" }, instruction: "x" }),
			]);
			expect(result.code).toBe(1);
			expect(result.stderr).toBe("monitors: home not initialized\n");
		});
	});

	describe("qa-x #75: monitors export --dir keeps non-spec json", () => {
		test("config.json stays, a stale exported spec goes", () => {
			const h = home("qa-x-export-");
			mkdirSync(join(h.dir, "scripts"));
			const ctx = {
				scriptsRoot: join(h.dir, "scripts"),
				workspaceDir: h.config.workspaceDir,
				defaultTimezone: "Asia/Seoul",
			};
			const ledger = openMonitorLedger(join(h.dir, "jabbu.db"));
			cleanups.push(() => ledger.close());
			ledger.addMonitor(
				parseMonitorSpec({ name: "live", trigger: { kind: "cron", schedule: "30 9 * * *" }, instruction: "x" }, ctx),
			);
			const out = tempDir("qa-x-export-out-");
			const stale = { name: "gone", trigger: { kind: "cron", schedule: "0 8 * * *" }, instruction: "y" };
			writeFileSync(join(out, "gone.json"), JSON.stringify(stale));
			writeFileSync(join(out, "config.json"), JSON.stringify({ keep: true }));
			writeFileSync(join(out, "broken.json"), "{not json");
			const result = exportMonitors(ledger, out, ctx, {});
			expect(result.removed).toBe(1);
			expect(readdirSync(out).sort()).toEqual(["broken.json", "config.json", "live.json"]);
		});
	});

	describe("qa-x #78: trailing whitespace output stays bounded", () => {
		test("a long whitespace tail held by the output hash costs no heap", () => {
			// Measured on the heap the hash keeps, not on the process RSS: a loaded machine lets the pipe reader run ahead of
			// the "data" handler and RSS then reflects that queue (1 GB seen under a parallel run), not the hash.
			const heapMb = () => {
				Bun.gc(true);
				return process.memoryUsage().heapUsed / 2 ** 20;
			};
			const hash = trimmedHash();
			const before = heapMb();
			hash.update("a");
			// A fresh chunk each time: a pending string would keep all 128 MB of them alive (twice the 64 MB bound).
			for (let i = 0; i < 128; i++) hash.update(" ".repeat(1 << 20));
			const grown = heapMb() - before;
			// The tail is trimmed away; the runScript test below covers text that follows a whitespace run.
			expect(hash.digest()).toBe(new Bun.CryptoHasher("sha256").update("a").digest("hex"));
			expect(grown).toBeLessThan(64);
		}, 60_000);
	});
});

describe("qa-z-ops-store", () => {
	// qa-z ops/store fixes: backup, gc and monitor export items.

	const NOW = new Date(2026, 10, 23, 4, 30, 0);
	const cleanups: Array<() => void> = [];

	const tempDir = (prefix: string): string => disposableTempDir(cleanups, prefix);

	afterEach(() => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	});

	/** A home whose `jabbu.db` is a real ledger (what `gc` reads), without a config.json. */
	function ledgerHome(): string {
		const home = tempDir("jabbu-qa-z-store-");
		const store = openStore({
			timezone: "Asia/Seoul",
			path: join(home, "jabbu.db"),
			clock: { now: () => Date.now() },
			redact,
		});
		store.close();
		return home;
	}

	describe("qa-z #6: gc refuses a FIFO ledger", () => {
		test("gc on a home whose jabbu.db is a FIFO fails fast instead of blocking", async () => {
			const home = tempDir("jabbu-qa-z-gc-fifo-");
			expect(Bun.spawnSync(["mkfifo", join(home, "jabbu.db")]).exitCode).toBe(0);
			const gcModule = join(import.meta.dir, "..", "src", "ops", "gc");
			const result = await runBounded(
				`const { gcSessions } = await import(${JSON.stringify(gcModule)});
			 try { gcSessions({ homeDir: ${JSON.stringify(home)}, retentionDays: 30, now: Date.now() }); console.log("ran"); }
			 catch (error) { console.log(String(error)); }`,
				10_000,
			);
			expect(result.timedOut).toBe(false);
			expect(result.stdout).toContain("ledger is not a regular file");
		});
	});

	describe("qa-z backup", () => {
		let home: string;
		beforeEach(() => {
			home = tempDir("jabbu-qa-z-backup-");
			seedDb(home);
		});

		test("#17: a symlinked token in secrets/ still guards its inode against a hard link in a source", () => {
			const real = join(tempDir("jabbu-qa-z-token-"), "real.token");
			writeFileSync(real, "TEST-discord-0\n");
			mkdirSync(join(home, "secrets"));
			symlinkSync(real, join(home, "secrets", "bot.token"));
			mkdirSync(join(home, "workspace"));
			linkSync(real, join(home, "workspace", "leak.txt"));
			expect(() => runBackup({ homeDir: home, now: NOW })).toThrow(/hard link to a secrets\/ file/);
			expect(dailyBackupNames(home)).toEqual([]);
		});

		test("#18: a source holding only a socket is bundled instead of failing the backup", () => {
			mkdirSync(join(home, "workspace"));
			const socket = Bun.listen({ unix: join(home, "workspace", "s.sock"), socket: { data() {} } });
			try {
				const result = runBackup({ homeDir: home, now: NOW });
				expect(result.bundle).toBeDefined();
			} finally {
				socket.stop(true);
			}
		});

		test("#56: a file or a dangling link in the place of backups/ is a BackupError, not a raw EEXIST", () => {
			writeFileSync(join(home, "backups"), "x");
			expect(() => runBackup({ homeDir: home, now: NOW })).toThrow(/^backups_not_a_directory/);
			rmSync(join(home, "backups"));
			symlinkSync(join(home, "nowhere"), join(home, "backups"));
			expect(() => runBackup({ homeDir: home, now: NOW })).toThrow(/^backups_not_a_directory/);
		});

		test("#68: a plain source of the wrong kind fails the bundle", () => {
			writeFileSync(join(home, "sessions"), "not a directory");
			expect(() => runBackup({ homeDir: home, now: NOW })).toThrow(/sessions is the wrong kind of file/);
			rmSync(join(home, "sessions"));
			mkdirSync(join(home, "config.json"));
			expect(() => runBackup({ homeDir: home, now: NOW })).toThrow(/config.json is the wrong kind of file/);
		});
	});

	describe("qa-z gc", () => {
		test("#19: an unreadable lane directory does not fail gc after the deletions were committed", () => {
			if (isRoot) return; // root reads a 0o000 directory
			const home = ledgerHome();
			const lane = join(home, "lanes", "L-locked");
			mkdirSync(join(lane, "artifacts"), { recursive: true });
			chmodSync(lane, 0o000);
			cleanups.push(() => chmodSync(lane, 0o700));
			const result = gcSessions({ homeDir: home, retentionDays: 30, now: Date.now() + 365 * 24 * 60 * 60 * 1000 });
			expect(result.laneArtifactsRemoved).toEqual([]);
		});

		test("#58: gc runs on a db-only home with no config.json, on the default retention", async () => {
			const home = ledgerHome();
			const result = await runCliCapture(home, ["gc", "--dry-run"]);
			expect(result.stderr).toBe("");
			expect(result.code).toBe(0);
			expect(result.stdout).toContain("gc_done would_remove=0");
		});
	});

	describe("qa-z monitors export", () => {
		let h: TestHome;
		const ctx = () => ({
			scriptsRoot: join(h.dir, "scripts"),
			workspaceDir: h.config.workspaceDir,
			defaultTimezone: "Asia/Seoul",
		});
		const ledger = () => {
			const opened = openMonitorLedger(join(h.dir, "jabbu.db"));
			cleanups.push(() => opened.close());
			return opened;
		};
		const add = (led: ReturnType<typeof ledger>, name: string, extra: Record<string, unknown> = {}) =>
			led.addMonitor(
				parseMonitorSpec(
					{ name, trigger: { kind: "cron", schedule: "30 9 * * *" }, instruction: "x", ...extra },
					ctx(),
				),
			);
		beforeEach(() => {
			h = makeHome("qa-z-store-export-");
			cleanups.push(h.remove);
			mkdirSync(join(h.dir, "scripts"));
		});

		test("#50: an owner's *.json with a monitor's stem is kept; the monitor lands under a suffix and a warning", () => {
			const led = ledger();
			add(led, "notes");
			const dir = tempDir("qa-z-export-");
			writeFileSync(join(dir, "notes.json"), '{"mine":true}\n');
			const { warnings } = exportMonitors(led, dir, ctx());
			expect(readFileSync(join(dir, "notes.json"), "utf8")).toBe('{"mine":true}\n');
			expect(JSON.parse(readFileSync(join(dir, "notes-2.json"), "utf8")).name).toBe("notes");
			expect(warnings.some((w) => w.includes("notes.json belongs to the owner"))).toBe(true);
			// Exporting again keeps the owner file and reuses the suffixed one.
			exportMonitors(led, dir, ctx());
			expect(readFileSync(join(dir, "notes.json"), "utf8")).toBe('{"mine":true}\n');
			expect(readdirSync(dir).sort()).toEqual(["notes-2.json", "notes.json"]);
		});

		test("#51: a *.json whose name is not valid UTF-8 does not abort the stale cleanup", () => {
			const led = ledger();
			add(led, "keep");
			const dir = tempDir("qa-z-export-");
			writeFileSync(join(dir, "gone.json"), STALE_EXPORT);
			writeFileSync(
				Buffer.concat([Buffer.from(`${dir}/bad`), Buffer.from([0xff]), Buffer.from(".json")]),
				STALE_EXPORT,
			);
			const result = exportMonitors(led, dir, ctx());
			expect(result.removed).toBe(1);
			expect(existsSync(join(dir, "gone.json"))).toBe(false);
		});

		test("#111: a 63-emoji name exports under a file name within 255 bytes, distinct per name", () => {
			const led = ledger();
			const a = `${"\u{1F600}".repeat(63)}a`;
			const b = `${"\u{1F600}".repeat(63)}b`;
			add(led, a);
			add(led, b);
			const dir = tempDir("qa-z-export-");
			exportMonitors(led, dir, ctx());
			const files = readdirSync(dir);
			expect(files).toHaveLength(2);
			for (const file of files) expect(Buffer.byteLength(file)).toBeLessThanOrEqual(255);
			const names = files.map((file) => JSON.parse(readFileSync(join(dir, file), "utf8")).name).sort();
			expect(names).toEqual([a, b].sort());
		});

		test("#112: a short option glued to an absolute path (-o/abs) becomes a placeholder and applies back", () => {
			const led = ledger();
			const out = join(h.dir, "scripts", "out.txt");
			const script = join(h.dir, "scripts", "run.sh");
			writeFileSync(script, "#!/bin/sh\n");
			chmodSync(script, 0o755);
			add(led, "glued", {
				trigger: { kind: "script", command: [script, `-o${out}`], intervalMs: 300_000 },
			});
			const dir = tempDir("qa-z-export-");
			exportMonitors(led, dir, ctx());
			const exported = JSON.parse(readFileSync(join(dir, "glued.json"), "utf8"));
			expect(exported.trigger.command).toEqual(["@SCRIPTS@/run.sh", "-o@SCRIPTS@/out.txt"]);
			const other = makeHome("qa-z-store-apply-");
			cleanups.push(other.remove);
			mkdirSync(join(other.dir, "scripts"));
			writeFileSync(join(other.dir, "scripts", "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
			const target = openMonitorLedger(join(other.dir, "jabbu.db"));
			cleanups.push(() => target.close());
			applyMonitors(target, dir, {
				scriptsRoot: join(other.dir, "scripts"),
				workspaceDir: other.config.workspaceDir,
				defaultTimezone: "Asia/Seoul",
			});
			const [row] = target.listMonitors();
			expect(row?.trigger).toMatchObject({
				command: [join(other.dir, "scripts", "run.sh"), `-o${join(other.dir, "scripts", "out.txt")}`],
			});
		});

		test("#113: --with-files drops the copies of a deleted monitor on the next export", () => {
			const led = ledger();
			const script = join(h.dir, "scripts", "gone.sh");
			writeFileSync(script, "#!/bin/sh\n");
			chmodSync(script, 0o755);
			const doomed = add(led, "doomed", { trigger: { kind: "script", command: [script], intervalMs: 300_000 } });
			const dir = tempDir("qa-z-export-");
			exportMonitors(led, dir, ctx(), { withFiles: true });
			expect(existsSync(join(dir, "files", "scripts", "gone.sh"))).toBe(true);
			led.removeMonitor(doomed.id);
			exportMonitors(led, dir, ctx(), { withFiles: true });
			expect(existsSync(join(dir, "files", "scripts", "gone.sh"))).toBe(false);
			expect(existsSync(join(dir, "doomed.json"))).toBe(false);
		});

		test("#114: a directory in a monitor's file slot warns and the rest is still exported and cleaned", () => {
			const led = ledger();
			add(led, "a");
			add(led, "b");
			const dir = tempDir("qa-z-export-");
			mkdirSync(join(dir, "a.json"));
			writeFileSync(join(dir, "stale.json"), STALE_EXPORT);
			const result = exportMonitors(led, dir, ctx());
			expect(result.written).toBe(2);
			expect(result.removed).toBe(1);
			expect(existsSync(join(dir, "a-2.json"))).toBe(true);
			expect(existsSync(join(dir, "b.json"))).toBe(true);
		});

		test("#114: a write that fails is a warning, and the stale cleanup still runs", () => {
			if (isRoot) return; // root writes into a read-only file
			const led = ledger();
			add(led, "a");
			add(led, "b");
			const dir = tempDir("qa-z-export-");
			writeFileSync(join(dir, "a.json"), STALE_EXPORT);
			chmodSync(join(dir, "a.json"), 0o400);
			writeFileSync(join(dir, "stale.json"), STALE_EXPORT);
			const result = exportMonitors(led, dir, ctx());
			expect(result.warnings.some((w) => w.startsWith("a: not written"))).toBe(true);
			expect(existsSync(join(dir, "b.json"))).toBe(true);
			expect(existsSync(join(dir, "stale.json"))).toBe(false);
		});

		test("#117: --with-files does not copy a script that is a hard link to a secrets/ file", () => {
			const led = ledger();
			mkdirSync(join(h.dir, "secrets"), { recursive: true });
			const secret = join(h.dir, "secrets", "api-key");
			writeFileSync(secret, "#!/bin/sh\n# TEST-secret-0\n");
			chmodSync(secret, 0o755);
			const leak = join(h.dir, "scripts", "leak.sh");
			linkSync(secret, leak);
			add(led, "leaky", { trigger: { kind: "script", command: [leak], intervalMs: 300_000 } });
			const dir = tempDir("qa-z-export-");
			const { warnings } = exportMonitors(led, dir, ctx(), { withFiles: true });
			expect(existsSync(join(dir, "files", "scripts", "leak.sh"))).toBe(false);
			expect(warnings.some((w) => w.includes("hard link to a secrets/ file"))).toBe(true);
		});
	});
});
