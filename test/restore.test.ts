// keeps legacy names: tests schema-9 pre-rename lane key migration during restore
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { restoreCommand } from "../src/cli/restore";
import { acquireLock } from "../src/daemon/lock";
import { runBackup } from "../src/ops/backup";
import { RestoreError, runRestore } from "../src/ops/restore";
import { installError, migrationCheckError, verifyRestoreCopy } from "../src/ops/restore-verify";
import { openStore } from "../src/store/db";
import { readSchemaVersion, SCHEMA_VERSION } from "../src/store/schema-version";

let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-restore-"));
	chmodSync(home, 0o700);
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

/**
 * A live ledger the daemon can open: today's schema (via `openStore`) plus a `marker` row naming it. The old stub
 * (three one-column tables) passed the shallow checks but no daemon could ever open it — exactly the hole U2 closes —
 * so restore fixtures must be real ledgers.
 */
function seed(marker: string): void {
	for (const ext of ["", "-wal", "-shm", "-journal"]) rmSync(join(home, `jabbu.db${ext}`), { force: true });
	const store = openStore({
		path: join(home, "jabbu.db"),
		clock: { now: () => 1_700_000_000_000 },
		timezone: "Asia/Seoul",
		redact: (text: string) => text,
	});
	store.close();
	const db = new Database(join(home, "jabbu.db"));
	db.run("CREATE TABLE IF NOT EXISTS marker (v TEXT)");
	db.run("DELETE FROM marker");
	db.query("INSERT INTO marker VALUES (?)").run(marker);
	db.close();
}

function markerOf(path: string): string | undefined {
	const db = new Database(path, { readonly: true });
	try {
		return (db.query("SELECT v FROM marker").get() as { v: string } | null)?.v;
	} finally {
		db.close();
	}
}

const noDaemon = (): Promise<unknown> => Promise.reject(new Error("ENOENT"));

const OLD_LANE = "ompbot/work/fix-login";
const NEW_LANE = "jabbu/work/fix-login";

/**
 * A ledger as schema-8 code left it: today's tables, old-name rows, stamped 8 (same fabrication as
 * test/rename-migration.test.ts). With `collide` both the old and the new lane origin exist, so the schema-9 rename
 * hits the `origins.origin_key` primary key — the current code cannot migrate it.
 */
function schema8Backup(collide: boolean): string {
	const path = join(home, "old-backup.db");
	const store = openStore({
		path,
		clock: { now: () => 1_700_000_000_000 },
		timezone: "Asia/Seoul",
		redact: (text: string) => text,
	});
	try {
		store.ensureOrigin(OLD_LANE, "/s/old");
		if (collide) store.ensureOrigin(NEW_LANE, "/s/new");
	} finally {
		store.close();
	}
	const db = new Database(path);
	db.run("PRAGMA user_version = 8");
	db.close();
	for (const ext of ["-wal", "-shm"]) rmSync(`${path}${ext}`, { force: true });
	return path;
}

/** A backup of the "good" ledger, then a live ledger that drifted on. */
function goodBackupThenDrift(): string {
	seed("good");
	const { file } = runBackup({ homeDir: home });
	seed("drifted");
	writeFileSync(join(home, "jabbu.db-wal"), "stale-wal");
	return file;
}

