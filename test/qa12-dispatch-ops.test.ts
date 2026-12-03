import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cardUrlIssues } from "../src/channel/card";
import { readTurnSource, readTurnTrace } from "../src/dashboard/trace";
import { parseOmp } from "../src/dashboard/usage-limits";
import { realProcessRunner } from "../src/dispatch/omp";
import { openMonitorLedger } from "../src/monitors/ledger";
import { exportMonitors } from "../src/monitors/portable";
import { BackupError } from "../src/ops/backup-error";
import { secretInodes } from "../src/ops/backup-tree";
import { LogDirError, openLogSink } from "../src/ops/logfile";
import { parseSignal, SignalSyntaxError } from "../src/tasks/signals";
import { isRoot } from "./helpers/privileges";

const dirs: string[] = [];
const restores: Array<() => void> = [];

afterEach(() => {
	for (const restore of restores.splice(0).reverse()) restore();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

describe("qa12 items 1-7 & 9: dispatch, ops, card, signals, dashboard and monitors", () => {
	test("item 1 (v36): realProcessRunner never spawns when signal is already aborted (40 runs)", async () => {
		const dir = tempDir("qa12-v36-");
		for (let i = 0; i < 40; i++) {
			const marker = join(dir, `ran-${i}`);
			const ac = new AbortController();
			ac.abort();
			const res = await realProcessRunner(["/bin/sh", "-c", 'touch "$1"', "_", marker], {
				cwd: dir,
				signal: ac.signal,
			});
			expect(res).toEqual({ code: null, stdout: "", stderr: "", timedOut: false, aborted: "caller" });
			expect(existsSync(marker)).toBe(false);
		}
	});

	test("item 2 (y-53): secretInodes wraps EACCES on mode 0000 subdir into BackupError(bundle_failed)", () => {
		if (isRoot) return;
		const secrets = join(tempDir("qa12-y53-0000-"), "secrets");
		const locked = join(secrets, "locked");
		mkdirSync(locked, { recursive: true, mode: 0o700 });
		writeFileSync(join(locked, "tok"), "x");
		chmodSync(locked, 0o000);
		restores.push(() => chmodSync(locked, 0o700));
		let caught: unknown;
		try {
			secretInodes(secrets);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(BackupError);
		expect((caught as BackupError).code).toBe("bundle_failed");
		expect((caught as BackupError).message).toContain(locked);
		expect((caught as BackupError).message).toContain("EACCES");
	});

	test("item 2 (y-53): secretInodes wraps EACCES on mode 0400 subdir item lstat into BackupError(bundle_failed)", () => {
		if (isRoot) return;
		const secrets = join(tempDir("qa12-y53-0400-"), "secrets");
		const noexec = join(secrets, "noexec");
		const token = join(noexec, "tok");
		mkdirSync(noexec, { recursive: true, mode: 0o700 });
		writeFileSync(token, "x");
		chmodSync(noexec, 0o400);
		restores.push(() => chmodSync(noexec, 0o700));
		let caught: unknown;
		try {
			secretInodes(secrets);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(BackupError);
		expect((caught as BackupError).code).toBe("bundle_failed");
		expect((caught as BackupError).message).toContain(token);
		expect((caught as BackupError).message).toContain("EACCES");
	});

	test("item 3 (aa-12): openLogSink names jabbu.log when a directory stands at the log file path", () => {
		const home = tempDir("qa12-aa12-");
		const logFileSlot = join(home, "logs", "jabbu.log");
		mkdirSync(logFileSlot, { recursive: true });
		let caught: unknown;
		try {
			openLogSink(home);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(LogDirError);
		expect((caught as LogDirError).message).toContain(logFileSlot);
		expect((caught as LogDirError).message).toContain("EISDIR");
	});

	test("item 4 (aa-17): cardUrlIssues refuses spaces, newlines and control characters in URLs", () => {
		const badSpace = "https://a.example/a bhttps://b.example/y";
		const badNewline = "https://a.example/a\nb";
		const badControl = "https://a.example/a\x00b";
		expect(cardUrlIssues({ type: "card", children: [{ type: "link", url: badSpace, label: "x" }] }).length).toBe(1);
		expect(cardUrlIssues({ type: "card", children: [{ type: "image", url: badNewline, alt: "x" }] }).length).toBe(1);
		expect(cardUrlIssues({ type: "card", imageUrl: badControl, children: [] }).length).toBe(1);
	});

	test("item 4 (aa-17): cardUrlIssues allows valid http(s) URLs without whitespace or control chars", () => {
		expect(
			cardUrlIssues({
				type: "card",
				imageUrl: "https://a.example/img.png?v=1",
				children: [{ type: "link", url: "http://b.example/ok#sec", label: "open" }],
			}),
		).toEqual([]);
	});

	test("item 5 (v85): parseSignal refuses empty stdout regex and omitted json value", () => {
		expect(() => parseSignal('command ["echo"] stdout~""')).toThrow(SignalSyntaxError);
		expect(() => parseSignal("file out.json json:.x=")).toThrow(SignalSyntaxError);
	});

	test('item 5 (v85): parseSignal still accepts explicitly quoted empty string json:.x=""', () => {
		expect(parseSignal('file out.json json:.x=""')).toEqual({
			kind: "file",
			path: "out.json",
			json: { path: ["x"], value: "" },
		});
	});

	test("item 6: parseOmp accepts empty limits in a report as valid zero rows", () => {
		expect(parseOmp({ reports: [{ limits: [] }] })).toEqual([]);
	});

	test("item 6: parseOmp returns 'reports' when reports itself is empty or invalid", () => {
		expect(parseOmp({ reports: [] })).toBe("reports");
		expect(parseOmp({})).toBe("reports");
	});

	test("item 7: readTurnTrace and readTurnSource return unknown_turn on a DB without an inbound table", () => {
		const home = tempDir("qa12-trace-no-inbound-");
		const db = new Database(join(home, "jabbu.db"), { create: true, strict: true });
		db.exec("CREATE TABLE monitors (monitor_id TEXT PRIMARY KEY);");
		db.close();
		const where = { userHome: join(home, "user"), sessionsRoot: join(home, "sessions") };
		expect(readTurnTrace(home, 1, Date.now(), where)).toEqual({ ok: false, error: "unknown_turn" });
		expect(readTurnSource(home, 1, Date.now(), where)).toEqual({ ok: false, error: "unknown_turn" });
	});

	test("item 9 (y-49): exportMonitors warns with filename when removing stale monitor-shaped JSON", () => {
		const dir = tempDir("qa12-y49-");
		const outDir = join(dir, "export");
		mkdirSync(outDir, { recursive: true });
		const staleFile = join(outDir, "stale-mon.json");
		const ownerFile = join(outDir, "owner.json");
		writeFileSync(
			staleFile,
			JSON.stringify({ name: "stale-mon", trigger: { kind: "cron", schedule: "30 9 * * *" }, instruction: "check" }),
		);
		writeFileSync(ownerFile, JSON.stringify({ note: "keep" }));
		const ledger = openMonitorLedger(join(dir, "jabbu.db"));
		try {
			const res = exportMonitors(ledger, outDir, {
				scriptsRoot: join(dir, "scripts"),
				workspaceDir: join(dir, "workspace"),
				defaultTimezone: "Asia/Seoul",
			});
			expect(res.removed).toBe(1);
			expect(res.warnings).toContain("stale monitor-shaped file removed: stale-mon.json");
			expect(existsSync(staleFile)).toBe(false);
			expect(existsSync(ownerFile)).toBe(true);
		} finally {
			ledger.close();
		}
	});
});
