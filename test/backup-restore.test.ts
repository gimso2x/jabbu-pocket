import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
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
import { acquireLock } from "../src/lock";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { readStamp, runBackup, STAMP_FILE } from "../src/ops/backup";
import { reapStaleBackupTmps } from "../src/ops/backup-reap";
import { startBootBackup } from "../src/ops/boot-backup";
import { collectGates } from "../src/ops/gates";
import { OFFSITE_STAMP_FILE, OffsiteError, runOffsite } from "../src/ops/offsite";
import { RestoreError, runRestore } from "../src/ops/restore";
import { installError, migrationCheckError, verifyRestoreCopy } from "../src/ops/restore-verify";
import { openStore } from "../src/store/db";
import { readSchemaVersion, SCHEMA_VERSION } from "../src/store/schema-version";
import { dailyBackupNames, seedDb } from "./helpers/backup-fixtures";
import { runBounded } from "./helpers/bounded-child";

describe("backup-qa-i-low", () => {
	let home: string;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-backup-qa-i-"));
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	describe("backup (qa-i low)", () => {
		test("a FIFO in the place of the stamp reads as no stamp instead of blocking", async () => {
			mkdirSync(join(home, "backups"));
			expect(Bun.spawnSync(["mkfifo", join(home, "backups", STAMP_FILE)]).exitCode).toBe(0);
			const backupModule = join(import.meta.dir, "..", "src", "ops", "backup");
			const result = await runBounded(
				`const { readStamp } = await import(${JSON.stringify(backupModule)});
			 console.log(String(readStamp(${JSON.stringify(join(home, "backups"))})));`,
			);
			expect(result.timedOut).toBe(false);
			expect(result.stdout.trim()).toBe("undefined");
		});

		test("a failed stamp write leaves no database copy behind", () => {
			seedDb(home);
			mkdirSync(join(home, "backups", STAMP_FILE), { recursive: true });
			expect(() => runBackup({ homeDir: home, now: new Date(2026, 9, 23, 4, 30, 0) })).toThrow();
			expect(dailyBackupNames(home)).toEqual([]);
		});

		test("a source link into another plain source is refused, not archived under two names", () => {
			seedDb(home);
			mkdirSync(join(home, "workspace"));
			writeFileSync(join(home, "workspace", "note.md"), "x\n");
			symlinkSync(join(home, "workspace"), join(home, "sessions"));
			expect(() => runBackup({ homeDir: home, now: new Date(2026, 9, 23, 4, 30, 0) })).toThrow(/overlapping/);
			expect(dailyBackupNames(home)).toEqual([]);
		});
	});
});

describe("backup-reap", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-reap-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	const age = (path: string, hours: number): void => {
		const past = new Date(Date.now() - hours * 60 * 60 * 1000);
		utimesSync(path, past, past);
	};

	describe("reapStaleBackupTmps", () => {
		test("removes stale migration-check scratch dirs and keeps young ones (r43 F7)", () => {
			const staleApply = join(dir, "jabbu-apply-schema-ABCDEF");
			const staleRestore = join(dir, "jabbu-restore-migrate-abcdef");
			const young = join(dir, "jabbu-apply-schema-123456");
			const lookalike = join(dir, "jabbu-apply-schema-");
			for (const d of [staleApply, staleRestore, young, lookalike]) mkdirSync(d);
			writeFileSync(join(staleApply, "jabbu.db"), "ledger-bytes");
			writeFileSync(join(staleRestore, "jabbu.db"), "ledger-bytes");
			age(staleApply, 2);
			age(staleRestore, 2);
			const removed = reapStaleBackupTmps(dir);
			expect(removed.sort()).toEqual([staleApply, staleRestore].sort());
			expect(existsSync(staleApply)).toBe(false);
			expect(existsSync(staleRestore)).toBe(false);
			expect(existsSync(young)).toBe(true);
			expect(existsSync(lookalike)).toBe(true);
		});

		test("still removes stale backup tmps (r34 F7)", () => {
			const tmp = join(dir, "jabbu-20261111-043000.db.tmp-12345678-1234-1234-1234-123456789012");
			writeFileSync(tmp, "partial");
			age(tmp, 2);
			expect(reapStaleBackupTmps(dir)).toEqual([tmp]);
			expect(existsSync(tmp)).toBe(false);
		});

		test("removes stale restore tmps and their sidecars, keeps young ones and look-alikes (r57 F1)", () => {
			const uuid = "12345678-1234-1234-1234-123456789012";
			const tmp = join(dir, `jabbu.db.restore-${uuid}.tmp`);
			const sidecars = [`${tmp}-wal`, `${tmp}-shm`, `${tmp}-journal`];
			const young = join(dir, "jabbu.db.restore-87654321-4321-4321-4321-210987654321.tmp");
			const lookalike = join(dir, "jabbu.db.restore-not-a-uuid.tmp");
			for (const path of [tmp, ...sidecars, young, lookalike]) writeFileSync(path, "partial");
			for (const path of [tmp, ...sidecars]) age(path, 2);
			expect(reapStaleBackupTmps(dir).sort()).toEqual([tmp, ...sidecars].sort());
			for (const path of [tmp, ...sidecars]) expect(existsSync(path)).toBe(false);
			expect(existsSync(young)).toBe(true);
			expect(existsSync(lookalike)).toBe(true);
		});
	});
});