describe("runRestore", () => {
	test("replaces the ledger with the backup and parks the old db and sidecars in pre-restore-<stamp>", async () => {
		const file = goodBackupThenDrift();
		const result = await runRestore({ homeDir: home, source: file, yes: true, probeDaemon: noDaemon });
		expect(result.applied).toBe(true);
		// Before any read of the installed copy: a read of a WAL-mode ledger creates an empty -wal beside it, so the
		// no-sidecar check runs before `markerOf` reads it.
		expect(existsSync(join(home, "jabbu.db-wal"))).toBe(false);
		expect(markerOf(join(home, "jabbu.db"))).toBe("good");
		expect(readdirSync(result.plan.preRestoreDir).sort()).toEqual(["jabbu.db", "jabbu.db-wal"]);
		expect(markerOf(join(result.plan.preRestoreDir, "jabbu.db"))).toBe("drifted");
		expect(existsSync(join(home, "jabbu.lock"))).toBe(false); // lock released
		expect(readdirSync(home).filter((n) => n.includes(".tmp"))).toEqual([]);
	});

	test("a stale restore tmp left by a killed run is reaped at the start (r57 F1)", async () => {
		const file = goodBackupThenDrift();
		// A kill mid-install leaves the tmp (+sidecar) beside the ledger; the next restore reaps it.
		const orphan = join(home, "jabbu.db.restore-12345678-1234-1234-1234-123456789012.tmp");
		writeFileSync(orphan, "orphaned copy");
		writeFileSync(`${orphan}-wal`, "orphaned wal");
		const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
		utimesSync(orphan, past, past);
		utimesSync(`${orphan}-wal`, past, past);
		const result = await runRestore({ homeDir: home, source: file, yes: true, probeDaemon: noDaemon });
		expect(result.applied).toBe(true);
		expect(markerOf(join(home, "jabbu.db"))).toBe("good");
		expect(existsSync(orphan)).toBe(false);
		expect(existsSync(`${orphan}-wal`)).toBe(false);
	});

	test("a bare daily backup name resolves inside backups/", async () => {
		const file = goodBackupThenDrift();
		const name = file.split("/").pop() as string;
		const result = await runRestore({ homeDir: home, source: name, yes: true, probeDaemon: noDaemon });
		expect(result.plan.source).toBe(file);
		expect(markerOf(join(home, "jabbu.db"))).toBe("good");
	});

	test("without --yes nothing changes", async () => {
		const file = goodBackupThenDrift();
		const result = await runRestore({ homeDir: home, source: file, yes: false, probeDaemon: noDaemon });
		expect(result.applied).toBe(false);
		expect(markerOf(join(home, "jabbu.db"))).toBe("drifted");
		expect(existsSync(result.plan.preRestoreDir)).toBe(false);
	});

	test("refuses while a daemon answers on the socket and while the lock is held", async () => {
		const file = goodBackupThenDrift();
		await expect(
			runRestore({ homeDir: home, source: file, yes: true, probeDaemon: async () => ({ ok: true }) }),
		).rejects.toMatchObject({ code: "daemon_running" });
		const lock = acquireLock(join(home, "jabbu.lock"));
		try {
			await expect(runRestore({ homeDir: home, source: file, yes: true, probeDaemon: noDaemon })).rejects.toMatchObject(
				{
					code: "daemon_running",
				},
			);
		} finally {
			lock.release();
		}
		expect(markerOf(join(home, "jabbu.db"))).toBe("drifted");
	});

	test("a backup failing quick_check or not being a database leaves the live ledger untouched", async () => {
		goodBackupThenDrift();
		const corrupt = join(home, "corrupt.db");
		writeFileSync(corrupt, Buffer.alloc(8192, 7));
		const error = await runRestore({ homeDir: home, source: corrupt, yes: true, probeDaemon: noDaemon }).catch(
			(e) => e,
		);
		expect(error).toBeInstanceOf(RestoreError);
		expect(error.code).toBe("integrity_check_failed");
		expect(markerOf(join(home, "jabbu.db"))).toBe("drifted");
		expect(existsSync(join(home, "jabbu.db-wal"))).toBe(true);
		expect(readdirSync(home).filter((n) => n.includes(".tmp") || n.startsWith("pre-restore"))).toEqual([]);
		expect(
			existsSync(join(home, "backups"))
				? readdirSync(join(home, "backups")).some((n) => n.startsWith("pre-restore"))
				: false,
		).toBe(false);
	});

	test("a failure while installing puts the original files back", async () => {
		const file = goodBackupThenDrift();
		let renames = 0;
		const error = await runRestore({
			homeDir: home,
			source: file,
			yes: true,
			probeDaemon: noDaemon,
			rename: (from, to) => {
				renames += 1;
				// The install rename is the first rename now: the old files are hard-linked into place, not moved.
				if (renames === 1) throw new Error("EXDEV simulated");
				renameSync(from, to);
			},
		}).catch((e) => e);
		expect(error.code).toBe("restore_failed");
		expect(markerOf(join(home, "jabbu.db"))).toBe("drifted");
		expect(existsSync(join(home, "jabbu.db-wal"))).toBe(true);
		expect(readdirSync(home).filter((n) => n.includes(".tmp"))).toEqual([]);
	});

	test("a successful rollback removes its incomplete generation before a same-second retry", async () => {
		const file = goodBackupThenDrift();
		const now = new Date(2026, 10, 12, 10, 0, 0);
		let renames = 0;
		const error = await runRestore({
			homeDir: home,
			source: file,
			yes: true,
			probeDaemon: noDaemon,
			now,
			rename: (from, to) => {
				renames += 1;
				if (renames === 1) throw new Error("EXDEV simulated");
				renameSync(from, to);
			},
		}).catch((e) => e);
		expect(error.code).toBe("restore_failed");
		expect(readdirSync(join(home, "backups")).filter((n) => n.startsWith("pre-restore-"))).toEqual([]);

		const retry = await runRestore({ homeDir: home, source: file, yes: true, probeDaemon: noDaemon, now });
		const generations = readdirSync(join(home, "backups")).filter((n) => n.startsWith("pre-restore-"));
		expect(generations).toEqual([basename(retry.plan.preRestoreDir)]);
		expect(readdirSync(retry.plan.preRestoreDir).sort()).toEqual(["jabbu.db", "jabbu.db-wal"]);
		expect(markerOf(join(retry.plan.preRestoreDir, "jabbu.db"))).toBe("drifted");
		expect(markerOf(join(home, "jabbu.db"))).toBe("good");
	});

	test("a failure during the move-back still restores the rest and keeps the original error (F4)", async () => {
		const file = goodBackupThenDrift();
		let renames = 0;
		const error = await runRestore({
			homeDir: home,
			source: file,
			yes: true,
			probeDaemon: noDaemon,
			rename: (from, to) => {
				renames += 1;
				// The install rename fails first; the rollback then moves the -wal back second (parked, reversed).
				if (renames === 1 || renames === 2) throw new Error("EXDEV simulated");
				renameSync(from, to);
			},
		}).catch((e) => e);
		expect(error.code).toBe("restore_failed");
		expect(error.message).toContain("EXDEV simulated");
		expect(error.message).toContain("rollback also failed: jabbu.db-wal");
		expect(markerOf(join(home, "jabbu.db"))).toBe("drifted");
		// The -wal move-back failed, so it stays parked; the empty -wal beside the db is the markerOf read itself.
		const preRestore = readdirSync(join(home, "backups")).filter((n) => n.startsWith("pre-restore-"));
		expect(preRestore).toHaveLength(1);
		expect(readFileSync(join(home, "backups", preRestore[0] as string, "jabbu.db-wal"), "utf8")).toBe("stale-wal");
		expect(readdirSync(home).filter((n) => n.includes(".tmp"))).toEqual([]);
	});

	test("rejects sources that are neither a daily backup name nor an absolute file", async () => {
		goodBackupThenDrift();
		for (const source of [
			"../jabbu.db",
			"jabbu.db",
			"backups/nope.db",
			"jabbu-20260101-000000.db",
			join(home, "missing.db"),
		]) {
			const error = await runRestore({ homeDir: home, source, yes: true, probeDaemon: noDaemon }).catch((e) => e);
			expect(error.code).toBe("bad_source");
		}
	});

	test("a source with a -wal beside it is refused and nothing changes", async () => {
		const file = goodBackupThenDrift();
		writeFileSync(`${file}-wal`, "pending pages");
		const error = await runRestore({ homeDir: home, source: file, yes: true, probeDaemon: noDaemon }).catch((e) => e);
		expect(error.code).toBe("bad_source");
		expect(error.message).toContain("-wal");
		expect(markerOf(join(home, "jabbu.db"))).toBe("drifted");
	});

	test("a symlinked or hard-linked source cannot dodge the -wal refusal (J-6)", async () => {
		goodBackupThenDrift();
		// The live ledger has a -wal beside it; a link to it from elsewhere must be refused like the ledger itself.
		const viaSymlink = join(home, "via-symlink.db");
		symlinkSync(join(home, "jabbu.db"), viaSymlink);
		const e1 = await runRestore({ homeDir: home, source: viaSymlink, yes: true, probeDaemon: noDaemon }).catch(
			(e) => e,
		);
		expect(e1.code).toBe("bad_source");
		expect(e1.message).toContain("-wal");
		const viaHardlink = join(home, "via-hardlink.db");
		linkSync(join(home, "jabbu.db"), viaHardlink);
		const e2 = await runRestore({ homeDir: home, source: viaHardlink, yes: true, probeDaemon: noDaemon }).catch(
			(e) => e,
		);
		expect(e2.code).toBe("bad_source");
		expect(e2.message).toContain("hard link");
		expect(markerOf(join(home, "jabbu.db"))).toBe("drifted");
	});

	test("an empty file or a sqlite db without the jabbu tables is refused (J-7)", async () => {
		goodBackupThenDrift();
		const empty = join(home, "empty.db");
		writeFileSync(empty, "");
		const e1 = await runRestore({ homeDir: home, source: empty, yes: true, probeDaemon: noDaemon }).catch((e) => e);
		expect(e1).toBeInstanceOf(RestoreError);
		expect(e1.code).toBe("integrity_check_failed");
		const foreign = join(home, "foreign.db");
		const db = new Database(foreign, { create: true });
		db.run("CREATE TABLE other (x)");
		db.close();
		const e2 = await runRestore({ homeDir: home, source: foreign, yes: true, probeDaemon: noDaemon }).catch((e) => e);
		expect(e2.code).toBe("integrity_check_failed");
		expect(e2.message).toContain("origins");
		expect(markerOf(join(home, "jabbu.db"))).toBe("drifted");
		expect(readdirSync(home).filter((n) => n.includes(".tmp"))).toEqual([]);
	});

	test("two restores in the same second keep both pre-restore generations (J-8)", async () => {
		const file = goodBackupThenDrift();
		const now = new Date(2026, 10, 12, 10, 0, 0);
		const first = await runRestore({ homeDir: home, source: file, yes: true, probeDaemon: noDaemon, now });
		seed("second-drift");
		const second = await runRestore({ homeDir: home, source: file, yes: true, probeDaemon: noDaemon, now });
		expect(second.plan.preRestoreDir).not.toBe(first.plan.preRestoreDir);
		expect(markerOf(join(first.plan.preRestoreDir, "jabbu.db"))).toBe("drifted");
		expect(markerOf(join(second.plan.preRestoreDir, "jabbu.db"))).toBe("second-drift");
	});

	test("the parked generation is a hard link to the pre-restore ledger, so it survives the install (r43 F1)", async () => {
		const file = goodBackupThenDrift();
		const before = statSync(join(home, "jabbu.db"));
		const result = await runRestore({ homeDir: home, source: file, yes: true, probeDaemon: noDaemon });
		expect(markerOf(join(home, "jabbu.db"))).toBe("good");
		// Listed before any read of the parked copy: reading a WAL-mode ledger creates a -shm beside it.
		expect(readdirSync(result.plan.preRestoreDir).sort()).toEqual(["jabbu.db", "jabbu.db-wal"]);
		const parked = join(result.plan.preRestoreDir, "jabbu.db");
		expect(markerOf(parked)).toBe("drifted");
		// Same inode as the ledger before the restore: the install rename replaced the live name, not the bytes.
		expect(statSync(parked).ino).toBe(before.ino);
		expect(statSync(join(home, "jabbu.db")).ino).not.toBe(before.ino);
	});

	test("(r55 F2) a successful restore prunes pre-restore generations older than the newest five", async () => {
		const file = goodBackupThenDrift();
		for (let day = 1; day <= 5; day += 1)
			mkdirSync(join(home, "backups", `pre-restore-2026010${day}-000000`), { recursive: true });
		const result = await runRestore({
			homeDir: home,
			source: file,
			yes: true,
			probeDaemon: noDaemon,
			now: new Date(2026, 10, 12, 10, 0, 0),
		});
		expect(result.applied).toBe(true);
		const generations = readdirSync(join(home, "backups"))
			.filter((n) => n.startsWith("pre-restore-"))
			.sort();
		expect(generations).toHaveLength(5);
		expect(generations).toContain("pre-restore-20261112-100000");
		expect(generations).not.toContain("pre-restore-20260101-000000");
		// Daily retention is not the restore's job: the backup itself survives the prune.
		expect(existsSync(file)).toBe(true);
		expect(markerOf(join(home, "jabbu.db"))).toBe("good");
	});

	test("(r55 F3) a backup that drifted after its stamp was written is refused before any file moves", async () => {
		const file = goodBackupThenDrift();
		appendFileSync(file, "drifted bytes");
		const error = await runRestore({ homeDir: home, source: file, yes: true, probeDaemon: noDaemon }).catch((e) => e);
		expect(error).toBeInstanceOf(RestoreError);
		expect(error.code).toBe("integrity_check_failed");
		expect(markerOf(join(home, "jabbu.db"))).toBe("drifted");
		expect(readdirSync(join(home, "backups")).filter((n) => n.startsWith("pre-restore"))).toEqual([]);
	});

	test("(r55 F4) a filesystem failure that is not 'missing' is a bad_source, not a raw Node error", async () => {
		goodBackupThenDrift();
		// A self-referencing symlink: stat fails with ELOOP, not ENOENT.
		const loop = join(home, "loop.db");
		symlinkSync(loop, loop);
		const e1 = await runRestore({ homeDir: home, source: loop, yes: true, probeDaemon: noDaemon }).catch((e) => e);
		expect(e1).toBeInstanceOf(RestoreError);
		expect(e1.code).toBe("bad_source");
		expect(e1.message).toContain("cannot be read");
		// A file in the middle of the path: stat fails with ENOTDIR.
		const e2 = await runRestore({
			homeDir: home,
			source: join(home, "jabbu.db", "child.db"),
			yes: true,
			probeDaemon: noDaemon,
		}).catch((e) => e);
		expect(e2).toBeInstanceOf(RestoreError);
		expect(e2.code).toBe("bad_source");
		expect(markerOf(join(home, "jabbu.db"))).toBe("drifted");
	});

	test("two restores starting in the same second keep both pre-restore generations (r43 F2)", async () => {
		const file = goodBackupThenDrift();
		const now = new Date(2026, 10, 12, 10, 0, 0);
		const run = () => runRestore({ homeDir: home, source: file, yes: true, probeDaemon: noDaemon, now });
		// Both compute their stamp before either takes the lock; the second must still get its own directory.
		const [first, second] = await Promise.all([run(), run()]);
		expect(second.plan.preRestoreDir).not.toBe(first.plan.preRestoreDir);
		expect(markerOf(join(first.plan.preRestoreDir, "jabbu.db"))).toBe("drifted");
		expect(markerOf(join(second.plan.preRestoreDir, "jabbu.db"))).toBe("good");
		expect(markerOf(join(home, "jabbu.db"))).toBe("good");
	});

	test("a backup the current code cannot migrate is refused before any file moves (U2)", async () => {
		seed("drifted");
		const backup = schema8Backup(true);
		const error = await runRestore({ homeDir: home, source: backup, yes: true, probeDaemon: noDaemon }).catch((e) => e);
		expect(error).toBeInstanceOf(RestoreError);
		expect(error.code).toBe("migration_failed");
		expect(error.message).toContain("cannot open the backup");
		expect(markerOf(join(home, "jabbu.db"))).toBe("drifted");
		expect(
			existsSync(join(home, "backups"))
				? readdirSync(join(home, "backups")).some((n) => n.startsWith("pre-restore"))
				: false,
		).toBe(false);
		expect(readdirSync(home).filter((n) => n.includes(".tmp"))).toEqual([]);
	});

	test("an old-schema backup that migrates cleanly restores, keeping the backup's version (U2)", async () => {
		seed("drifted");
		const backup = schema8Backup(false);
		const result = await runRestore({ homeDir: home, source: backup, yes: true, probeDaemon: noDaemon });
		expect(result.applied).toBe(true);
		const db = new Database(join(home, "jabbu.db"), { readonly: true });
		try {
			// The install copy is not migrated in place: a rollback restore must hand old code a ledger at the
			// backup's own version (U1), so the check runs on a throwaway copy and the installed ledger stays at 8.
			expect(readSchemaVersion(db)).toBe(8);
		} finally {
			db.close();
		}
		const store = openStore({
			path: join(home, "jabbu.db"),
			clock: { now: () => 1_700_000_000_000 },
			timezone: "Asia/Seoul",
			redact: (text: string) => text,
		});
		try {
			// The next daemon start migrates it: the old lane origin is renamed and the stamp reaches current.
			expect(store.getOrigin(NEW_LANE)?.epoch).toBe(1);
			expect(store.getOrigin(OLD_LANE)).toBeUndefined();
		} finally {
			store.close();
		}
		const reopened = new Database(join(home, "jabbu.db"), { readonly: true });
		try {
			expect(readSchemaVersion(reopened)).toBe(SCHEMA_VERSION);
		} finally {
			reopened.close();
		}
		expect(markerOf(join(result.plan.preRestoreDir, "jabbu.db"))).toBe("drifted");
	});

	test("restores into a home that has no ledger yet", async () => {
		seed("good");
		const { file } = runBackup({ homeDir: home });
		rmSync(join(home, "jabbu.db"));
		rmSync(join(home, "jabbu.db-wal"), { force: true });
		rmSync(join(home, "jabbu.db-shm"), { force: true });
		mkdirSync(join(home, "backups"), { recursive: true });
		const result = await runRestore({ homeDir: home, source: file, yes: true, probeDaemon: noDaemon });
		expect(result.plan.moves).toEqual([]);
		expect(markerOf(join(home, "jabbu.db"))).toBe("good");
	});
});

