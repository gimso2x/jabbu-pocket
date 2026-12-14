import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctorCommand } from "../src/cli/index";
import { openMonitorLedger } from "../src/monitors/ledger";
import { applyMonitors, PortableApplyError } from "../src/monitors/portable";
import { MAX_MONITORS, parseMonitorSpec } from "../src/monitors/spec";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { runBackup } from "../src/ops/backup";
import { rotatingFileSink } from "../src/ops/logfile";
import { pruneMediaFiles } from "../src/ops/media";
import { runRestore } from "../src/ops/restore";
import { openStore } from "../src/store/db";
import { readSessionTailLines, readSessionTailLinesSync } from "../src/turn/session-tail";
import { makeHome } from "./helpers/bot-home";

// Regression tests for the ops CLI, restore, portable monitors and lane verification.
describe("ops-lanes-regressions", () => {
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

		test("a backups path that cannot be listed (not a directory) does not fail a finished restore", async () => {
			const { home, source } = backupOutsideHome();
			writeFileSync(join(home, "backups"), "not a directory");
			// The install already replaced the ledger: a prune that cannot list `backups` is post-processing, not a failure.
			const result = await runRestore({ homeDir: home, source, yes: true, probeDaemon: noDaemon });
			expect(result.applied).toBe(true);
		});

		test("a backups path that is a plain file still fails a restore that must park the old ledger", async () => {
			const { home, source } = backupOutsideHome();
			writeFileSync(join(home, "backups"), "not a directory");
			writeFileSync(`${join(home, "jabbu.db")}-wal`, ""); // parking the sidecars needs backups/ as a directory
			await expect(runRestore({ homeDir: home, source, yes: true, probeDaemon: noDaemon })).rejects.toThrow(/ENOTDIR/);
		});

		test("a backups path whose stat fails for another reason still fails the restore", async () => {
			const { home, source } = backupOutsideHome();
			const backups = join(home, "backups");
			symlinkSync(backups, backups); // ELOOP: not "missing" and not a plain file, so the restore still fails
			await expect(runRestore({ homeDir: home, source, yes: true, probeDaemon: noDaemon })).rejects.toThrow(/ELOOP/);
		});
	});
});

describe("ops-lane-j", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-lane-j-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	describe("log rotation (J-13)", () => {
		test("an archive slot that is a directory does not stop rotation or drop lines", () => {
			const path = join(dir, "jabbu.log");
			mkdirSync(`${path}.2`, { recursive: true });
			writeFileSync(join(`${path}.2`, "x"), "x");
			const sink = rotatingFileSink(path, { maxBytes: 20, files: 3 });
			sink("first-line-0123");
			sink("second-line-012");
			sink("third-line-0123");
			expect(readFileSync(path, "utf8")).toBe("third-line-0123\n");
			expect(readFileSync(`${path}.1`, "utf8")).toBe("second-line-012\n");
			expect(readFileSync(`${path}.2`, "utf8")).toBe("first-line-0123\n");
		});
	});

	describe("media prune (J-17)", () => {
		test("a symlinked media root is not followed: files outside the home survive", () => {
			const outside = join(dir, "outside");
			mkdirSync(outside);
			const victim = join(outside, "keep.txt");
			writeFileSync(victim, "keep");
			const old = (Date.now() - 48 * 60 * 60_000) / 1000;
			utimesSync(victim, old, old);
			const root = join(dir, "media");
			symlinkSync(outside, root);
			expect(pruneMediaFiles(root, Date.now())).toBe(0);
			expect(existsSync(victim)).toBe(true);
		});
	});
});