describe("boot-backup", () => {
	let home: string;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-boot-backup-"));
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	describe("startBootBackup", () => {
		test("runs the backup in a worker and resolves with its result", async () => {
			new Database(join(home, "jabbu.db")).close();
			const result = await startBootBackup({ homeDir: home }, new Date()).done;
			expect(result.file).toContain("backups");
			expect(readStamp(join(home, "backups"))).toBeDefined();
		});

		test("a failing backup rejects instead of hanging", async () => {
			// No jabbu.db at all: runBackup throws db_missing inside the worker.
			await expect(startBootBackup({ homeDir: home }, new Date()).done).rejects.toThrow("db_missing");
		});

		test("a stop before the worker starts rejects instead of hanging (Bun exits such a worker with code 0)", async () => {
			new Database(join(home, "jabbu.db")).close();
			const handle = startBootBackup({ homeDir: home }, new Date());
			handle.terminate();
			await expect(handle.done).rejects.toThrow("boot backup stopped");
		});
	});
});

describe("offsite", () => {
	let home: string;
	let remote: string;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-offsite-"));
		remote = join(mkdtempSync(join(tmpdir(), "jabbu-remote-")), "box");
	});
	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
		rmSync(join(remote, ".."), { recursive: true, force: true });
	});

	const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
	const DB = "jabbu-20261030-043000.db";
	const BUNDLE = "jabbu-bundle-20261030-043000.tar.gz";

	function seedLocal(opts: { stamp?: boolean } = {}): void {
		const dir = join(home, "backups");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, DB), "db-bytes");
		writeFileSync(join(dir, BUNDLE), "bundle-bytes");
		// an older pair that must not be the one sent
		writeFileSync(join(dir, "jabbu-20261029-043000.db"), "old-db");
		if (opts.stamp !== false) {
			writeFileSync(
				join(dir, STAMP_FILE),
				`ts=2026-10-30T04:30:00.000Z file=${DB} bytes=8 sha256=${sha("db-bytes")} integrity=ok check=quick_check bundle=${BUNDLE} bundle_bytes=12 bundle_sha256=${sha("bundle-bytes")}\n`,
			);
		}
	}

	interface Fake {
		run: ProcessRunner;
		calls: string[][];
		/** Mutates what lands on the "remote" after a copy (corruption). */
		corrupt: boolean;
		failCopy: boolean;
		/** Makes the remote `ls -1` / `rm -f` of the retention pass fail. */
		failLs: boolean;
		failRm: boolean;
		/** Makes the remote `mv` of a `.part` fail. */
		failMv: boolean;
	}

	/** A remote host simulated on the local disk: the ssh command strings are interpreted, scp copies the file. */
	function fakeRemote(): Fake {
		const fake: Fake = {
			calls: [],
			corrupt: false,
			failCopy: false,
			failLs: false,
			failRm: false,
			failMv: false,
			run: async () => ({ code: 1, stdout: "", timedOut: false }),
		};
		const ok = (stdout = "") => ({ code: 0, stdout, timedOut: false });
		fake.run = async (cmd) => {
			fake.calls.push(cmd);
			if (cmd[0] === "scp") {
				if (fake.failCopy) return { code: 1, stdout: "Permission denied", timedOut: false };
				const dest = (cmd.at(-1) as string).replace(/^[^:]+:/, "");
				mkdirSync(join(dest, ".."), { recursive: true });
				copyFileSync(cmd.at(-2) as string, dest);
				if (fake.corrupt) writeFileSync(dest, "tampered");
				return ok();
			}
			const command = cmd.at(-1) as string;
			const words = command.split(" ");
			if (command.startsWith("mkdir -p -m 700 ")) {
				mkdirSync(words.at(-1) as string, { recursive: true });
				return ok();
			}
			if (command.startsWith("sha256sum -- ")) {
				const path = words.at(-1) as string;
				if (!existsSync(path)) return { code: 1, stdout: "", timedOut: false };
				return ok(`${sha(readFileSync(path))}  ${path}\n`);
			}
			if (command.startsWith("mv -f -- ")) {
				if (fake.failMv) return { code: 1, stdout: "Permission denied", timedOut: false };
				const [from, to] = words.slice(-2) as [string, string];
				copyFileSync(from, to);
				rmSync(from);
				return ok();
			}
			if (command.startsWith("rm -f -- ")) {
				if (fake.failRm) return { code: 1, stdout: "Permission denied", timedOut: false };
				for (const path of words.slice(3)) rmSync(path, { force: true });
				return ok();
			}
			if (command.startsWith("ls -1 -- ")) {
				if (fake.failLs) return { code: 1, stdout: "No such file or directory", timedOut: false };
				return ok(`${readdirSync(words.at(-1) as string).join("\n")}\n`);
			}
			return { code: 127, stdout: `unexpected: ${command}`, timedOut: false };
		};
		return fake;
	}

	describe("runOffsite", () => {
		test("sends the newest snapshot and bundle, renames only after the remote sha matches, stamps last", async () => {
			seedLocal();
			const fake = fakeRemote();
			const result = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
			});

			expect(result.files.map((f) => [f.name, f.status])).toEqual([
				[DB, "uploaded"],
				[BUNDLE, "uploaded"],
			]);
			expect(readFileSync(join(remote, DB), "utf8")).toBe("db-bytes");
			expect(readFileSync(join(remote, BUNDLE), "utf8")).toBe("bundle-bytes");
			expect(readdirSync(remote).sort()).toEqual([DB, BUNDLE]);
			// every ssh/scp step is key-only, and scp is batch + preserve
			for (const cmd of fake.calls) expect(cmd.join(" ")).toContain("BatchMode=yes");
			const scp = fake.calls.find((cmd) => cmd[0] === "scp") as string[];
			expect(scp.slice(1, 3)).toEqual(["-B", "-p"]);
			expect(fake.calls.find((cmd) => cmd.at(-1)?.startsWith("mkdir"))?.at(-1)).toBe(`mkdir -p -m 700 ${remote}`);

			const stamp = readStamp(join(home, "backups"), OFFSITE_STAMP_FILE);
			expect(stamp).toMatchObject({
				file: DB,
				sha256: sha("db-bytes"),
				bundle: BUNDLE,
				bundleSha256: sha("bundle-bytes"),
			});
			expect(readFileSync(join(home, "backups", OFFSITE_STAMP_FILE), "utf8")).toContain("ssh=box");
		});

		test("a db newer than the stamp ships alone, not paired with the stale bundle (r43 F6)", async () => {
			seedLocal();
			// An apply pre-restart backup wrote a newer snapshot with skipBundle: no bundle, stamp still names the old pair.
			const newer = "jabbu-20261031-043000.db";
			writeFileSync(join(home, "backups", newer), "newer-db");
			const fake = fakeRemote();
			const result = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
			});
			expect(result.files.map((f) => f.name)).toEqual([newer]);
			expect(readdirSync(remote).sort()).toEqual([newer]);
			const stamp = readStamp(join(home, "backups"), OFFSITE_STAMP_FILE);
			expect(stamp?.file).toBe(newer);
			expect(stamp?.bundle).toBeUndefined();
		});

		test("(r55 F1) a stamp naming an older pair does not drop the newest db's own bundle", async () => {
			seedLocal();
			// A newer run finished after the stamp was written, with its own bundle next to its db.
			const newerDb = "jabbu-20261031-043000.db";
			const newerBundle = "jabbu-bundle-20261031-043000.tar.gz";
			writeFileSync(join(home, "backups", newerDb), "newer-db");
			writeFileSync(join(home, "backups", newerBundle), "newer-bundle");
			const fake = fakeRemote();
			const result = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
			});
			expect(result.files.map((f) => f.name)).toEqual([newerDb, newerBundle]);
			expect(readdirSync(remote).sort()).toEqual([newerBundle, newerDb].sort());
			const stamp = readStamp(join(home, "backups"), OFFSITE_STAMP_FILE);
			expect(stamp?.file).toBe(newerDb);
			expect(stamp?.bundle).toBe(newerBundle);
		});

		test("(r55 F1) without a stamp a db newer than the newest bundle ships alone, not with the stale bundle", async () => {
			seedLocal({ stamp: false });
			// An apply `skipBundle` backup wrote a newer db; the only bundle around is the older generation's.
			const newer = "jabbu-20261031-043000.db";
			writeFileSync(join(home, "backups", newer), "newer-db");
			const fake = fakeRemote();
			const result = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
			});
			expect(result.files.map((f) => f.name)).toEqual([newer]);
			expect(readdirSync(remote).sort()).toEqual([newer]);
		});

		test("a remote sha that differs never renames, removes the .part and leaves no stamp", async () => {
			seedLocal();
			const fake = fakeRemote();
			fake.corrupt = true;
			const error = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
			}).catch((e: unknown) => e);
			expect(error).toBeInstanceOf(OffsiteError);
			expect((error as OffsiteError).code).toBe("sha_mismatch");
			expect(readdirSync(remote)).toEqual([]);
			expect(existsSync(join(home, "backups", OFFSITE_STAMP_FILE))).toBe(false);
		});

		test("a local db that drifted from its stamp fails instead of reporting present (r57 F2)", async () => {
			seedLocal();
			// The remote already holds the stamped (old) bytes, so the old stamp-trusting code reported `present`.
			mkdirSync(remote, { recursive: true });
			writeFileSync(join(remote, DB), "db-bytes");
			writeFileSync(join(remote, BUNDLE), "bundle-bytes");
			writeFileSync(join(home, "backups", DB), "drifted-db-bytes");
			const fake = fakeRemote();
			const error = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
			}).catch((e: unknown) => e);
			expect(error).toBeInstanceOf(OffsiteError);
			expect((error as OffsiteError).code).toBe("local_drift");
			expect(existsSync(join(home, "backups", OFFSITE_STAMP_FILE))).toBe(false);
			expect(readFileSync(join(remote, DB), "utf8")).toBe("db-bytes");
		});

		test("a drifted local db with nothing remote fails as local drift, not sha_mismatch (r57 F2)", async () => {
			seedLocal();
			writeFileSync(join(home, "backups", DB), "drifted-db-bytes");
			const fake = fakeRemote();
			const error = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
			}).catch((e: unknown) => e);
			expect(error).toBeInstanceOf(OffsiteError);
			expect((error as OffsiteError).code).toBe("local_drift");
			expect(fake.calls.some((cmd) => cmd[0] === "scp")).toBe(false);
			expect(existsSync(join(home, "backups", OFFSITE_STAMP_FILE))).toBe(false);
		});

		test("a failed remote rename removes the .part instead of leaving it (r57 F3)", async () => {
			seedLocal();
			const fake = fakeRemote();
			fake.failMv = true;
			const error = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
			}).catch((e: unknown) => e);
			expect(error).toBeInstanceOf(OffsiteError);
			expect((error as OffsiteError).code).toBe("ssh_failed");
			expect(readdirSync(remote)).toEqual([]);
			expect(existsSync(join(home, "backups", OFFSITE_STAMP_FILE))).toBe(false);
		});

		test("a failed copy leaves the previous stamp untouched", async () => {
			seedLocal();
			const fake = fakeRemote();
			await runOffsite({ homeDir: home, target: { ssh: "box", remoteDir: remote }, run: fake.run, env: {} });
			const before = readFileSync(join(home, "backups", OFFSITE_STAMP_FILE), "utf8");
			writeFileSync(join(home, "backups", "jabbu-20261031-043000.db"), "newer");
			fake.failCopy = true;
			const error = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
			}).catch((e: unknown) => e);
			expect((error as OffsiteError).code).toBe("copy_failed");
			expect(readFileSync(join(home, "backups", OFFSITE_STAMP_FILE), "utf8")).toBe(before);
		});

		test("a rerun with the same bytes already there uploads nothing", async () => {
			seedLocal();
			const fake = fakeRemote();
			await runOffsite({ homeDir: home, target: { ssh: "box", remoteDir: remote }, run: fake.run, env: {} });
			fake.calls.length = 0;
			const again = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
			});
			expect(again.files.map((f) => f.status)).toEqual(["present", "present"]);
			expect(fake.calls.some((cmd) => cmd[0] === "scp")).toBe(false);
		});

		test("a no-op rerun keeps the offsite stamp at the content's age, not the run date (r31 F5)", async () => {
			seedLocal();
			const fake = fakeRemote();
			await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
				now: new Date("2026-11-05T00:00:00.000Z"),
			});
			// The local stamp dates the content 2026-10-30: the offsite stamp carries that date, not the run date.
			expect(readStamp(join(home, "backups"), OFFSITE_STAMP_FILE)?.ts.toISOString()).toBe("2026-10-30T04:30:00.000Z");
			fake.calls.length = 0;
			const again = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
				now: new Date("2026-11-06T00:00:00.000Z"),
			});
			expect(again.files.map((f) => f.status)).toEqual(["present", "present"]);
			expect(fake.calls.some((cmd) => cmd[0] === "scp")).toBe(false);
			expect(readStamp(join(home, "backups"), OFFSITE_STAMP_FILE)?.ts.toISOString()).toBe("2026-10-30T04:30:00.000Z");
		});

		test("without a local stamp the offsite stamp is dated at the db file's mtime (r31 F5)", async () => {
			seedLocal({ stamp: false });
			const fake = fakeRemote();
			const mtime = statSync(join(home, "backups", DB)).mtime;
			await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
				now: new Date("2026-11-06T00:00:00.000Z"),
			});
			expect(readStamp(join(home, "backups"), OFFSITE_STAMP_FILE)?.ts.getTime()).toBe(mtime.getTime());
		});

		test("without a backup stamp the local sha is computed from the file", async () => {
			seedLocal({ stamp: false });
			const fake = fakeRemote();
			const result = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
			});
			expect(result.files[0]?.sha256).toBe(sha("db-bytes"));
		});

		test("retention removes only strict daily names beyond keep; part files, manual copies and strangers stay", async () => {
			seedLocal();
			mkdirSync(remote, { recursive: true });
			const daily = ["20261001", "20261002", "20261003"].map((d) => `jabbu-${d}-043000.db`);
			const bundles = ["20261001", "20261002"].map((d) => `jabbu-bundle-${d}-043000.tar.gz`);
			const keepers = [
				"jabbu-pre-upgrade-20261001.db",
				"jabbu-20261001-043000.db.part",
				"notes.txt",
				"jabbu-20261001-043000.db.bak",
				"last-backup.ok",
			];
			for (const name of [...daily, ...bundles, ...keepers]) writeFileSync(join(remote, name), name);
			const fake = fakeRemote();
			const result = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote, keep: 2 },
				run: fake.run,
				env: {},
			});
			// keep=2 per kind: the new snapshot + the newest old one; the new bundle + the newest old one
			expect(result.removed.sort()).toEqual(
				["jabbu-20261001-043000.db", "jabbu-20261002-043000.db", "jabbu-bundle-20261001-043000.tar.gz"].sort(),
			);
			const left = readdirSync(remote);
			for (const name of keepers) expect(left).toContain(name);
			expect(left).toContain(DB);
			expect(left).toContain(BUNDLE);
			expect(left).toContain("jabbu-20261003-043000.db");
		});

		test("retention counts days: every file of the uploaded day, the latest of each other day, nothing past keep days", async () => {
			seedLocal();
			mkdirSync(remote, { recursive: true });
			const stamps = [
				"20261030-010000",
				"20261030-020000",
				"20261029-010000",
				"20261029-230000",
				"20261028-120000",
				"20261027-120000",
			];
			for (const stamp of stamps) {
				writeFileSync(join(remote, `jabbu-${stamp}.db`), stamp);
				writeFileSync(join(remote, `jabbu-bundle-${stamp}.tar.gz`), stamp);
			}
			writeFileSync(join(remote, "jabbu-pre-upgrade-20261001.db"), "manual");
			const fake = fakeRemote();
			const result = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote, keep: 3 },
				run: fake.run,
				env: {},
			});
			// keep=3 days: the uploaded day (all of it) + 10-29 (its latest) + 10-28; 10-27 is past the window.
			expect(result.removed).toEqual([
				"jabbu-20261029-010000.db",
				"jabbu-20261027-120000.db",
				"jabbu-bundle-20261029-010000.tar.gz",
				"jabbu-bundle-20261027-120000.tar.gz",
			]);
			const survivors = ["20261028-120000", "20261029-230000", "20261030-010000", "20261030-020000", "20261030-043000"];
			const left = readdirSync(remote).sort();
			expect(left.filter((name) => /^jabbu-\d{8}-\d{6}\.db$/.test(name))).toEqual(
				survivors.map((s) => `jabbu-${s}.db`),
			);
			expect(left.filter((name) => name.startsWith("jabbu-bundle-"))).toEqual(
				survivors.map((s) => `jabbu-bundle-${s}.tar.gz`),
			);
			expect(left).toContain("jabbu-pre-upgrade-20261001.db");
		});

		test("(r55 F5) a failed remote retention list is reported, not hidden behind removed=0", async () => {
			seedLocal();
			const fake = fakeRemote();
			fake.failLs = true;
			const result = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
			});
			expect(result.files.map((f) => f.name)).toEqual([DB, BUNDLE]);
			expect(result.removed).toEqual([]);
			expect(result.retentionWarning).toContain("retention list failed");
			expect(existsSync(join(home, "backups", OFFSITE_STAMP_FILE))).toBe(true);
		});

		test("(r55 F5) a failed remote retention remove is reported and nothing is claimed removed", async () => {
			seedLocal();
			mkdirSync(remote, { recursive: true });
			for (const name of [
				"jabbu-20261001-043000.db",
				"jabbu-20261002-043000.db",
				"jabbu-bundle-20261001-043000.tar.gz",
			])
				writeFileSync(join(remote, name), name);
			const fake = fakeRemote();
			fake.failRm = true;
			const result = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote, keep: 2 },
				run: fake.run,
				env: {},
			});
			expect(result.removed).toEqual([]);
			expect(result.retentionWarning).toContain("retention remove failed");
			expect(readdirSync(remote)).toContain("jabbu-20261001-043000.db");
			expect(existsSync(join(home, "backups", OFFSITE_STAMP_FILE))).toBe(true);
		});

		test("no local snapshot is an error, and a hostile ssh/remoteDir never reaches a process", async () => {
			const fake = fakeRemote();
			const none = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: remote },
				run: fake.run,
				env: {},
			}).catch((e: unknown) => e);
			expect((none as OffsiteError).code).toBe("no_local_backup");
			seedLocal();
			for (const target of [
				{ ssh: "-oProxyCommand=evil", remoteDir: remote },
				{ ssh: "box", remoteDir: "/srv/x; rm -rf ~" },
			]) {
				const error = await runOffsite({ homeDir: home, target, run: fake.run, env: {} }).catch((e: unknown) => e);
				expect((error as OffsiteError).code).toBe("not_configured");
			}
			expect(fake.calls).toEqual([]);
		});

		test("remoteDir is judged like config: `a..b` is a plain name, a `..` segment is refused, `//` collapses (J-이관1)", async () => {
			seedLocal();
			const fake = fakeRemote();
			await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: `${remote}//a..b/` },
				run: fake.run,
				env: {},
			});
			expect(existsSync(join(remote, "a..b", DB))).toBe(true);
			expect(fake.calls.flat().some((arg) => arg.includes("//"))).toBe(false);
			const error = await runOffsite({
				homeDir: home,
				target: { ssh: "box", remoteDir: `${remote}/../x` },
				run: fake.run,
				env: {},
			}).catch((e: unknown) => e);
			expect((error as OffsiteError).code).toBe("not_configured");
		});

		test("an ssh that cannot connect fails before anything is copied", async () => {
			seedLocal();
			const run: ProcessRunner = async () => ({ code: 255, stdout: "Permission denied (publickey)", timedOut: false });
			const error = await runOffsite({ homeDir: home, target: { ssh: "box", remoteDir: remote }, run, env: {} }).catch(
				(e: unknown) => e,
			);
			expect((error as OffsiteError).code).toBe("ssh_failed");
			expect(existsSync(join(home, "backups", OFFSITE_STAMP_FILE))).toBe(false);
		});

		test("the failure reason is ssh's stderr when stdout is empty", async () => {
			seedLocal();
			const stderr = "ssh: connect to host x port 22: Connection refused";
			const run: ProcessRunner = async () => ({ code: 255, stdout: "", stderr: `${stderr}\n`, timedOut: false });
			const error = await runOffsite({ homeDir: home, target: { ssh: "x", remoteDir: remote }, run, env: {} }).catch(
				(e: unknown) => e,
			);
			expect((error as OffsiteError).code).toBe("ssh_failed");
			expect((error as OffsiteError).message).toContain(stderr);
		});
	});

	describe("offsite_age gate", () => {
		const now = Date.UTC(2026, 9, 30, 12);
		const find = (offsiteConfigured: boolean) =>
			collectGates({ homeDir: home, now, offsiteConfigured }).find((g) => g.name === "offsite_age");

		function stampAge(ms: number): void {
			mkdirSync(join(home, "backups"), { recursive: true });
			writeFileSync(
				join(home, "backups", OFFSITE_STAMP_FILE),
				`ts=${new Date(now - ms).toISOString()} file=x sha256=y\n`,
			);
		}

		test("does not exist without an offsite config", () => {
			expect(find(false)).toBeUndefined();
			expect(collectGates({ homeDir: home, now }).some((g) => g.name === "offsite_age")).toBe(false);
		});

		test("opens without a stamp and past 36h, closed inside", () => {
			expect(find(true)).toMatchObject({ state: "open", detail: "stamp=missing" });
			stampAge(37 * 3_600_000);
			expect(find(true)?.state).toBe("open");
			stampAge(2 * 3_600_000);
			expect(find(true)?.state).toBe("closed");
		});
	});
});

// keeps legacy names: tests schema-9 pre-rename lane key migration during restore
describe("restore", () => {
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
				await expect(
					runRestore({ homeDir: home, source: file, yes: true, probeDaemon: noDaemon }),
				).rejects.toMatchObject({
					code: "daemon_running",
				});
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
			const error = await runRestore({ homeDir: home, source: backup, yes: true, probeDaemon: noDaemon }).catch(
				(e) => e,
			);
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
});
