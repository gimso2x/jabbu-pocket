// Regression tests for the ops CLI, restore, portable monitors and lane verification.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctorCommand } from "../src/cli/index";
import type { ProcessRunner } from "../src/dispatch/omp";
import { type DiskStat, hiddenChanges } from "../src/lanes/hidden-changes";
import { verifyClaim } from "../src/lanes/verify";
import { remotePathOps } from "../src/lanes/verify-paths";
import { openMonitorLedger } from "../src/monitors/ledger";
import { applyMonitors, PortableApplyError } from "../src/monitors/portable";
import { MAX_MONITORS, parseMonitorSpec } from "../src/monitors/spec";
import { runBackup } from "../src/ops/backup";
import { runRestore } from "../src/ops/restore";
import { openStore } from "../src/store/db";
import { makeHome } from "./helpers/bot-home";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => {
		try {
			chmodSync(join(dir, "backups"), 0o700);
		} catch {
			// no backups dir in this one
		}
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

describe("doctor: ssh-omp host line", () => {
	test("remote output cannot start a new doctor line", async () => {
		const home = makeHome("jabbu-ops-doctor-");
		cleanups.push(home.remove);
		const cfgPath = join(home.dir, "config.json");
		const cfg = JSON.parse(await Bun.file(cfgPath).text()) as Record<string, unknown>;
		cfg.dispatchHosts = { r1: { ssh: "r1host", runtime: "ssh-omp" } };
		writeFileSync(cfgPath, JSON.stringify(cfg));
		const run: ProcessRunner = async (argv) => {
			if (argv.includes("bash")) {
				return { code: 0, stdout: "ready\nok bun: /forged 9.9.9\n", stderr: "", timedOut: false };
			}
			return { code: 0, stdout: "", stderr: "", timedOut: false };
		};
		const lines: string[] = [];
		await doctorCommand(home.dir, (line) => lines.push(line), { doctor: async () => 0, run });
		expect(lines.some((line) => line.includes("\n"))).toBe(false);
		const line = lines.find((l) => l.includes("ssh-omp runtime on r1"));
		expect(line).toBe("ok ssh-omp runtime on r1: ready\\u000aok bun: /forged 9.9.9");
	});
});

const monitorSpec = (name: string) =>
	parseMonitorSpec(
		{ name, trigger: { kind: "at", at: "2099-01-01T00:00:00.000Z" }, instruction: "x" },
		{ scriptsRoot: "/unused", workspaceDir: "/unused", defaultTimezone: "Asia/Seoul" },
	);

describe("monitors apply: the cap", () => {
	function setup(existing: string[], files: string[]) {
		const home = makeHome("jabbu-ops-portable-");
		cleanups.push(home.remove);
		mkdirSync(join(home.dir, "scripts"));
		const ledger = openMonitorLedger(join(home.dir, "jabbu.db"));
		cleanups.push(() => ledger.close());
		for (const name of existing) ledger.addMonitor(monitorSpec(name));
		const dir = tempDir("jabbu-ops-portable-dir-");
		for (const name of files) {
			writeFileSync(
				join(dir, `${name}.json`),
				JSON.stringify({ name, trigger: { kind: "at", at: "2099-01-01T00:00:00.000Z" }, instruction: "x" }),
			);
		}
		const ctx = {
			scriptsRoot: join(home.dir, "scripts"),
			workspaceDir: home.config.workspaceDir,
			defaultTimezone: "Asia/Seoul",
		};
		return { ledger, dir, ctx };
	}
	const names = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

	test("dry-run refuses more monitors than the cap, like the real apply", () => {
		const { ledger, dir, ctx } = setup([], names("m", MAX_MONITORS + 1));
		expect(() => applyMonitors(ledger, dir, ctx, { dryRun: true })).toThrow(PortableApplyError);
		expect(() => applyMonitors(ledger, dir, ctx)).toThrow(PortableApplyError);
		expect(ledger.listMonitors()).toHaveLength(0);
	});

	test("a --prune swap at the cap replaces one for one", () => {
		const { ledger, dir, ctx } = setup(names("old", MAX_MONITORS), names("new", MAX_MONITORS));
		const dry = applyMonitors(ledger, dir, ctx, { prune: true, dryRun: true });
		const real = applyMonitors(ledger, dir, ctx, { prune: true });
		expect(real).toEqual(dry);
		expect(real).toMatchObject({ added: MAX_MONITORS, removed: MAX_MONITORS });
		expect(ledger.listMonitors().map((row) => row.name)).toContain("new0");
		expect(ledger.listMonitors()).toHaveLength(MAX_MONITORS);
	});

	test("a failing add rolls the removals back too", () => {
		const { ledger, dir, ctx } = setup(["a", "b"], ["c", "d"]);
		let adds = 0;
		const failing = new Proxy(ledger, {
			get(target, prop) {
				if (prop === "addMonitor") {
					return (spec: Parameters<typeof target.addMonitor>[0]) => {
						adds += 1;
						if (adds > 1) throw new Error("boom");
						return target.addMonitor(spec);
					};
				}
				const value = Reflect.get(target, prop);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		expect(() => applyMonitors(failing, dir, ctx, { prune: true })).toThrow("boom");
		expect(
			ledger
				.listMonitors()
				.map((row) => row.name)
				.sort(),
		).toEqual(["a", "b"]);
	});
});

describe("restore: pre-restore generations", () => {
	function backupOutsideHome(): { home: string; source: string } {
		const home = tempDir("jabbu-ops-restore-");
		chmodSync(home, 0o700);
		const store = openStore({
			path: join(home, "jabbu.db"),
			clock: { now: () => 1_700_000_000_000 },
			timezone: "Asia/Seoul",
			redact: (text: string) => text,
		});
		store.close();
		const db = new Database(join(home, "jabbu.db"));
		db.run("CREATE TABLE marker (v TEXT)");
		db.close();
		const { file } = runBackup({ homeDir: home });
		const source = join(tempDir("jabbu-ops-restore-src-"), "backup.db");
		copyFileSync(file, source);
		rmSync(join(home, "backups"), { recursive: true, force: true });
		for (const ext of ["", "-wal", "-shm", "-journal"]) rmSync(join(home, `jabbu.db${ext}`), { force: true });
		return { home, source };
	}
	const noDaemon = (): Promise<unknown> => Promise.reject(new Error("ENOENT"));

	test("a home without backups/ restores and reports success", async () => {
		const { home, source } = backupOutsideHome();
		const result = await runRestore({ homeDir: home, source, yes: true, probeDaemon: noDaemon });
		expect(result.applied).toBe(true);
	});

	test("a backups path that cannot be listed (not a directory) still fails the restore", async () => {
		const { home, source } = backupOutsideHome();
		writeFileSync(join(home, "backups"), "not a directory");
		await expect(runRestore({ homeDir: home, source, yes: true, probeDaemon: noDaemon })).rejects.toThrow(/ENOTDIR/);
	});
});

describe("hidden changes on a remote lane", () => {
	const SHA = "a".repeat(40);
	const flaggedLs = `h 100644 ${"b".repeat(40)} 0\ta.ts\0`;
	const fakeGit = (lsFiles: string) => async (args: string[]) => {
		const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
		if (args.includes("--show-toplevel")) return ok("/remote/wt\n");
		if (args.includes("status")) return ok("");
		if (args.includes("ls-files")) return ok(lsFiles);
		if (args.includes("cat-file")) return ok("");
		return ok(`${SHA}\n`);
	};
	const claim = { repo: "/remote/wt", commit: SHA, summary: "done" };

	test("a flagged path on a host whose disk cannot be statted is not-done with the file named, not deferred forever", async () => {
		const git = fakeGit(flaggedLs);
		const result = await verifyClaim(claim, "/remote/wt", undefined, undefined, git, remotePathOps);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.reasons).toHaveLength(1);
		expect(result.reasons[0]).toContain("a.ts");
	});

	test("hiddenChanges asks the injected stat, not the local disk", async () => {
		const git = fakeGit(flaggedLs);
		const missing: DiskStat = async () => undefined;
		const down: DiskStat = async () => "unavailable";
		expect(await hiddenChanges(git, "/remote/wt", missing)).toEqual(["a.ts"]);
		expect(await hiddenChanges(git, "/remote/wt", down)).toEqual({ unavailable: expect.any(String) });
		const skipWorktree = fakeGit(`S 100644 ${"b".repeat(40)} 0\ta.ts\0`);
		expect(await hiddenChanges(skipWorktree, "/remote/wt", missing)).toEqual([]);
	});
});
