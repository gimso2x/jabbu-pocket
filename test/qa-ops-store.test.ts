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
import { isRoot } from "./helpers/privileges";
import { disposableTempDir } from "./helpers/tracked-temp-dir";

const cleanups: Array<() => void> = [];

afterEach(() => {
	killSpawned();
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const tempDir = (prefix: string): string => disposableTempDir(cleanups, prefix);

function home(prefix: string): TestHome {
	const h = makeHome(prefix);
	cleanups.push(h.remove);
	return h;
}

test("freeze completes instead of blocking on the FIFO", async () => {
	const h = home("qa-x-freeze-");
	const fifo = join(h.dir, "FROZEN.tmp");
	expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
	// A blocked open never returns, so the write runs in a child with a hard timeout.
	const script = `import { writeFreeze } from ${JSON.stringify(join(import.meta.dir, "../src/ops/freeze.ts"))};
writeFreeze(${JSON.stringify(h.dir)}, { reason: "x", by: "cli", now: 0 });`;
	expect(Bun.spawnSync(["bun", "-e", script], { timeout: 15_000, killSignal: "SIGKILL" }).exitCode).toBe(0);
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
	expect(readFileSync(join(result.plan.preRestoreDir, "jabbu.db-wal"), "utf8")).toBe("late wal");
});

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

const ctx = { scriptsRoot: "/tmp", workspaceDir: "/tmp", defaultTimezone: "Asia/Seoul" };
const spec = (name: string) => ({ name, trigger: { kind: "cron", schedule: "30 9 * * *" }, instruction: "x" });

test("80 emoji are accepted, 81 are refused", () => {
	expect(parseMonitorSpec(spec("😀".repeat(80)), ctx).name).toBe("😀".repeat(80));
	expect(() => parseMonitorSpec(spec("😀".repeat(81)), ctx)).toThrow("1-80 characters");
});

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

// qa-z ops/store fixes: backup, gc and monitor export items.

const NOW = new Date(2026, 10, 23, 4, 30, 0);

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
		const result = runBackup({ homeDir: home, now: NOW });
		socket.stop(true);
		expect(result.bundle).toBeDefined();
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

test("#19: an unreadable lane directory does not fail gc after the deletions were committed", () => {
	if (isRoot) return; // root reads a 0o000 directory
	const home = ledgerHome();
	const lane = join(home, "lanes", "L-locked");
	mkdirSync(join(lane, "artifacts"), { recursive: true });
	chmodSync(lane, 0o000);
	cleanups.push(() => chmodSync(lane, 0o700));
	expect(
		gcSessions({ homeDir: home, retentionDays: 30, now: Date.now() + 365 * 24 * 60 * 60 * 1000 }).laneArtifactsRemoved,
	).toEqual([]);
});

test("#58: gc runs on a db-only home with no config.json, on the default retention", async () => {
	const home = ledgerHome();
	const result = await runCliCapture(home, ["gc", "--dry-run"]);
	expect(result.stderr).toBe("");
	expect(result.code).toBe(0);
	expect(result.stdout).toContain("gc_done would_remove=0");
});
