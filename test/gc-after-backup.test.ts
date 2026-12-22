import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import { APPLY_RECEIPT_KEEP } from "../src/ops/apply-receipts";
import { readStamp, STAMP_FILE } from "../src/ops/backup";
import { dailyBackupNames } from "./helpers/backup-fixtures";
import { CHANNEL, makeHome, OWNER_DM, type TestHome } from "./helpers/bot-home";
import { runCliCaptured } from "./helpers/cli-captured";
import { treeSnapshot } from "./helpers/tree-snapshot";
import { writeExecScript } from "./helpers/write-exec-script";

const MINUTE_MS = 60 * 1000;
const OLD = new Date(Date.now() - 60 * 24 * 60 * MINUTE_MS);
const DM = `discord/dm/${OWNER_DM}`;
const IDLE_THREAD = `discord/ch/${CHANNEL}/t/700000000000000001`;
/** The files an earlier backup left; the names are older than any backup a test run makes. */
const DB_NAME = "jabbu-20260101-043000.db";
const BUNDLE_NAME = "jabbu-bundle-20260101-043000.tar.gz";

describe("jabbu-pocket gc --after-backup", () => {
	let home: TestHome;
	const backups = () => join(home.dir, "backups");
	const sessionOf = (origin: string, epoch: number) => sessionDirFor(join(home.dir, "sessions"), origin, epoch);
	const gc = (...flags: string[]) => runCliCaptured(["gc", ...flags], { JABBU_HOME: home.dir });

	/** Three things gc prunes: a previous epoch, an idle thread (its directory and ledger row) and one receipt too many. */
	beforeEach(() => {
		home = makeHome("jabbu-gc-after-backup-");
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => OLD.getTime() });
		store.ensureOrigin(DM, sessionOf(DM, 1));
		store.newEpoch(DM, sessionOf(DM, 2));
		store.ensureOrigin(IDLE_THREAD, sessionOf(IDLE_THREAD, 1));
		store.close();
		for (const dir of [sessionOf(DM, 1), sessionOf(DM, 2), sessionOf(IDLE_THREAD, 1)]) {
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "session.jsonl"), "{}\n");
			for (const path of [join(dir, "session.jsonl"), dir, dirname(dir)]) utimesSync(path, OLD, OLD);
		}
		mkdirSync(join(home.dir, "logs"));
		for (let n = 0; n <= APPLY_RECEIPT_KEEP; n++)
			writeFileSync(join(home.dir, "logs", `apply-20260101-0000${String(n).padStart(2, "0")}.json`), "{}\n");
		mkdirSync(backups());
	});
	afterEach(() => home.remove());

	/** The state `runBackup` leaves, `ageMinutes` ago (negative: dated in the future); without `bundle`, a home with nothing to bundle. */
	function seedBackup(ageMinutes: number, bundle = true): void {
		writeFileSync(join(backups(), DB_NAME), "db");
		if (bundle) writeFileSync(join(backups(), BUNDLE_NAME), "bundle");
		const ts = new Date(Date.now() - ageMinutes * MINUTE_MS).toISOString();
		const fields = `ts=${ts} file=${DB_NAME} bytes=2 sha256=x integrity=ok check=quick_check`;
		writeFileSync(join(backups(), STAMP_FILE), `${fields}${bundle ? ` bundle=${BUNDLE_NAME}` : ""}\n`);
	}

	/** What gc may prune: the session and receipt trees, and the origins still in the ledger. */
	function prunable() {
		const db = new Database(join(home.dir, "jabbu.db"), { readonly: true, strict: true });
		try {
			return {
				sessions: treeSnapshot(join(home.dir, "sessions")),
				logs: treeSnapshot(join(home.dir, "logs")),
				origins: db.query("SELECT origin_key, epoch FROM origins ORDER BY origin_key").all(),
			};
		} finally {
			db.close();
		}
	}

	function expectPruned(run: { code: number; stdout: string; stderr: string }): void {
		expect(run.code, run.stderr).toBe(0);
		expect(run.stdout).toContain("gc_done removed=1 ");
		expect(existsSync(sessionOf(DM, 1))).toBe(false);
		expect(existsSync(sessionOf(DM, 2))).toBe(true);
		expect(prunable().origins).toEqual([{ origin_key: DM, epoch: 2 }]);
		expect(readdirSync(join(home.dir, "logs"))).toHaveLength(APPLY_RECEIPT_KEEP);
	}

	test.each([
		["with its bundle", true],
		["of a home that had nothing to bundle", false],
	])("a 30-minute-old backup %s is not made again", async (_name, bundle) => {
		seedBackup(30, bundle);
		const before = treeSnapshot(backups());
		expectPruned(await gc("--after-backup"));
		expect(treeSnapshot(backups())).toEqual(before);
	});

	const STALE: [string, () => void][] = [
		["no stamp", () => {}],
		["a 2-hour-old stamp", () => seedBackup(120)],
		["a stamp dated in the future", () => seedBackup(-30)],
		[
			"a fresh stamp whose db file is gone",
			() => {
				seedBackup(30);
				unlinkSync(join(backups(), DB_NAME));
			},
		],
		[
			"a fresh stamp whose bundle is gone",
			() => {
				seedBackup(30);
				unlinkSync(join(backups(), BUNDLE_NAME));
			},
		],
		[
			"a fresh stamp whose db file is a directory",
			() => {
				seedBackup(30);
				unlinkSync(join(backups(), DB_NAME));
				mkdirSync(join(backups(), DB_NAME));
			},
		],
		[
			"a fresh stamp that names no db file",
			() => writeFileSync(join(backups(), STAMP_FILE), `ts=${new Date(Date.now() - 30 * MINUTE_MS).toISOString()}\n`),
		],
	];
	test.each(STALE)("%s: backs up what it is about to prune, then prunes", async (_name, seed) => {
		seed();
		const before = readdirSync(backups());
		expectPruned(await gc("--after-backup"));
		const stamp = readStamp(backups());
		expect(before).not.toContain(stamp?.file as string);
		expect(dailyBackupNames(home.dir)).toContain(stamp?.file as string);
		// The session gc deleted is in the new bundle: the backup ran first.
		const listing = Bun.spawnSync(["tar", "-tzf", join(backups(), stamp?.bundle as string)]).stdout.toString();
		expect(listing).toContain(sessionOf(DM, 1).slice(home.dir.length + 1));
	});

	/** Lays `patch` over the home's config.json. */
	function patchConfig(patch: Record<string, unknown>): void {
		const path = join(home.dir, "config.json");
		writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...patch }), { mode: 0o600 });
	}

	test("a failed backup deletes nothing and fails gc", async () => {
		seedBackup(120);
		patchConfig({ maxBundleBytes: 1 });
		const before = prunable();
		const run = await gc("--after-backup");
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("backup failed: ");
		expect(run.stdout).not.toContain("gc_done");
		expect(prunable()).toEqual(before);
	});

	test("a failed off-site copy of gc's own backup deletes nothing and keeps the backup's exit code", async () => {
		const bin = join(home.dir, "bin");
		mkdirSync(bin);
		for (const name of ["ssh", "scp"]) writeExecScript(bin, name, "#!/bin/sh\nexit 1\n");
		patchConfig({ offsite: { ssh: "box", remoteDir: "/backups" } });
		const before = prunable();
		// A child process: the off-site copy finds ssh on the PATH of its own process.
		const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "main.ts"), "gc", "--after-backup"], {
			env: { ...process.env, JABBU_HOME: home.dir, PATH: `${bin}${delimiter}${process.env.PATH}` },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(code, stderr).toBe(4);
		expect(stderr).toContain("offsite failed: ssh_failed");
		expect(stdout).not.toContain("gc_done");
		expect(prunable()).toEqual(before);
	});

	test("a plain gc and a dry run make no backup", async () => {
		const before = prunable();
		const dry = await gc("--dry-run", "--after-backup");
		expect(dry.code, dry.stderr).toBe(0);
		expect(dry.stdout).toContain("gc_done would_remove=1 ");
		expect(prunable()).toEqual(before);
		expect(readdirSync(backups())).toEqual([]);

		expectPruned(await gc());
		expect(readdirSync(backups())).toEqual([]);
	});
});