describe("ops-session-tail", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "jabbu-ops-session-tail-"));
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	function writeLines(path: string, lines: readonly string[]): void {
		writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
	}

	test("finds the cursor line and returns only the lines from it, sync and async", async () => {
		const file = join(tmpDir, "small.jsonl");
		const lines = [
			JSON.stringify({ id: "e1", type: "session" }),
			JSON.stringify({ id: "e2", type: "message" }),
			JSON.stringify({ id: "e3", type: "message" }),
		];
		writeLines(file, lines);
		expect(readSessionTailLinesSync(file, "e2")).toEqual({ found: true, lines: lines.slice(1) });
		expect(await readSessionTailLines(file, "e2")).toEqual({ found: true, lines: lines.slice(1) });
		expect(readSessionTailLinesSync(file, "e1")).toEqual({ found: true, lines });
		expect(readSessionTailLinesSync(file, "missing")).toEqual({ found: false, lines: [] });
		expect(await readSessionTailLines(file, "missing")).toEqual({ found: false, lines: [] });
	});

	test("empty file reports the cursor as missing; a file without a trailing newline still finds it", () => {
		const empty = join(tmpDir, "empty.jsonl");
		writeFileSync(empty, "", "utf8");
		expect(readSessionTailLinesSync(empty, "e1")).toEqual({ found: false, lines: [] });

		const noNewline = join(tmpDir, "no-newline.jsonl");
		writeFileSync(noNewline, JSON.stringify({ id: "e1", type: "message" }), "utf8");
		expect(readSessionTailLinesSync(noNewline, "e1")).toEqual({
			found: true,
			lines: [JSON.stringify({ id: "e1", type: "message" })],
		});
	});

	test("grows the window until a deep cursor is found, skipping the partial line at each chunk boundary", async () => {
		const file = join(tmpDir, "deep.jsonl");
		// Fixed 39-char lines (+ newline) so a 32-byte first window starts mid-line.
		const pad = (line: string): string => line.padEnd(39, " ");
		const filler = (i: number): string => pad(JSON.stringify({ id: `f${String(i).padStart(4, "0")}`, type: "x" }));
		const fillers = Array.from({ length: 30 }, (_, i) => filler(i));
		const cursor = pad(JSON.stringify({ id: "cursor", type: "message" }));
		const tail = [
			pad(JSON.stringify({ id: "t1", type: "message" })),
			pad(JSON.stringify({ id: "t2", type: "message" })),
		];
		writeLines(file, [...fillers, cursor, ...tail]);
		for (const line of [...fillers, cursor, ...tail]) expect(line.length).toBe(39);

		// A 32-byte first window starts inside a filler line and misses the cursor before growing to it.
		const sync = readSessionTailLinesSync(file, "cursor", { initialBytes: 32 });
		expect(sync).toEqual({ found: true, lines: [cursor, ...tail] });
		const async = await readSessionTailLines(file, "cursor", { initialBytes: 32 });
		expect(async).toEqual({ found: true, lines: [cursor, ...tail] });
		// The default 64 KiB window covers this whole file, so it finds the cursor without growing.
		expect(readSessionTailLinesSync(file, "cursor")).toEqual({ found: true, lines: [cursor, ...tail] });
	});

	test("a chunk boundary inside the cursor line itself does not lose or fake the cursor", () => {
		// The first window starts mid-cursor-line, so its first line is a non-JSON suffix of that line; it is
		// dropped, the search grows, and the whole cursor line is found in the next window.
		const file = join(tmpDir, "prefix.jsonl");
		const filler = JSON.stringify({ id: "x".repeat(100), type: "message" });
		const cursor = JSON.stringify({ id: "cursor", type: "message", note: "padding to push the cut point" });
		const tailLine = JSON.stringify({ id: "t1", type: "message" });
		writeLines(file, [filler, cursor, tailLine]);
		const head = `${[filler, cursor].join("\n")}\n`;
		const cutAt = head.indexOf(cursor) + JSON.stringify({ id: "cursor" }).length;
		const initialBytes = head.length + tailLine.length + 1 - cutAt;
		expect(readSessionTailLinesSync(file, "cursor", { initialBytes })).toEqual({
			found: true,
			lines: [cursor, tailLine],
		});
	});
});
