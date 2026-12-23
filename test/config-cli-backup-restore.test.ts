import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restoreLedgerForRollback } from "../src/ops/apply-rollback-db";
import { runBackup } from "../src/ops/backup";
import { linkFile } from "../src/ops/backup-files";
import { runRestore } from "../src/ops/restore";
import { openStore } from "../src/store/db";
import { runCliCaptured } from "./helpers/cli-captured";

let home: string;
const cleanup: string[] = [];

/** A temp directory on another filesystem than `home` where this machine has one (`/dev/shm` beside a disk). */
function otherDisk(): string {
	const dev = statSync(home).dev;
	const root = ["/dev/shm", "/var/tmp", "/tmp"].find((dir) => existsSync(dir) && statSync(dir).dev !== dev) ?? tmpdir();
	const dir = mkdtempSync(join(root, "jabbu-ccb-disk-"));
	cleanup.push(dir);
	return dir;
}

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-ccb-restore-"));
	cleanup.push(home);
	chmodSync(home, 0o700);
	openStore({ path: join(home, "jabbu.db"), clock: { now: () => 1 }, redact: (text) => text }).close();
	const db = new Database(join(home, "jabbu.db"));
	db.run("CREATE TABLE mark AS SELECT 'backed up' AS k");
	db.close();
});
afterEach(() => {
	for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const noDaemon = () => Promise.reject(new Error("nothing listens"));
const setMark = (path: string, mark: string) => {
	const db = new Database(path);
	db.run("UPDATE mark SET k = ?", [mark]);
	db.close();
};
const markOf = (path: string): string => {
	const db = new Database(path, { readonly: true });
	try {
		return (db.query("SELECT k FROM mark").get() as { k: string }).k;
	} finally {
		db.close();
	}
};
const leftovers = () => readdirSync(home).filter((name) => name.includes(".restore-"));

describe("restore with backups/ on another disk", () => {
	test("the backup is installed and the old ledger is kept as a full copy", async () => {
		symlinkSync(otherDisk(), join(home, "backups"));
		const backup = runBackup({ homeDir: home });
		setMark(join(home, "jabbu.db"), "newer");
		chmodSync(join(home, "jabbu.db"), 0o600);
		const result = await runRestore({ homeDir: home, source: backup.file, yes: true, probeDaemon: noDaemon });
		expect(result.applied).toBe(true);
		expect(markOf(join(home, "jabbu.db"))).toBe("backed up");
		const old = join(result.plan.preRestoreDir, "jabbu.db");
		expect(markOf(old)).toBe("newer");
		expect(statSync(old).mode & 0o777).toBe(0o600);
		expect(leftovers()).toEqual([]);
	});

	test("a failed install puts the old ledger and its sidecars back", async () => {
		symlinkSync(otherDisk(), join(home, "backups"));
		const backup = runBackup({ homeDir: home });
		const live = join(home, "jabbu.db");
		setMark(live, "newer");
		writeFileSync(`${live}-wal`, "");
		const before = readFileSync(live);
		const failInstall = (from: string, to: string) => {
			if (to === live && from.includes(".restore-")) throw new Error("disk full");
			renameSync(from, to);
		};
		await expect(
			runRestore({ homeDir: home, source: backup.file, yes: true, probeDaemon: noDaemon, rename: failInstall }),
		).rejects.toThrow("disk full");
		expect(readFileSync(live).equals(before)).toBe(true);
		expect(existsSync(`${live}-wal`)).toBe(true);
		expect(leftovers()).toEqual([]);
		expect(readdirSync(join(home, "backups")).filter((name) => name.startsWith("pre-restore-"))).toEqual([]);
	});

	test("a copy never overwrites a file already parked there", () => {
		const to = join(otherDisk(), "jabbu.db");
		writeFileSync(to, "parked before");
		expect(() => linkFile(join(home, "jabbu.db"), to)).toThrow("EEXIST");
		expect(readFileSync(to, "utf8")).toBe("parked before");
	});

	test("on one disk the old ledger is still the same file, not a copy", async () => {
		const backup = runBackup({ homeDir: home });
		const inode = statSync(join(home, "jabbu.db")).ino;
		const { plan } = await runRestore({ homeDir: home, source: backup.file, yes: true, probeDaemon: noDaemon });
		expect(statSync(join(plan.preRestoreDir, "jabbu.db")).ino).toBe(inode);
	});
});

describe("an absolute source through `link/..`", () => {
	test("the file the path opens is restored, not the one its text folds to", async () => {
		const backup = runBackup({ homeDir: home });
		const far = join(home, "far");
		mkdirSync(join(far, "sub"), { recursive: true });
		symlinkSync(join(far, "sub"), join(home, "link"));
		copyFileSync(backup.file, join(far, "x.db"));
		copyFileSync(backup.file, join(home, "x.db"));
		setMark(join(far, "x.db"), "opened");
		setMark(join(home, "x.db"), "folded");
		for (const dir of [far, home]) for (const ext of ["-wal", "-shm"]) rmSync(join(dir, `x.db${ext}`), { force: true });
		const source = `${home}/link/../x.db`;
		const { plan } = await runRestore({ homeDir: home, source, yes: true, probeDaemon: noDaemon });
		expect(plan.source).toBe(source);
		expect(markOf(join(home, "jabbu.db"))).toBe("opened");
	});

	test("its checks look at that file too: found without a twin, refused when its real file has a -wal", async () => {
		const backup = runBackup({ homeDir: home });
		const far = join(home, "far");
		mkdirSync(join(far, "sub"), { recursive: true });
		symlinkSync(join(far, "sub"), join(home, "link"));
		copyFileSync(backup.file, join(far, "real.db"));
		symlinkSync("real.db", join(far, "x.db"));
		const plan = () => runRestore({ homeDir: home, source: `${home}/link/../x.db`, yes: false, probeDaemon: noDaemon });
		expect((await plan()).applied).toBe(false);
		copyFileSync(backup.file, join(home, "x.db"));
		writeFileSync(join(far, "real.db-wal"), "uncheckpointed");
		await expect(plan()).rejects.toThrow("-wal");
	});
});

describe("paths in what the owner reads or pastes", () => {
	test("restore escapes control characters in its plan and its result", async () => {
		const backup = runBackup({ homeDir: home });
		const odd = join(home, "odd\u001b[31m\nrestore_done.db");
		copyFileSync(backup.file, odd);
		const env = { ...process.env, JABBU_HOME: home };
		const plan = await runCliCaptured(["restore", odd], env);
		expect(plan.code).toBe(3);
		const done = await runCliCaptured(["restore", odd, "--yes"], env);
		expect(done.code).toBe(0);
		for (const { stdout } of [plan, done]) {
			expect(stdout).not.toContain("\u001b");
			expect(stdout.trimEnd().split("\n")).toHaveLength(1);
		}
	});

	test("the manual restore command after a code rollback reaches the shell as one path", async () => {
		const db = new Database(join(home, "jabbu.db"));
		db.run("PRAGMA user_version = 999999");
		db.close();
		mkdirSync(join(home, "repo", "src", "store"), { recursive: true });
		writeFileSync(join(home, "repo", "src", "store", "schema-version.ts"), "export const SCHEMA_VERSION = 1;\n");
		const commandFor = async (file: string): Promise<string> => {
			const { ok, detail } = await restoreLedgerForRollback(
				{ run: () => Promise.reject(new Error("not reached")) },
				{ homeDir: home, repoDir: join(home, "repo"), unit: "jabbu" },
				file,
			);
			expect(ok).toBe(false);
			return detail.slice(detail.indexOf("jabbu-pocket restore "));
		};
		const file = join(home, "my bot's backups", "jabbu-20261201-040000.db");
		const pasted = (await commandFor(file)).replace("jabbu-pocket restore", "printf '%s\\n'");
		expect(Bun.spawnSync(["sh", "-c", pasted]).stdout.toString()).toBe(`${file}\n`);
		expect(await commandFor("/srv/b/jabbu-20261201-040000.db")).toBe(
			"jabbu-pocket restore /srv/b/jabbu-20261201-040000.db",
		);
	});
});
