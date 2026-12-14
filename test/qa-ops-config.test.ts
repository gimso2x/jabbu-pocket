import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatesCommand } from "../src/cli/gates";
import { doctorCommand, runCli } from "../src/cli/index";
import { joinLines, stripExtensionPath } from "../src/cli/linear-text";
import { ConfigError, loadConfig } from "../src/config";
import { countOmpModels } from "../src/daemon/doctor-omp";
import { takeRestartMarker, writeRestartMarker } from "../src/daemon/restart-notice";
import { acquireLock, LockHeldError } from "../src/lock";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { checkOmpRuntimeSync } from "../src/omp/runtime-check";
import { freezePath, readFreeze, writeFreeze } from "../src/ops/freeze";
import { collectGates, GATE_NAMES, ORIGIN_SILENT_MS } from "../src/ops/gates";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { turnCapWarnText, usd } from "../src/turn/turn-cap";
import { makeRepo } from "./helpers/git-fixtures";

describe("qa-x-ops-config", () => {
	let home: string;

	const OWNER_ID = "123456789012345678"; // gitleaks:allow (fake snowflake)
	const APP_ID = "234567890123456789"; // gitleaks:allow (fake snowflake)

	function writeSecret(rel: string, content: string, mode = 0o600): void {
		const p = join(home, rel);
		writeFileSync(p, content);
		chmodSync(p, mode);
	}

	function baseConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			schemaVersion: 1,
			channels: {
				discord: { ownerUserId: OWNER_ID, botTokenFile: "secrets/discord.token", applicationId: APP_ID },
			},
			ompExecutable: "/usr/local/bin/omp",
			workspaceDir: "workspace",
			...overrides,
		};
	}

	function writeConfig(obj: unknown): void {
		writeFileSync(join(home, "config.json"), JSON.stringify(obj));
	}

	function loadError(): ConfigError {
		try {
			loadConfig(home);
		} catch (error) {
			if (error instanceof ConfigError) return error;
			throw error;
		}
		throw new Error("expected ConfigError");
	}

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-qa-x-ops-"));
		chmodSync(home, 0o700);
		mkdirSync(join(home, "secrets"), { mode: 0o700 });
		writeSecret("secrets/discord.token", "TEST-discord-token\n");
		writeConfig(baseConfig());
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	describe("qa-x #1: nested config blocks refuse unknown keys", () => {
		const cases: Array<[string, Record<string, unknown>, string]> = [
			[
				"dispatchHosts.<h>",
				{ herdr: {}, dispatchHosts: { wsl: { ssh: "wsl", workdir: "/x" } } },
				"dispatchHosts.wsl.workdir",
			],
			["offsite", { offsite: { ssh: "box", remoteDir: "~/b", keepp: 3 } }, "offsite.keepp"],
			["herdrBoard", { herdr: {}, herdrBoard: { url: "https://x.test/", apii: "https://x.test/" } }, "herdrBoard.apii"],
			["herdr", { herdr: { binn: "/usr/bin/herdr" } }, "herdr.binn"],
		];
		for (const [name, overrides, field] of cases) {
			test(`${name}: a typo is config_invalid`, () => {
				writeConfig(baseConfig(overrides));
				const error = loadError();
				expect(error.code).toBe("config_invalid");
				expect(error.message).toContain(`field=${field}`);
			});
		}

		test("the known keys of every block still load", () => {
			writeConfig(
				baseConfig({
					herdr: { bin: "/usr/bin/herdr" },
					dispatchHosts: { wsl: { ssh: "wsl", workDir: "/x", herdrBin: "/b/herdr", ompArgs: ["--x"] } },
					offsite: { ssh: "box", remoteDir: "~/b", keep: 3 },
					herdrBoard: { url: "https://x.test/", api: "https://x.test/api" },
				}),
			);
			expect(loadConfig(home).dispatchHosts?.wsl?.workDir).toBe("/x");
		});
	});

	describe("qa-x #3: wikiNotes ~user paths", () => {
		test("~other/x is config_invalid; ~ and ~/x expand to the home", () => {
			writeConfig(baseConfig({ wikiNotes: { client: "/c", agentDir: "~other/x" } }));
			expect(loadError().message).toContain("field=wikiNotes.agentDir");
			// A repository of the test's own: the suite also runs from an exported tree that is not a git checkout.
			const repos: string[] = [];
			const repo = makeRepo(repos);
			writeConfig(baseConfig({ wikiNotes: { client: "/c", agentDir: "~/x", repos: [repo] } }));
			const notes = (() => {
				try {
					return loadConfig(home).wikiNotes;
				} finally {
					for (const dir of repos) rmSync(dir, { recursive: true, force: true });
				}
			})();
			expect(notes?.agentDir?.endsWith("/x")).toBe(true);
			expect(notes?.agentDir?.includes("~")).toBe(false);
			expect(notes?.repos?.[0]?.includes("~")).toBe(false);
		});
	});

	describe("qa-x #5: doctor keeps checking herdr when a token file is broken", () => {
		test("a missing token file does not hide the herdr line", async () => {
			writeConfig(baseConfig({ herdr: {} }));
			rmSync(join(home, "secrets", "discord.token"));
			const run: ProcessRunner = async (cmd) => ({
				code: 0,
				stdout: cmd.includes("--version") ? "herdr 1.0\n" : "omp: current\n",
				timedOut: false,
			});
			const lines: string[] = [];
			await doctorCommand(home, (line) => lines.push(line), { doctor: async () => 0, run });
			expect(lines.some((line) => line.startsWith("ok herdr:"))).toBe(true);
		});
	});

	describe("qa-x #6/#7: the omp probes enforce their time limit against a stubborn launcher", () => {
		/** A launcher that ignores SIGTERM and leaves a grandchild holding the stdout pipe. */
		function stubbornOmp(): string {
			const path = join(home, "stubborn-omp");
			writeFileSync(path, "#!/bin/sh\ntrap '' TERM\n(sleep 20) &\nsleep 20\n");
			chmodSync(path, 0o755);
			return path;
		}

		test("countOmpModels gives up at its timeout", async () => {
			const started = Date.now();
			expect(await countOmpModels(stubbornOmp(), 300)).toBe("timeout after 0.3s");
			expect(Date.now() - started).toBeLessThan(4000);
		});

		test("checkOmpRuntimeSync reports a timeout instead of waiting for the launcher", () => {
			const started = Date.now();
			const problem = checkOmpRuntimeSync(stubbornOmp(), {}, 300);
			expect(problem?.detail).toContain("error=timeout");
			expect(Date.now() - started).toBeLessThan(4000);
		});
	});

	describe("qa-x #8: gates reports an unreadable config instead of dying silently", () => {
		const calm = {
			statfs: () => ({ bavail: 50 * 262_144, blocks: 100 * 262_144, bsize: 4096 }),
			hostLoad: IDLE_HOST_LOAD,
		};
		function runGates(args: string[]): { code: number; out: string } {
			const out: string[] = [];
			const write = process.stdout.write.bind(process.stdout);
			process.stdout.write = ((chunk: string) => {
				out.push(String(chunk));
				return true;
			}) as typeof process.stdout.write;
			try {
				return { code: gatesCommand(args, home, calm), out: out.join("") };
			} finally {
				process.stdout.write = write;
			}
		}

		test("text: the last line is gates_done with the error, exit 2 (not a gate-open 1)", () => {
			writeFileSync(join(home, "config.json"), "{ not json");
			const run = runGates([]);
			expect(run.code).toBe(2);
			expect(run.out.trimEnd().split("\n").pop()).toMatch(/^gates_done error=config_invalid_json\b/);
		});

		test("--json carries the error", () => {
			writeFileSync(join(home, "config.json"), "{ not json");
			const run = runGates(["--json"]);
			expect(run.code).toBe(2);
			expect(JSON.parse(run.out)).toMatchObject({ error: "config_invalid_json" });
		});
	});

	describe("qa-x #9: origin_silent ignores autonomous rows a freeze holds", () => {
		const now = Date.now();
		const DDL = `
CREATE TABLE inbound (
	inbound_id INTEGER PRIMARY KEY AUTOINCREMENT,
	platform_message_id TEXT NOT NULL UNIQUE,
	origin_key TEXT NOT NULL,
	epoch INTEGER NOT NULL,
	text_ref TEXT NOT NULL,
	state TEXT NOT NULL DEFAULT 'pending',
	created_at INTEGER NOT NULL,
	dispatched_at INTEGER,
	last_event_at INTEGER,
	peer_user_id TEXT
);
CREATE TABLE deliveries (
	delivery_id INTEGER PRIMARY KEY AUTOINCREMENT, origin_key TEXT NOT NULL, op_ref TEXT NOT NULL, part INTEGER NOT NULL,
	thread_ref TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
	next_at INTEGER NOT NULL, redelivered INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_error TEXT
);`;
		function seed(rows: Array<[string, string, string | null]>): void {
			const db = new Database(join(home, "jabbu.db"), { create: true, strict: true });
			db.run(DDL);
			for (const [id, origin, peer] of rows) {
				db.run(
					"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, peer_user_id) VALUES (?, ?, 1, 't', 'pending', ?, ?)",
					[id, origin, now - 2 * ORIGIN_SILENT_MS, peer],
				);
			}
			db.close();
		}
		const silent = () => collectGates({ homeDir: home, now }).find((g) => g.name === "origin_silent");

		test("frozen: peer and lane rows are not silence; an owner row still opens the gate", () => {
			seed([
				["lane:a:instruct:1", "discord/chan/1", null],
				["P:1", "discord/chan/2", "300000000000000001"],
			]);
			writeFreeze(home, { by: "test", now });
			expect(silent()).toEqual({ name: "origin_silent", state: "closed", detail: "waiting=0" });

			const db = new Database(join(home, "jabbu.db"), { strict: true });
			db.run(
				"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at) VALUES ('O:1', 'discord/dm/200000000000000001', 1, 't', 'pending', ?)",
				[now - 2 * ORIGIN_SILENT_MS],
			);
			db.close();
			expect(silent()).toMatchObject({ state: "open", detail: expect.stringContaining("waiting=1 origins=1") });
		});

		test("not frozen: the same autonomous rows still count", () => {
			seed([["lane:a:instruct:1", "discord/chan/1", null]]);
			expect(silent()).toMatchObject({ state: "open", detail: expect.stringContaining("waiting=1") });
		});
	});
});

