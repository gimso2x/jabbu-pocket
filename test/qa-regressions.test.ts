import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CARD_LIMITS, cardUrlIssues, chartToAscii, validateCard } from "../src/channel/card";
import { workspaceOverlapsHome } from "../src/config";
import { openBotStore } from "../src/core/origin";
import { listSavedSessions } from "../src/core/sessions";
import { renderStatusText } from "../src/daemon/status-render";
import { buildCards } from "../src/dashboard/board";
import { readSessionConversation } from "../src/dashboard/thread-conversation";
import { readTurnTrace } from "../src/dashboard/trace";
import { parseOmp } from "../src/dashboard/usage-limits";
import { realProcessRunner } from "../src/dispatch/omp";
import { classifyLaneCompletion } from "../src/lanes/integrity";
import type { GitRunner } from "../src/lanes/verify";
import { resolveLaneRepo } from "../src/lanes/worktree";
import { createLogger } from "../src/log";
import { openMonitorLedger } from "../src/monitors/ledger";
import { exportMonitors } from "../src/monitors/portable";
import { PortableUsageError } from "../src/monitors/portable-files";
import { parseMonitorSpec, resolveProcedureFile } from "../src/monitors/spec";
import { buildMonitorTools } from "../src/monitors/tools";
import { checkOmpRuntime } from "../src/omp/runtime-check";
import { listsBefore, newestSessionFile } from "../src/omp/session-heal";
import { BackupError } from "../src/ops/backup-error";
import { secretInodes } from "../src/ops/backup-tree";
import { LogDirError, openLogSink } from "../src/ops/logfile";
import { buildStatus, readStatusFromDb } from "../src/ops/status";
import { redact } from "../src/redact";
import { parseTaskSpecInput } from "../src/tasks/docs";
import { resolveTaskHost } from "../src/tasks/host";
import { parseSignal, runSignal, SignalSyntaxError } from "../src/tasks/signals";
import { TaskSpecError } from "../src/tasks/spec-error";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { runGit } from "../src/turn/turn-heads";
import { makeHome, OWNER_DM, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";
import { ROOMY_STATFS } from "./helpers/disk";
import { git, makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { STALE_EXPORT } from "./helpers/monitor-export";
import { isRoot } from "./helpers/privileges";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

describe("qa12-dispatch-ops", () => {
	const dirs: string[] = [];
	const restores: Array<() => void> = [];

	afterEach(() => {
		for (const restore of restores.splice(0).reverse()) restore();
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	const tempDir = (prefix: string): string => trackedTempDir(dirs, prefix);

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

		test("item 7: readTurnTrace returns unknown_turn on a DB without an inbound table", () => {
			const home = tempDir("qa12-trace-no-inbound-");
			const db = new Database(join(home, "jabbu.db"), { create: true, strict: true });
			db.exec("CREATE TABLE monitors (monitor_id TEXT PRIMARY KEY);");
			db.close();
			const where = { userHome: join(home, "user"), sessionsRoot: join(home, "sessions") };
			expect(readTurnTrace(home, 1, Date.now(), where)).toEqual({ ok: false, error: "unknown_turn" });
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
});

describe("qa50b-lane-l", () => {
	const root = mkdtempSync(join(tmpdir(), "jabbu-qa50b-lane-l-"));
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	describe("qa50b-low lane L", () => {
		test("L-6 an ompExecutable that is a directory is a runtime problem, not an exception", async () => {
			const dir = join(root, "omp-dir");
			mkdirSync(dir);
			expect(await checkOmpRuntime(dir)).toMatchObject({
				code: "omp_executable_missing",
				detail: expect.stringContaining(`path=${dir}`),
			});
		});

		test("a grandchild holding stdout open cannot outlast the version timeout", async () => {
			const script = join(root, "omp-grandchild.sh");
			writeFileSync(script, "#!/bin/sh\necho omp/19.0.0\nsetsid sleep 20 &\nsleep 20\n", { mode: 0o755 });
			const started = performance.now();
			const found = await checkOmpRuntime(script, { PATH: process.env.PATH }, 300);
			expect(performance.now() - started).toBeLessThan(5000);
			expect(found).toMatchObject({ code: "omp_executable_missing", detail: expect.stringContaining("error=timeout") });
		});

		test("a plain file named like an epoch directory is skipped by listSavedSessions", () => {
			const origin = join(root, "origin-plain-file");
			mkdirSync(join(origin, "e1"), { recursive: true });
			writeFileSync(join(origin, "e1", "a.jsonl"), "");
			writeFileSync(join(origin, "e2"), "not a directory");
			expect(listSavedSessions(origin).map((session) => session.epochDir)).toEqual(["e1"]);
		});

		test("a dangling .jsonl symlink is skipped by newestSessionFile", () => {
			const dir = join(root, "heal-dangling");
			mkdirSync(dir);
			writeFileSync(join(dir, "b.jsonl"), '{"type":"session","id":"b"}\n');
			symlinkSync(join(dir, "gone"), join(dir, "a.jsonl"));
			expect(newestSessionFile(dir)).toBe(join(dir, "b.jsonl"));
		});

		test("an empty .jsonl is skipped by newestSessionFile (omp resumes the first non-empty session)", () => {
			const dir = join(root, "heal-empty");
			mkdirSync(dir);
			const older = join(dir, "a.jsonl");
			const empty = join(dir, "b.jsonl");
			writeFileSync(older, '{"type":"session","id":"a"}\n');
			writeFileSync(empty, "");
			utimesSync(older, new Date(1_000_000), new Date(1_000_000));
			utimesSync(empty, new Date(2_000_000), new Date(2_000_000));
			expect(newestSessionFile(dir)).toBe(older);
			const onlyEmpty = join(root, "heal-empty-only");
			mkdirSync(onlyEmpty);
			writeFileSync(join(onlyEmpty, "only.jsonl"), "");
			expect(newestSessionFile(onlyEmpty)).toBeUndefined();
		});

		test("L-7 a full tie lists the later path first, as omp's own listing does", () => {
			const at = { mtimeMs: 1000, createdMs: 900 };
			const a = { ...at, name: "2026-11-12_a.jsonl" };
			const b = { ...at, name: "2026-11-12_b.jsonl" };
			expect(listsBefore(b, a)).toBe(true);
			expect(listsBefore(a, b)).toBe(false);
			// mtime, then creation time, still decide first.
			expect(listsBefore({ ...a, mtimeMs: 1001 }, b)).toBe(true);
			expect(listsBefore({ ...a, createdMs: 901 }, b)).toBe(true);
		});

		test("L-이관2 a 0-byte or non-database jabbu.db gives a status report with ledger_unreadable, not an SQLiteError", () => {
			for (const [name, bytes] of [
				["empty", ""],
				["garbage", "this is not a sqlite database at all, just text padding the header out. ".repeat(4)],
			] as const) {
				const home = join(root, `status-${name}`);
				mkdirSync(home);
				const dbPath = join(home, "jabbu.db");
				writeFileSync(dbPath, bytes);
				const report = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul", {}, IDLE_HOST_LOAD, ROOMY_STATFS);
				expect(report.daemonRunning).toBe(false);
				expect(report.origins).toEqual([]);
				expect(report.openGates.map((gate) => gate.name)).toContain("ledger_unreadable");
				expect(JSON.parse(JSON.stringify(report))).toMatchObject({ openGates: expect.any(Array) });
				expect(renderStatusText(report)).toContain("ledger_unreadable");
			}
		});

		test("an unreadable ledger still reports hostSessions when a ceiling is set: it reads /proc, not the ledger (r36 F2)", () => {
			const home = join(root, "status-empty-sessions");
			mkdirSync(home);
			const dbPath = join(home, "jabbu.db");
			writeFileSync(dbPath, "");
			const report = readStatusFromDb(
				dbPath,
				"omp-test 0",
				"Asia/Seoul",
				{ hostSessionCeiling: 8 },
				IDLE_HOST_LOAD,
				ROOMY_STATFS,
			);
			expect(report.openGates.map((gate) => gate.name)).toContain("ledger_unreadable");
			expect(report.hostSessions).toEqual({ count: expect.any(Number), ceiling: 8 });
		});
	});
});

describe("qa50b-lane-m", () => {
	// 2차 딥시크 QA low 레인 M 회귀 테스트. 토큰은 가짜 모양만 쓴다.
	const FAKE_BOT_TOKEN = ["xoxb", "TEST", "0", "lanem"].join("-");
	const FAKE_GH = `ghp_${"T".repeat(36)}`;

	const cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	});

	function tempDir(prefix: string): string {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		return dir;
	}

	function home(): TestHome {
		const h = makeHome("jabbu-lane-m-home-");
		cleanups.push(h.remove);
		return h;
	}

	describe("M-1: dispatchHosts lookups take only the config's own keys", () => {
		test("constructor, __proto__ and toString are unknown hosts, a configured one resolves", () => {
			const hosts = { wsl: { ssh: "wsl-host" } };
			for (const name of ["constructor", "__proto__", "toString", "nope"]) {
				expect(() => resolveTaskHost(name, hosts)).toThrow("알 수 없는 호스트");
			}
			expect(() => resolveTaskHost("wsl", hosts)).not.toThrow();
		});
	});

	describe("M-3·M-5: lane root and status messages", () => {
		test("M-3: a title with mention syntax stays text in the root and the status and pings no one", async () => {
			const h = laneHarness(home().dir);
			const repos: string[] = [];
			cleanups.push(() => {
				h.close();
				for (const repo of repos) removeRepoAndWorktrees(repo);
			});
			const lane = await h.manager.start({
				title: "<!channel> <@700000000000000001> 알림",
				cwd: makeRepo(repos),
				channel: OWNER_DM,
			});
			await h.settle();
			const sent = h.transport.calls.flatMap((call) =>
				call.method === "createMessage" || call.method === "editMessage" ? [call] : [],
			);
			const titled = sent.filter((call) => call.content?.includes("알림") === true);
			expect(titled.length).toBeGreaterThan(0);
			// The special mention stays as typed (never the bare `channel` word Discord would turn into a ping) and no
			// user or role is allowed to be pinged by it.
			expect(titled.every((call) => call.content?.includes("<!channel>") === true)).toBe(true);
			expect(titled.every((call) => call.allowedMentions?.users === undefined)).toBe(true);
			expect(titled.every((call) => call.allowedMentions?.parse?.length === 0)).toBe(true);
			// The stored title stays as the model wrote it (the lane prompt and the dashboard read it).
			expect(lane.title).toBe("<!channel> <@700000000000000001> 알림");
		});

		test("M-5: a failed status post leaves the root reading ❌, not 🔄", async () => {
			const h = laneHarness(home().dir);
			const repos: string[] = [];
			cleanups.push(() => {
				h.close();
				for (const repo of repos) removeRepoAndWorktrees(repo);
			});
			const original = h.transport.createMessage.bind(h.transport);
			let posted = 0;
			h.transport.createMessage = async (args) => {
				posted += 1;
				if (posted === 2) throw new Error("status post failed");
				return original(args);
			};
			await expect(h.manager.start({ title: "root-left", cwd: makeRepo(repos), channel: OWNER_DM })).rejects.toThrow(
				"status post failed",
			);
			const rootId = h.transport.posts()[0]?.id;
			expect(h.transport.posts()[0]?.content).toBe("🔄 root-left");
			const edits = h.transport.calls.flatMap((call) =>
				call.method === "editMessage" && call.messageId === rootId ? [call.content] : [],
			);
			expect(edits.at(-1)).toBe("❌ root-left");
			expect(h.store.listLanes()).toHaveLength(0);
		});
	});

	describe("M-4: a lane does not start inside a submodule", () => {
		test("resolveLaneRepo refuses a work tree that has a superproject", async () => {
			const top = tempDir("jabbu-lane-m-sub-");
			const git: GitRunner = async (args) => {
				const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
				if (args.includes("--show-toplevel")) return ok(`${top}\n`);
				if (args.includes("--show-superproject-working-tree")) return ok("/srv/parent\n");
				if (args.includes("symbolic-ref")) return ok("main\n");
				if (args.includes("--verify")) return ok(`${"a".repeat(40)}\n`);
				return { code: 1, stdout: "", stderr: "unexpected" };
			};
			const found = await resolveLaneRepo(top, git);
			expect(found.ok).toBe(false);
			expect(found.ok === false && found.problem).toContain("서브모듈");
		});
	});

	describe("M-6: a guard removed by a rename to a non-code name is still judged", () => {
		test("guard.ts → guard.ts.bak dropping a throw line is a guard deletion", () => {
			const diff = [
				"diff --git a/src/guard.ts b/src/guard.ts.bak",
				"similarity index 80%",
				"rename from src/guard.ts",
				"rename to src/guard.ts.bak",
				"--- a/src/guard.ts",
				"+++ b/src/guard.ts.bak",
				"@@ -2 +1,0 @@",
				'-\tif (!allowed) throw new Error("permission denied");',
				"",
			].join("\n");
			const refusals = classifyLaneCompletion({ summary: "", diff });
			expect(refusals.map((r) => r.category)).toContain("guard_deletion_without_adversarial_regression");
		});

		test("lines added to the non-code new name are still exempt", () => {
			const diff = [
				"diff --git a/notes.ts b/notes.md",
				"rename from notes.ts",
				"rename to notes.md",
				"--- a/notes.ts",
				"+++ b/notes.md",
				"@@ -1,0 +2 @@",
				"+TODO: write more",
				"",
			].join("\n");
			expect(classifyLaneCompletion({ summary: "", diff })).toEqual([]);
		});
	});

	describe("M-7: a check block's secret is refused also when JSON-escaped", () => {
		const spec = {
			title: "t",
			risk: "L2",
			goal: "g",
			scope: ["s"],
			exclusions: ["e"],
			repo: "/home/u/repo",
			background: "b",
		};
		test("\\u escapes decoding to a token are refused like the literal token", () => {
			const literal = `확인 [check: command ["echo","${FAKE_BOT_TOKEN}"]]`;
			const escaped = `확인 [check: command ["echo","\\u0078${FAKE_BOT_TOKEN.slice(1)}"]]`;
			expect(() => parseTaskSpecInput({ ...spec, acceptance: [literal] })).toThrow(TaskSpecError);
			expect(() => parseTaskSpecInput({ ...spec, acceptance: [escaped] })).toThrow(TaskSpecError);
			expect(() =>
				parseTaskSpecInput({ ...spec, acceptance: ['확인 [check: command ["echo","\\u0068i"]]'] }),
			).not.toThrow();
		});
	});

	describe("M-8: json: signals see only the file's own fields", () => {
		test("__proto__ and constructor are missing fields, a real field still matches", async () => {
			const io = {
				runCheck: async () => {
					throw new Error("not run");
				},
				readBytes: async () => Buffer.from('{"a": {"b": 1}}'),
			};
			expect(await runSignal("file x.json json:.__proto__={}", io)).toMatchObject({ ok: false });
			expect(await runSignal("file x.json json:.a.constructor={}", io)).toMatchObject({ ok: false });
			expect(await runSignal("file x.json json:.a.b=1", io)).toMatchObject({ ok: true });
		});
	});

	describe("M-11·M-12: monitors export directory", () => {
		function ledgerWithOne() {
			const dir = tempDir("jabbu-lane-m-mon-");
			const ledger = openMonitorLedger(join(dir, "jabbu.db"));
			cleanups.push(() => ledger.close());
			const ctx = { scriptsRoot: join(dir, "scripts"), workspaceDir: dir, defaultTimezone: "Asia/Seoul" };
			ledger.addMonitor(
				parseMonitorSpec(
					{
						name: "daily",
						trigger: { kind: "cron", schedule: "0 9 * * *", timezone: "Asia/Seoul" },
						instruction: "x",
						overlap: "skip",
					},
					ctx,
				),
			);
			return { dir, ledger, ctx };
		}

		test("M-11: --dir naming a regular file is a usage error, the file untouched", () => {
			const { dir, ledger, ctx } = ledgerWithOne();
			const file = join(dir, "not-a-dir");
			writeFileSync(file, "keep\n");
			expect(() => exportMonitors(ledger, file, ctx)).toThrow(PortableUsageError);
			expect(() => exportMonitors(ledger, join(file, "below"), ctx)).toThrow(PortableUsageError);
			expect(readFileSync(file, "utf8")).toBe("keep\n");
		});

		test("M-12: a directory named *.json is left alone by the stale-file cleanup", () => {
			const { dir, ledger, ctx } = ledgerWithOne();
			const out = join(dir, "out");
			mkdirSync(join(out, "keep.json"), { recursive: true });
			writeFileSync(join(out, "stale.json"), STALE_EXPORT);
			const result = exportMonitors(ledger, out, ctx);
			expect(result).toMatchObject({ written: 1, removed: 1 });
			expect(readdirSync(out).sort()).toEqual(["daily.json", "keep.json"]);
		});
	});

	describe("M-16·M-17: dashboard masking", () => {
		test("M-16: a tool call name holding a token is masked in the conversation", () => {
			const dir = tempDir("jabbu-lane-m-conv-");
			const file = join(dir, "s.jsonl");
			const at = (n: number) => new Date(1_800_000_000_000 + n * 1000).toISOString();
			const records = [
				{
					type: "message",
					id: "u1",
					timestamp: at(0),
					message: { role: "user", content: [{ type: "text", text: "q" }] },
				},
				{
					type: "message",
					id: "a1",
					timestamp: at(1),
					message: {
						role: "assistant",
						content: [
							{ type: "toolCall", id: "c1", name: `run_${FAKE_GH}`, arguments: { i: "x" } },
							{ type: "toolCall", id: "c2", name: `pending_${FAKE_GH}`, arguments: { i: "y" } },
						],
					},
				},
				{
					type: "message",
					id: "r1",
					timestamp: at(2),
					message: { role: "toolResult", toolCallId: "c1", toolName: "x", content: [{ type: "text", text: "ok" }] },
				},
			];
			writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
			const json = JSON.stringify(readSessionConversation(file));
			expect(json).toContain('"kind":"tool"');
			expect(json).not.toContain(FAKE_GH);
		});

		test("M-17: machine name, pane name and cwd of a board card are masked", () => {
			const cards = buildCards(
				{
					id: "m1",
					name: `host-${FAKE_GH}`,
					kind: "remote",
					snapshot: {
						panes: [
							{
								pane_id: "p1",
								agent: "omp",
								agent_status: "working",
								name: `agent-${FAKE_GH}`,
								cwd: `/srv/${FAKE_GH}`,
							},
						],
					},
				} as never,
				1_000,
				new Map(),
			);
			expect(cards).toHaveLength(1);
			const json = JSON.stringify(cards);
			expect(json).not.toContain(FAKE_GH);
			expect(json).toContain("[REDACTED]");
		});
	});
});

// qa-j medium #6 (with #1): a workspace that resolves around the home or onto secrets/ is refused, and a procedure file
// under secrets/ is refused at resolve time. qa-j medium #70 (with #22, #23): a turn snapshot's git call keeps its
// deadline when a clean filter's child holds the pipes, and never follows an inherited GIT_DIR.
describe("medium-qa-j", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function layout(): { root: string; home: string } {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-qaj-ws-")));
		dirs.push(root);
		const home = join(root, "home");
		mkdirSync(join(home, "secrets"), { recursive: true });
		mkdirSync(join(home, "scripts"));
		writeFileSync(join(home, "secrets", "discord-bot-token"), "TEST-discord-0\n");
		return { root, home };
	}

	describe("qa-j #6/#1 workspace overlap", () => {
		test("a workspace symlinked onto secrets/ overlaps the home", () => {
			const { root, home } = layout();
			const link = join(root, "ws-link");
			symlinkSync(join(home, "secrets"), link);
			expect(workspaceOverlapsHome(home, link)).toBe(true);
		});

		test("a workspace that is an ancestor of the home overlaps it", () => {
			const { root, home } = layout();
			expect(workspaceOverlapsHome(home, root)).toBe(true);
		});

		test("a home reached through a symlink still matches its real workspace", () => {
			const { root, home } = layout();
			const homeLink = join(root, "home-link");
			symlinkSync(home, homeLink);
			expect(workspaceOverlapsHome(homeLink, join(home, "secrets", "x"))).toBe(true);
		});

		test("a separate or not-yet-created workspace is fine", () => {
			const { root, home } = layout();
			expect(workspaceOverlapsHome(home, join(home, "workspace"))).toBe(false);
			expect(workspaceOverlapsHome(home, join(root, "elsewhere", "ws"))).toBe(false);
		});

		test("a procedure file under secrets/ is refused even when the workspace contains it", () => {
			const { root, home } = layout();
			expect(() => resolveProcedureFile("home/secrets/discord-bot-token", root, join(home, "scripts"))).toThrow(
				/secrets/,
			);
			writeFileSync(join(root, "notes.md"), "ok\n");
			expect(resolveProcedureFile("notes.md", root, join(home, "scripts"))).toBe(join(root, "notes.md"));
		});
	});

	describe("qa-j #70/#22/#23 turn snapshot git", () => {
		test("a clean filter whose child holds the pipes cannot push the call past its deadline", async () => {
			const repos: string[] = [];
			const repo = makeRepo(repos);
			dirs.push(...repos);
			git(repo, "config", "filter.slow.clean", "sleep 20");
			writeFileSync(join(repo, ".gitattributes"), "*.txt filter=slow\n");
			writeFileSync(join(repo, "a.txt"), "x\n");
			const started = performance.now();
			// The deadline itself is the behavior under test: the filter sleeps 20s, the call must come back near 300ms.
			const outcome = await runGit(repo, ["add", "-A", "--", "."], { timeoutMs: 300 });
			expect(outcome.code).not.toBe(0);
			// Far under the filter's 20s, with room for a loaded machine running the full suite in parallel.
			expect(performance.now() - started).toBeLessThan(10_000);
		}, 30_000);

		test("an inherited GIT_DIR does not redirect the call to another repository", async () => {
			const repos: string[] = [];
			const mine = makeRepo(repos);
			const other = makeRepo(repos);
			dirs.push(...repos);
			writeFileSync(join(other, "b.md"), "b\n");
			git(other, "add", "b.md");
			git(other, "commit", "-q", "-m", "other");
			const saved = process.env.GIT_DIR;
			process.env.GIT_DIR = join(other, ".git");
			try {
				const outcome = await runGit(mine, ["rev-parse", "HEAD"]);
				expect(outcome.stdout.trim()).toBe(git(mine, "--git-dir", join(mine, ".git"), "rev-parse", "HEAD"));
			} finally {
				if (saved === undefined) delete process.env.GIT_DIR;
				else process.env.GIT_DIR = saved;
			}
		});
	});
});

describe("card-qa-i-low", () => {
	const el = (type: string, props: Record<string, unknown> = {}, children: string[] = []) => ({
		type,
		props,
		children,
	});
	const spec = (elements: Record<string, unknown>, root = "c"): string => JSON.stringify({ root, elements });
	const issues = (json: string): string[] => {
		const checked = validateCard(json);
		return checked.ok ? [] : checked.issues;
	};

	describe("validateCard reference graph (qa-i 34, 78, 79)", () => {
		test("a cycle is refused", () => {
			const json = spec({
				c: el("Card", { title: "t" }, ["a"]),
				a: el("Section", {}, ["b"]),
				b: el("Section", {}, ["a"]),
			});
			expect(issues(json)).toEqual([expect.stringContaining('"a" is referenced more than once')]);
		});

		test("a root self reference is refused", () => {
			expect(issues(spec({ c: el("Card", { title: "t" }, ["c"]) }))).toEqual([
				expect.stringContaining('"c" is referenced more than once'),
			]);
		});

		test("a child referenced twice is refused", () => {
			const json = spec({
				c: el("Card", { title: "t" }, ["s", "s"]),
				s: el("Section", {}, []),
			});
			expect(issues(json)).toEqual([expect.stringContaining('"s" is referenced more than once')]);
		});

		test("a tree passes", () => {
			const json = spec({
				c: el("Card", { title: "t" }, ["a", "b"]),
				a: el("Section", {}, []),
				b: el("Section", {}, []),
			});
			expect(validateCard(json).ok).toBe(true);
		});

		test("an element id with # is refused", () => {
			const json = spec({
				c: el("Card", { title: "t" }, ["leaf#0"]),
				"leaf#0": el("Text", { text: "고유 항목" }),
			});
			expect(issues(json)).toEqual([expect.stringContaining('"leaf#0" must not contain "#"')]);
		});
	});

	describe("chart category limit (qa-i 80)", () => {
		const chart = (count: number): string =>
			spec({
				c: el("Card", { title: "t" }, ["g"]),
				g: el("Chart", {
					title: "일별",
					chart: {
						type: "bar",
						categories: Array.from({ length: count }, (_, i) => `d${i}`),
						series: [{ name: "n", values: Array.from({ length: count }, (_, i) => i) }],
					},
				}),
			});

		test("more categories than CARD_LIMITS.chartPoints are refused", () => {
			expect(validateCard(chart(CARD_LIMITS.chartPoints)).ok).toBe(true);
			expect(issues(chart(CARD_LIMITS.chartPoints + 1))).toEqual([expect.stringContaining("categories")]);
		});

		test("chartToAscii draws each category with its series value", () => {
			const checked = validateCard(chart(2));
			if (!checked.ok) throw new Error("expected a card");
			const child = checked.card.children[0];
			if (child?.type !== "chart" || child.chart.type === "pie") throw new Error("expected a chart");
			expect(chartToAscii(child).split("\n").slice(1)).toEqual(["   | n", "d0 | 0", "d1 | 1"]);
		});
	});

	describe("validateCard on a huge child list (qa-q #5)", () => {
		test("a million children are judged without throwing", () => {
			const children = Array.from({ length: 1_000_000 }, (_, i) => `k${i}`);
			const json = spec({ c: el("Card", { title: "t" }, children) });
			expect(() => validateCard(json)).not.toThrow();
			expect(validateCard(json).ok).toBe(false);
		}, 30_000);
	});

	describe("Link urls (qa-r #21)", () => {
		// json-render's catalog has no Link element (LinkButton only lives in the removed Actions), so no spec reaches
		// validateCard with one today; the check validateCard runs on the converted card is tested on a card of its own.
		const card = (children: unknown[]) =>
			({ type: "card", children }) as unknown as Parameters<typeof cardUrlIssues>[0];
		const link = (url: string) => ({ type: "link", label: "x", url });

		test.each(["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd"])("a Link url %s is refused", (url) => {
			expect(cardUrlIssues(card([link(url)]))).toEqual([expect.stringContaining("must be an http(s) URL")]);
			expect(cardUrlIssues(card([{ type: "section", children: [link(url)] }]))).toEqual([
				expect.stringContaining("must be an http(s) URL"),
			]);
		});

		test("an https Link url passes, at the top and inside a Section", () => {
			expect(
				cardUrlIssues(card([link("https://x.test/a"), { type: "section", children: [link("http://x.test")] }])),
			).toEqual([]);
		});
	});

	describe("repeat shares a child (qa-z #36)", () => {
		const rep = { repeat: { statePath: "/items", key: "id" } };
		const withState = (elements: Record<string, unknown>): string =>
			JSON.stringify({
				root: "c",
				state: {
					items: [
						{ id: "1", n: "하나" },
						{ id: "2", n: "둘" },
					],
				},
				elements,
			});
		const item = el("Text", { content: { $item: "n" } });

		test("a child shared by a repeat parent and a plain parent passes and keeps every copy", () => {
			const checked = validateCard(
				withState({
					c: el("Card", { title: "t" }, ["a", "y"]),
					a: { ...el("Section", {}, ["x", "y"]), ...rep },
					x: item,
					y: el("Text", { content: "고정" }),
				}),
			);
			expect(checked.ok).toBe(true);
			expect(JSON.stringify(checked)).toContain("하나");
			expect(JSON.stringify(checked).match(/고정/g)).toHaveLength(3);
		});

		test("two repeat parents sharing a child are still refused: their id#n keys collide and a copy would vanish", () => {
			const json = withState({
				c: el("Card", { title: "t" }, ["a", "b"]),
				a: { ...el("Section", {}, ["x"]), ...rep },
				b: { ...el("Section", {}, ["x"]), ...rep },
				x: item,
			});
			expect(issues(json)).toEqual([expect.stringContaining('"x" is referenced more than once')]);
		});
	});

	describe("repeat validation (qa-ae B2)", () => {
		const build = (repeat: unknown, state: unknown = { items: [{ n: "하나" }, { n: "둘" }] }): string =>
			JSON.stringify({
				root: "c",
				state,
				elements: {
					c: el("Card", { title: "t" }, ["s"]),
					s: { ...el("Section", {}, ["x"]), repeat },
					x: el("Text", { content: { $item: "n" } }),
				},
			});

		test("a malformed repeat is refused", () => {
			const bad: unknown[] = [
				"yes",
				true,
				false,
				null,
				[],
				{},
				{ itemVar: "x" },
				{ statePath: "/nope" },
				{ statePath: "/title" },
				{ statePath: 3 },
			];
			for (const repeat of bad) expect(validateCard(build(repeat, { items: [{ n: "a" }], title: "x" })).ok).toBe(false);
		});

		test("a well-formed repeat still renders its children", () => {
			const checked = validateCard(build({ statePath: "/items", key: "n" }));
			expect(checked.ok).toBe(true);
			expect(JSON.stringify(checked)).toContain("둘");
		});
	});
});

describe("r43-status-f1", () => {
	/** 2026-10-19 06:00:00 UTC = 15:00 in Asia/Seoul. */
	const NOW = Date.parse("2026-10-19T06:00:00Z");
	const AT = { kind: "at", at: "2026-10-19T15:05:00+09:00" };
	const log = createLogger({ sink: () => undefined, clock: { now: () => NOW }, redact });

	let home: TestHome;
	let store: ReturnType<typeof openBotStore>;

	beforeEach(() => {
		home = makeHome("jabbu-r43-status-f1-");
		store = openBotStore(join(home.dir, "jabbu.db"), { now: () => NOW }, "Asia/Seoul");
	});

	afterEach(() => {
		store.close();
		home.remove();
	});

	function addMonitor(name: string, trigger: unknown): Promise<unknown> {
		const built = buildMonitorTools({
			timezone: "Asia/Seoul",
			originKey: `discord/dm/${OWNER_DM}`,
			ledger: store.monitors,
			scriptsRoot: home.dir,
			log,
		});
		const tool = built.find((candidate) => candidate.name === "jabbu_monitor_add");
		if (!tool) throw new Error("tool missing: jabbu_monitor_add");
		return tool.execute({ name, trigger, instruction: "x" }, { signal: new AbortController().signal });
	}

	/** Corrupts one stored column of the named monitor row, the way a crashed write or disk corruption would. */
	function corruptRow(name: string, column: string, value: string): void {
		const db = new Database(join(home.dir, "jabbu.db"));
		try {
			db.query(`UPDATE monitors SET ${column} = ? WHERE name = ?`).run(value, name);
		} finally {
			db.close();
		}
	}

	function liveStatus() {
		return buildStatus(store, "omp/0.0.0-stub", "Asia/Seoul", () => ({ ompPid: null, busy: false }));
	}

	describe("r43 F1: one corrupt monitor row must not kill live !status", () => {
		test("a bad trigger_json row still counts, without next fire; the good row still schedules", async () => {
			await addMonitor("good", AT);
			await addMonitor("bad", AT);
			corruptRow("bad", "trigger_json", "garbage{");
			const report = liveStatus();
			expect(report.monitors).toEqual({ count: 2, next: { name: "good", at: "2026-10-19T06:05:00.000Z" } });
		});

		test("a bad procedure_files row still counts, without next fire", async () => {
			await addMonitor("good", AT);
			await addMonitor("bad", AT);
			corruptRow("bad", "procedure_files", "not-json[");
			expect(liveStatus().monitors).toEqual({ count: 2, next: { name: "good", at: "2026-10-19T06:05:00.000Z" } });
		});

		test("an unparsable cron schedule still counts, without next fire", async () => {
			await addMonitor("good", AT);
			await addMonitor("bad", AT);
			corruptRow("bad", "trigger_json", '{"kind":"cron","schedule":"61 * * * *","timezone":"UTC"}');
			expect(liveStatus().monitors).toEqual({ count: 2, next: { name: "good", at: "2026-10-19T06:05:00.000Z" } });
		});

		test("every row bad: the report still comes back with no next fire, matching the DB fallback", async () => {
			await addMonitor("bad", AT);
			corruptRow("bad", "trigger_json", "garbage{");
			expect(liveStatus().monitors).toEqual({ count: 1, next: null });
			expect(readStatusFromDb(join(home.dir, "jabbu.db"), "omp/0.0.0-stub", "Asia/Seoul").monitors).toEqual({
				count: 1,
				next: null,
			});
		});
	});
});

describe("r27-i18n-f2", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-r27-i18n-f2-");
	});
	afterEach(() => home.remove());

	/** A usage error: exit 2, one stderr line naming the command, nothing on stdout. */
	function expectUsageLine(result: { code: number; stdout: string; stderr: string }, command: string): void {
		expect(result.code, result.stderr).toBe(2);
		expect(result.stdout).toBe("");
		expect(result.stderr.startsWith(`${command}: `)).toBe(true);
		expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
		expect(result.stderr).not.toContain("TypeError");
	}

	describe("r27 i18n F2: unknown-option errors are one line (guide.md CLI 입력 오류)", () => {
		test("allowPositionals commands no longer print Node's positional hint with mangled quoting", async () => {
			const cases: Array<{ args: string[]; command: string }> = [
				{ args: ["skills", "lock", "--help"], command: "skills" },
				{ args: ["omp", "status", "--help"], command: "omp" },
				{ args: ["monitors", "list", "--help"], command: "monitors" },
				{ args: ["tasks", "list", "--help"], command: "tasks" },
				{ args: ["quota", "status", "--help"], command: "quota" },
				{ args: ["quota", "lift", "--help"], command: "quota" },
				{ args: ["lanes", "watch", "--help"], command: "lanes" },
			];
			const runs = cases.map(({ args, command }) => runMain(home.dir, args).then((run) => ({ args, command, run })));
			for (const { args, command, run } of await Promise.all(runs)) {
				expectUsageLine(run, command);
				expect(run.stderr, args.join(" ")).toBe(`${command}: Unknown option '--help' (jabbu-pocket --help)\n`);
				expect(run.stderr).not.toContain("To specify a positional");
				expect(run.stderr).not.toContain('\'-- "--help"');
			}
		});

		test("a bare --help after these commands prints their usage (exit 0) instead of an unknown-option line", async () => {
			const commands = ["skills", "omp", "restore", "unfreeze", "units"];
			const runs = commands.map((command) => runMain(home.dir, [command, "--help"]).then((run) => ({ command, run })));
			for (const { command, run } of await Promise.all(runs)) {
				expect(run.code, command).toBe(0);
				expect(run.stdout.startsWith("usage:\n"), command).toBe(true);
				expect(run.stderr, command).toBe("");
			}
		});

		test("unknown group subcommands are one line instead of a usage dump", async () => {
			const cases: Array<{ args: string[]; expected: string }> = [
				{ args: ["quota", "--bogus"], expected: "quota: unknown subcommand --bogus (jabbu-pocket --help)\n" },
				{ args: ["tasks", "--bogus"], expected: "tasks: unknown subcommand --bogus (jabbu-pocket --help)\n" },
				{ args: ["monitors", "--bogus"], expected: "monitors: unknown subcommand --bogus (jabbu-pocket --help)\n" },
				{ args: ["lanes", "--bogus"], expected: "lanes: unknown subcommand --bogus (jabbu-pocket --help)\n" },
				{
					args: ["deliveries", "--bogus"],
					expected: "deliveries: unknown subcommand --bogus (jabbu-pocket --help)\n",
				},
				{ args: ["units", "--bogus"], expected: "units: unknown subcommand --bogus (jabbu-pocket --help)\n" },
			];
			const runs = cases.map(({ args, expected }) => runMain(home.dir, args).then((run) => ({ args, expected, run })));
			for (const { args, expected, run } of await Promise.all(runs)) {
				expect(run.code, run.stderr).toBe(2);
				expect(run.stdout).toBe("");
				expect(run.stderr, args.join(" ")).toBe(expected);
			}
		});

		test("the clean one-liner shape is unchanged", async () => {
			const run = await runMain(home.dir, ["gc", "--bogus"]);
			expectUsageLine(run, "gc");
			expect(run.stderr).toBe("gc: Unknown option '--bogus' (jabbu-pocket --help)\n");
		});

		test("a bare group with no subcommand still prints usage", async () => {
			const cases = [
				[["quota"], "usage: jabbu-pocket quota", 2],
				[["tasks"], "usage: jabbu-pocket tasks", 2],
				[["monitors"], "usage: jabbu-pocket monitors", 2],
				[["lanes"], "usage: jabbu-pocket lanes", 0],
				[["deliveries"], "usage: jabbu-pocket deliveries", 2],
				[["units"], "units: missing subcommand", 2],
			] as Array<[string[], string, number]>;
			const runs = cases.map(([args, prefix, code]) =>
				runMain(home.dir, args).then((run) => ({ args, prefix, code, run })),
			);
			for (const { prefix, code, run } of await Promise.all(runs)) {
				expect(run.code, run.stderr).toBe(code);
				expect(run.stderr.startsWith(prefix), run.stderr).toBe(true);
			}
		});
	});
});