describe("verifyRestoreCopy scratch location and disk-full reporting (F6)", () => {
	test("the migration check scratches next to the install copy, not in os.tmpdir()", () => {
		seed("good");
		const copy = join(home, "jabbu.db.copy");
		copyFileSync(join(home, "jabbu.db"), copy);
		const saved = process.env.TMPDIR;
		process.env.TMPDIR = join(home, "no-such-tmpdir");
		try {
			verifyRestoreCopy(copy, "Asia/Seoul");
		} finally {
			if (saved === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = saved;
		}
	});

	test("a disk-full migration check reports disk_full, not migration_failed", () => {
		const full = migrationCheckError(Object.assign(new Error("No space left on device"), { code: "ENOSPC" }));
		expect(full.code).toBe("disk_full");
		expect(full.message).toContain("disk space");
		expect(migrationCheckError(new Error("boom")).code).toBe("migration_failed");
	});

	test("a disk-full install copy reports disk_full, not restore_failed (r31 F6)", () => {
		const full = installError(Object.assign(new Error("No space left on device"), { code: "ENOSPC" }), "");
		expect(full.code).toBe("disk_full");
		expect(full.message).toContain("disk space");
		expect(installError(new Error("boom"), "").code).toBe("restore_failed");
		// The rollback suffix still rides along, and a RestoreError keeps its own code.
		expect(
			installError(
				Object.assign(new Error("No space left on device"), { code: "ENOSPC" }),
				"; rollback also failed: jabbu.db: boom",
			).message,
		).toContain("rollback also failed");
		expect(installError(new RestoreError("migration_failed", "x"), "; rollback also failed: y").code).toBe(
			"migration_failed",
		);
	});
});

describe("jabbu-pocket restore (CLI)", () => {
	test("exit codes: 2 without a path, 3 without --yes, 0 with --yes", async () => {
		const file = goodBackupThenDrift();
		expect(await restoreCommand([], home)).toBe(2);
		expect(await restoreCommand([file], home)).toBe(3);
		expect(markerOf(join(home, "jabbu.db"))).toBe("drifted");
		expect(await restoreCommand([file, "--yes"], home)).toBe(0);
		expect(markerOf(join(home, "jabbu.db"))).toBe("good");
	});
});