describe("qa-z-ops-config", () => {
	// qa-z ops/config fixes: config validation items.

	let home: string;
	const repoDirs: string[] = [];

	function writeConfig(extra: Record<string, unknown>): void {
		writeFileSync(
			join(home, "config.json"),
			JSON.stringify({
				schemaVersion: 1,
				channels: {
					discord: {
						ownerUserId: "100000000000000001",
						botTokenFile: "secrets/bot.token",
						applicationId: "600000000000000000",
					},
				},
				ompExecutable: "/usr/local/bin/omp",
				workspaceDir: "workspace",
				...extra,
			}),
		);
	}

	function invalidField(): string {
		try {
			loadConfig(home);
		} catch (error) {
			if (error instanceof ConfigError) return error.message;
			throw error;
		}
		throw new Error("expected ConfigError");
	}

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-qa-z-cfg-"));
		chmodSync(home, 0o700);
		mkdirSync(join(home, "secrets"), { mode: 0o700 });
		writeFileSync(join(home, "secrets", "bot.token"), "TEST-discord-0\n");
		chmodSync(join(home, "secrets", "bot.token"), 0o600);
	});
	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
		for (const dir of repoDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	describe("qa-z #1: control characters in string settings", () => {
		test("NUL in model, thinking, workspaceDir or a lane model is config_invalid", () => {
			const cases: [Record<string, unknown>, string][] = [
				[{ model: "a\0b" }, "field=model"],
				[{ thinking: "high\0" }, "field=thinking"],
				[{ workspaceDir: "work\0space" }, "field=workspaceDir"],
				[{ lanes: { models: { fast: "p/m\0" } } }, "field=lanes.models.fast"],
			];
			for (const [extra, field] of cases) {
				writeConfig(extra);
				expect(invalidField()).toContain(field);
			}
		});
	});

	describe("qa-z #2/#17: wikiNotes paths", () => {
		test("relative, blank and non-repository paths are config_invalid", () => {
			const repo = makeRepo(repoDirs);
			const cases: [Record<string, unknown>, string][] = [
				[{ client: "rel/dir" }, "field=wikiNotes.client"],
				[{ client: "   " }, "field=wikiNotes.client"],
				[{ client: "/c", agentDir: "rel" }, "field=wikiNotes.agentDir"],
				[{ client: "/c", repos: ["rel/repo"] }, "field=wikiNotes.repos"],
				[{ client: "/c", repos: [repo, join(tmpdir(), "no-such-repo-qa-z")] }, "field=wikiNotes.repos"],
			];
			for (const [wikiNotes, field] of cases) {
				writeConfig({ wikiNotes });
				expect(invalidField()).toContain(field);
			}
			writeConfig({ wikiNotes: { client: "/c", repos: [repo] } });
			expect(loadConfig(home).wikiNotes?.repos).toEqual([repo]);
		});
	});

	describe("qa-z #3: workerAgy unknown keys", () => {
		test("an unknown workerAgy key is config_invalid", () => {
			writeConfig({ herdr: {}, workerAgy: { model: "gemini-3", modle: "x" } });
			expect(invalidField()).toContain("field=workerAgy.modle");
			writeConfig({ herdr: {}, workerAgy: { model: "gemini-3" } });
			expect(loadConfig(home).workerAgy).toEqual({ model: "gemini-3" });
		});
	});

	describe("qa-z #22: sub-cent cost amounts", () => {
		test("a cap under one cent is not shown as the cent it rounds to", () => {
			expect(usd(0.005)).toBe("$0.005");
			expect(usd(0)).toBe("$0.00");
			expect(usd(12.345)).toBe("$12.35");
			const text = turnCapWarnText(0.005, 0.006);
			expect(text).toContain("$0.006");
			expect(text).toContain("$0.005");
			expect(text).not.toContain("$0.01이 턴 상한");
		});
	});

	describe("qa-z #13: FROZEN since is one line", () => {
		test("a hand-edited since with newlines never reaches the gate detail", () => {
			writeFileSync(
				freezePath(home),
				JSON.stringify({ since: "2027-01-01\ngates_done open=0", reason: "r", by: "cli" }),
			);
			expect(readFreeze(home)?.since).not.toMatch(/[\n\r]/);
			const frozen = collectGates({ homeDir: home, now: Date.now() }).find((g) => g.name === "frozen");
			expect(frozen?.state).toBe("open");
			expect(frozen?.detail).not.toMatch(/[\n\r]/);
		});
	});

	describe("qa-z #14: gate lists name every gate", () => {
		test("--help and the guide table list each GATE_NAMES entry; the README count matches", async () => {
			let help = "";
			const realWrite = process.stderr.write.bind(process.stderr);
			process.stderr.write = ((chunk: string) => {
				help += chunk;
				return true;
			}) as typeof process.stderr.write;
			try {
				await runCli(["--help"], {});
			} finally {
				process.stderr.write = realWrite;
			}
			const guide = readFileSync(join(import.meta.dir, "..", "docs", "monitors.md"), "utf8");
			const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");
			for (const name of GATE_NAMES) {
				expect(help).toContain(name);
				expect(guide).toContain(`| \`${name}\` |`);
			}
			expect(readme).toContain(`${GATE_NAMES.length}개 건강 게이트`);
		});
	});

	describe("qa-z #52/#54: lock staging and link handling", () => {
		test("a symlink planted at the staging name is replaced, not written through", () => {
			const target = join(home, "victim.txt");
			writeFileSync(target, "keep me");
			const lockPath = join(home, "jabbu.lock");
			symlinkSync(target, `${lockPath}.${process.pid}.tmp`);
			const lock = acquireLock(lockPath);
			expect(readFileSync(target, "utf8")).toBe("keep me");
			expect(JSON.parse(readFileSync(lockPath, "utf8")).pid).toBe(process.pid);
			lock.release();
		});

		test("a dangling symlink at the lock path is a LockHeldError naming the fix", () => {
			const lockPath = join(home, "jabbu.lock");
			symlinkSync(join(home, "nowhere"), lockPath);
			expect(() => acquireLock(lockPath)).toThrow(LockHeldError);
			expect(() => acquireLock(lockPath)).toThrow(/not a regular file/);
			expect(readlinkSync(lockPath)).toBe(join(home, "nowhere"));
		});
	});

	describe("qa-z #53: restart marker and symlinks", () => {
		test("write replaces a symlink instead of overwriting its target; take leaves a link alone", () => {
			const target = join(home, "owner-file.txt");
			writeFileSync(target, "owner data");
			const marker = join(home, "restart-notice.json");
			symlinkSync(target, marker);
			const dropped: string[] = [];
			expect(takeRestartMarker(home, (reason) => dropped.push(reason))).toBeUndefined();
			expect(dropped).toEqual(["symlink"]);
			expect(lstatSync(marker).isSymbolicLink()).toBe(true);
			writeRestartMarker(home, { at: 1, threads: ["t"] });
			expect(readFileSync(target, "utf8")).toBe("owner data");
			expect(lstatSync(marker).isFile()).toBe(true);
			expect(takeRestartMarker(home)).toEqual({ at: 1, threads: ["t"] });
		});
	});

	describe("qa-z #57/#66: freeze command and its tmp file", () => {
		test("a home that is a regular file gets a one-line message, not a raw ENOTDIR", async () => {
			const file = join(home, "not-a-home");
			writeFileSync(file, "x");
			let err = "";
			const realWrite = process.stderr.write.bind(process.stderr);
			process.stderr.write = ((chunk: string) => {
				err += chunk;
				return true;
			}) as typeof process.stderr.write;
			let code: number;
			try {
				code = await runCli(["freeze"], { JABBU_HOME: file });
			} finally {
				process.stderr.write = realWrite;
			}
			expect(code).toBe(1);
			expect(err).toContain("(not a directory)");
			expect(err).not.toContain("ENOTDIR");
		});

		test("a hard link at FROZEN.tmp keeps its other name's content", () => {
			const victim = join(home, "victim.txt");
			writeFileSync(victim, "keep me");
			linkSync(victim, `${freezePath(home)}.tmp`);
			writeFreeze(home, { reason: "r", by: "cli", now: 1 });
			expect(readFileSync(victim, "utf8")).toBe("keep me");
			expect(readFreeze(home)?.reason).toBe("r");
		});
	});

	describe("qa-z #63: line helpers are linear", () => {
		test("joinLines collapses newlines and handles 64KB of spaces within 50ms", () => {
			expect(joinLines("a\n  b  \nc")).toBe("a b c");
			const started = performance.now();
			joinLines(`a${" ".repeat(64_000)}b`);
			expect(performance.now() - started).toBeLessThan(50);
		});

		test("64KB of spaces before a non-space tail strips within 50ms; the path group still goes", () => {
			const hostile = `omp: current${" ".repeat(64_000)}x`;
			const started = performance.now();
			expect(stripExtensionPath(hostile)).toBe(hostile);
			expect(performance.now() - started).toBeLessThan(50);
			expect(stripExtensionPath("omp: current (/home/x/ext.ts)")).toBe("omp: current");
			expect(stripExtensionPath("omp: current (~/ext)  ")).toBe("omp: current");
			expect(stripExtensionPath("omp: stale (note)")).toBe("omp: stale (note)");
			expect(stripExtensionPath("a (/x) y)")).toBe("a (/x) y)");
		});
	});
});
