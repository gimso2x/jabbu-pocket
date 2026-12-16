import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
	type OmpCliDeps,
	ompCommand,
	profileAgentDir,
	runProfileSync,
	TRIAL_PROMPT,
	type TrialResult,
} from "../src/cli/omp";
import { syncProfile } from "../src/cli/omp-sync";
import { ConfigError, type JabbuConfig, loadConfig } from "../src/config";
import { countOmpModels } from "../src/daemon/doctor-omp";
import { RESTART_FIELDS } from "../src/daemon/reload";
import { botRpcEnv } from "../src/daemon/run";
import { dispatchEnv, runOmpPrint } from "../src/dispatch/omp";
import { buildDispatchTool } from "../src/dispatch/tool";
import { buildChildEnv } from "../src/omp/env";
import { hostedOmpOverlayPath } from "../src/omp/hosted-overlay";
import type { RunProcessOptions, RunProcessResult } from "../src/omp/process-runner-types";
import { RpcOmpDriver, type RpcOmpDriverOptions } from "../src/omp/rpc-driver";
import { defaultDiskPaths } from "../src/ops/disk-gate";
import { withSkillLock } from "../src/review/skill-io";
import { FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";
import { inlinePromptFile } from "./helpers/prompt-file";
import { trackedTempDir } from "./helpers/tracked-temp-dir";
import { within } from "./helpers/within";

describe("omp-cli", () => {
	let root: string;
	let home: string;
	let userHome: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "jabbu-omp-cli-"));
		home = join(root, "jabbu-home");
		userHome = join(root, "user");
		mkdirSync(home, { mode: 0o700 });
		mkdirSync(userHome);
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function writeConfig(extra: Record<string, unknown> = {}): void {
		writeFileSync(
			join(home, "config.json"),
			JSON.stringify({
				schemaVersion: 1,
				channels: {
					discord: {
						ownerUserId: "100000000000000001",
						applicationId: "600000000000000000",
						botTokenFile: "secrets/bot.token",
					},
				},
				ompExecutable: "/usr/local/bin/omp",
				workspaceDir: "workspace",
				...extra,
			}),
		);
	}

	interface Fake {
		runtime: "ok" | "fail";
		rpc: TrialResult;
		print: RunProcessResult;
		/** `omp --version` answer for `omp status`' global line. */
		version: RunProcessResult;
		models: number | string;
		calls: Array<{ cmd: string[]; opts: RunProcessOptions }>;
		rpcCalls: Array<{ cliPath: string; profile?: string; model?: string }>;
		lines: string[];
	}

	function fake(): Fake {
		return {
			runtime: "ok",
			rpc: { ok: true, detail: "ok" },
			print: { code: 0, stdout: "OK\n", timedOut: false },
			version: { code: 0, stdout: "omp/1.2.3\n", timedOut: false },
			models: 3,
			calls: [],
			rpcCalls: [],
			lines: [],
		};
	}

	/** `OmpCliDeps` over a fake omp: the runtime check, the RPC turn and `omp -p` answer from `f`. */
	function deps(
		f: Fake,
		env: Record<string, string> = { HOME: userHome, PATH: "/usr/bin", PI_CODING_AGENT_DIR: "/inherited/agent" },
	): OmpCliDeps {
		const config = existsSync(join(home, "config.json")) ? loadConfig(home, { checkTokens: false }) : undefined;
		return {
			homeDir: home,
			...(config === undefined ? {} : { config }),
			env,
			run: async (cmd, opts) => {
				f.calls.push({ cmd, opts });
				if (cmd[1] === "-p") return f.print;
				if (cmd[1] === "--version") return f.version;
				throw new Error(`unexpected command ${cmd.join(" ")}`);
			},
			runtimeCheck: async () =>
				f.runtime === "ok"
					? undefined
					: {
							code: "omp_executable_missing",
							detail: "version=unrecognized exit=1",
							message: "omp --version did not answer",
						},
			rpcTrial: async (input) => {
				f.rpcCalls.push(input);
				return f.rpc;
			},
			countModels: async () => f.models,
			out: (line) => f.lines.push(line),
			now: () => 1_000,
		};
	}

	const omp = (f: Fake, ...args: string[]) => ompCommand(args, home, {}, deps(f));
	const TRIAL_STAGES = ["runtime", "rpc", "print-exit", "print-timeout", "print-no-ok"] as const;

	describe("jabbu-pocket omp trial", () => {
		test("all three stages pass: exit 0, run against config ompExecutable with the bot env", async () => {
			writeConfig({ ompProfile: "jabbu", model: "zai/glm-5" });
			const f = fake();
			expect(await omp(f, "trial")).toBe(0);
			expect(f.rpcCalls).toHaveLength(1);
			expect(f.rpcCalls[0]).toMatchObject({ cliPath: "/usr/local/bin/omp", profile: "jabbu", model: "zai/glm-5" });
			const print = f.calls.filter((c) => c.cmd[1] === "-p");
			expect(print).toHaveLength(1);
			expect(print[0]?.cmd).toEqual(["/usr/local/bin/omp", "-p", "--no-title", "--model", "zai/glm-5", TRIAL_PROMPT]);
			expect(print[0]?.opts.env?.OMP_PROFILE).toBe("jabbu");
			expect(print[0]?.opts.env).not.toHaveProperty("PI_CODING_AGENT_DIR");
			expect(print[0]?.opts.timeoutMs).toBe(120_000);
			expect(f.lines).toEqual([
				"omp_trial stage=runtime ok=true",
				"omp_trial stage=rpc ok=true",
				"omp_trial stage=print ok=true",
				"omp_trial ok executable=/usr/local/bin/omp",
			]);
		});

		for (const stage of TRIAL_STAGES) {
			test(`a failing ${stage} stage exits 1 with the stage and the log tail, and skips the later stages`, async () => {
				writeConfig({});
				const f = fake();
				if (stage === "runtime") f.runtime = "fail";
				if (stage === "rpc") f.rpc = { ok: false, detail: "no answer within 120s" };
				if (stage === "print-exit") f.print = { code: 3, stdout: "boom", timedOut: false };
				if (stage === "print-timeout") f.print = { code: null, stdout: "", timedOut: true };
				if (stage === "print-no-ok") f.print = { code: 0, stdout: "NOPE", timedOut: false };
				expect(await omp(f, "trial")).toBe(1);
				const text = f.lines.join("\n");
				const failed = stage.startsWith("print") ? "print" : stage;
				expect(text).toContain(`omp trial failed: ${failed} (/usr/local/bin/omp)`);
				expect(text).not.toContain("omp_trial ok");
				expect(f.rpcCalls.length).toBe(stage === "runtime" ? 0 : 1);
				expect(f.calls.length).toBe(stage === "runtime" || stage === "rpc" ? 0 : 1);
				if (stage === "runtime") expect(text).toContain("omp --version did not answer");
				if (stage === "rpc") expect(text).toContain("no answer within 120s");
				if (stage === "print-exit") expect(text).toContain("exit=3");
				if (stage === "print-timeout") expect(text).toContain("timeout after 120s");
				if (stage === "print-no-ok") expect(text).toContain("no OK in the answer");
			});
		}

		test("a Korean yes(네) answer passes the print stage too", async () => {
			writeConfig({});
			const f = fake();
			f.print = { code: 0, stdout: "네", timedOut: false };
			expect(await omp(f, "trial")).toBe(0);
			expect(f.lines.at(-1)).toBe("omp_trial ok executable=/usr/local/bin/omp");
		});

		test("--executable <abs path> trials that omp instead of config ompExecutable (all three stages)", async () => {
			writeConfig({ model: "zai/glm-5" });
			const f = fake();
			expect(await omp(f, "trial", "--executable", "/opt/global/omp")).toBe(0);
			expect(f.rpcCalls[0]?.cliPath).toBe("/opt/global/omp");
			expect(f.calls.find((c) => c.cmd[1] === "-p")?.cmd[0]).toBe("/opt/global/omp");
			expect(f.lines.at(-1)).toBe("omp_trial ok executable=/opt/global/omp");
			f.lines.length = 0;
			f.print = { code: 3, stdout: "boom", timedOut: false };
			expect(await omp(f, "trial", "--executable", "/opt/global/omp")).toBe(1);
			expect(f.lines.join("\n")).toContain("omp trial failed: print (/opt/global/omp)");
			for (const args of [
				["trial", "--executable", "relative/omp"],
				["status", "--executable", "/opt/global/omp"],
			]) {
				expect(await omp(f, ...args)).toBe(2);
			}
		});

		test("a home without config.json cannot be trialled; the removed pin commands and extra words are usage errors", async () => {
			const f = fake();
			expect(await omp(f, "trial")).toBe(1);
			expect(f.lines.join("\n")).toContain("no config.json");
			for (const args of [["trial", "x"], ["install", "18.18.9"], ["use", "18.18.9"], ["rollback"], ["prune"]]) {
				expect(await omp(f, ...args)).toBe(2);
			}
		});
	});

	describe("AC-6b: login check and profile-aware doctor/gates", () => {
		test("omp status fails when the omp reads no login (models=0), passes with models", async () => {
			writeConfig({ ompProfile: "jabbu" });
			const f = fake();
			f.models = 0;
			expect(await omp(f, "status")).toBe(1);
			expect(f.lines.join("\n")).toContain("login fail models=0");
			f.models = "omp models exited 1";
			expect(await omp(f, "status")).toBe(1);
			f.lines.length = 0;
			f.models = 5;
			expect(await omp(f, "status")).toBe(0);
			expect(f.lines).toContain("ompExecutable=/usr/local/bin/omp");
			expect(f.lines).toContain("login ok models=5");
			expect(f.lines.some((l) => l.startsWith(`profile=jabbu dir=${profileAgentDir(userHome, "jabbu")}`))).toBe(true);
			expect(f.lines).toContain(
				"last_sync=never pending_changes=unknown (source agent dir /inherited/agent does not exist)",
			);
			expect(f.lines.some((l) => /current|previous|installed/.test(l))).toBe(false);
		});

		test("omp status shows last_sync=never for a torn stamp (r38 F8)", async () => {
			writeConfig({ ompProfile: "jabbu" });
			const f = fake();
			// A torn stamp (no parseable ts=) reads as never, not as raw garbage.
			mkdirSync(join(home, "omp"), { recursive: true });
			writeFileSync(join(home, "omp", "last-sync"), "2026-11-12T00:00:00.000Z changed=\n");
			expect(await omp(f, "status")).toBe(0);
			expect(f.lines).toContain(
				"last_sync=never pending_changes=unknown (source agent dir /inherited/agent does not exist)",
			);
		});

		test("omp status without a config checks the omp on PATH, and fails when there is none", async () => {
			const f = fake();
			expect(await ompCommand(["status"], home, {}, deps(f, { HOME: userHome, PATH: "/nonexistent" }))).toBe(1);
			expect(f.lines).toContain("global=none");
			expect(f.lines.join("\n")).toContain("login fail: no omp");
		});

		test("omp status reports unknown when the global omp's --version fails (r40 F2)", async () => {
			writeConfig({ ompProfile: "jabbu" });
			const bin = join(root, "fakebin");
			mkdirSync(bin);
			const ompPath = join(bin, "omp");
			writeFileSync(ompPath, "#!/bin/sh\nexit 0\n");
			chmodSync(ompPath, 0o755);
			const f = fake();
			// --version prints a version but exits 1: the global line must not report it as healthy.
			f.version = { code: 1, stdout: "omp/9.9.9\n", timedOut: false };
			const d = deps(f, { HOME: userHome, PATH: bin, PI_CODING_AGENT_DIR: "/inherited/agent" });
			expect(await ompCommand(["status"], home, {}, d)).toBe(0);
			expect(f.lines).toContain(`global=unknown (${ompPath}: --version failed)`);
			expect(f.lines.some((l) => l.startsWith("global=omp/9.9.9"))).toBe(false);
			// A zero exit with empty output is unknown too, not a bare `global= (path)`.
			f.version = { code: 0, stdout: "", timedOut: false };
			f.lines.length = 0;
			expect(await ompCommand(["status"], home, {}, d)).toBe(0);
			expect(f.lines).toContain(`global=unknown (${ompPath}: --version failed)`);
			expect(f.lines.some((l) => /^global= \(/.test(l))).toBe(false);
			// A clean --version still reports its first line.
			f.version = { code: 0, stdout: "omp/1.2.3\n", timedOut: false };
			f.lines.length = 0;
			expect(await ompCommand(["status"], home, {}, d)).toBe(0);
			expect(f.lines).toContain(`global=omp/1.2.3 (${ompPath})`);
		});

		test("countOmpModels (doctor) gives the child OMP_PROFILE and drops PI_CODING_AGENT_DIR", async () => {
			const script = join(root, "omp-models");
			writeFileSync(
				script,
				'#!/bin/sh\nif [ "$OMP_PROFILE" = jabbu ] && [ -z "$PI_CODING_AGENT_DIR" ]; then echo \'{"models":[{"id":"a"},{"id":"b"}]}\'; else echo \'{"models":[]}\'; fi\n',
			);
			chmodSync(script, 0o755);
			const base = { PATH: "/usr/bin:/bin", PI_CODING_AGENT_DIR: "/inherited/agent" };
			expect(await countOmpModels(script, 10_000, "jabbu", base)).toBe(2);
			expect(await countOmpModels(script, 10_000, undefined, base)).toBe(0);
			// A failing models probe carries the first stderr line, so a broken login names its reason (r40 F3).
			const failing = join(root, "omp-models-fail");
			writeFileSync(failing, '#!/bin/sh\necho "provider login expired: re-run omp login" >&2\nexit 1\n');
			chmodSync(failing, 0o755);
			expect(await countOmpModels(failing, 10_000, "jabbu", base)).toBe(
				"omp models exited 1: provider login expired: re-run omp login",
			);
		});

		test("the disk gate's default paths include the profile agent dir", () => {
			mkdirSync(join(userHome, ".omp", "agent"), { recursive: true });
			mkdirSync(profileAgentDir(userHome, "jabbu"), { recursive: true });
			expect(defaultDiskPaths(home, undefined, userHome)).toEqual([home, join(userHome, ".omp", "agent")]);
			expect(defaultDiskPaths(home, "jabbu", userHome)).toEqual([
				home,
				join(userHome, ".omp", "agent"),
				profileAgentDir(userHome, "jabbu"),
			]);
		});
	});

	describe("AC-5: jabbu-pocket omp sync", () => {
		let source: string;
		let target: string;
		let shared: string;

		function sqlite(path: string, value: string): void {
			mkdirSync(dirname(path), { recursive: true });
			const db = new Database(path, { create: true });
			db.run("PRAGMA journal_mode=WAL");
			db.run("CREATE TABLE IF NOT EXISTS m (v TEXT)");
			db.run("INSERT INTO m VALUES (?)", [value]);
			db.close();
		}
		const rows = (path: string): string[] => {
			const db = new Database(path, { readonly: true });
			try {
				return db
					.query<{ v: string }, []>("SELECT v FROM m ORDER BY rowid")
					.all()
					.map((r) => r.v);
			} finally {
				db.close();
			}
		};
		const put = (path: string, text: string): void => {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, text);
		};
		/**
		 * A child process holding `BEGIN EXCLUSIVE` on `db`, returned once it says the lock is held. It commits after
		 * `holdMs` (when > 0) or when its stdin closes.
		 */
		async function lockDb(db: string, holdMs: number): Promise<Bun.Subprocess<"pipe", "pipe", "ignore">> {
			const script = join(root, "hold-lock.ts");
			writeFileSync(
				script,
				`import { Database } from "bun:sqlite";\nconst db = new Database(Bun.argv[2] as string);\ndb.run("BEGIN EXCLUSIVE");\nprocess.stdout.write("locked\\n");\nconst holdMs = Number(Bun.argv[3]);\nif (holdMs > 0) await Bun.sleep(holdMs);\nelse for await (const _ of Bun.stdin.stream()) {}\ndb.run("COMMIT");\ndb.close();\n`,
			);
			const child = Bun.spawn([process.execPath, script, db, String(holdMs)], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "ignore",
			});
			const reader = child.stdout.getReader();
			const first = await within(reader.read(), 10_000, "the locker child to take the lock");
			reader.releaseLock();
			expect(new TextDecoder().decode(first.value)).toBe("locked\n");
			return child;
		}

		beforeEach(() => {
			source = join(userHome, ".omp", "agent");
			target = profileAgentDir(userHome, "jabbu");
			shared = join(userHome, ".local", "share", "omp-sync", "skills", "s1");
			put(join(shared, "SKILL.md"), "shared skill\n");
			put(join(source, "RULES.md"), "rules\n");
			put(join(source, "RULES.md.bak-1"), "old rules\n");
			put(join(source, "models.yml"), "models: {}\n");
			put(join(source, "mcp.json"), "{}\n");
			put(join(source, "extensions", "a", "index.ts"), "export {};\n");
			put(join(source, "extensions", "a", "index.ts.bak"), "old\n");
			mkdirSync(join(source, "skills"), { recursive: true });
			symlinkSync("../../../.local/share/omp-sync/skills/s1", join(source, "skills", "s1"));
			symlinkSync("../nowhere", join(source, "skills", "broken"));
			put(
				join(source, "config.yml"),
				`extensions:\n  - ~/.omp/agent/extensions/omp-ulw\n  - ${source}/extensions/b\nkeep: ~/.omp/agentx/no\nlast: "~/.omp/agent"\n`,
			);
			put(join(source, "agent.db"), "login");
			put(join(source, "agent.db-wal"), "wal");
			put(join(source, "managed-skills", "m1", "SKILL.md"), "m1 v1\n");
			put(join(source, "managed-skills", "m2", "SKILL.md"), "m2 v1\n");
			sqlite(join(source, "memories", "mnemopi", "mnemopi.db"), "owner-1");
			sqlite(join(source, "memories", "mnemopi", "banks", "b1", "mnemopi.db"), "bank-1");
			put(join(source, "sessions", "x.jsonl"), "{}\n");
			put(join(source, "history.db"), "h");
			put(join(source, "models.db"), "m");
			writeConfig({ ompProfile: "jabbu" });
		});

		function sync(init = false): { code: number; lines: string[] } {
			const lines: string[] = [];
			const code = runProfileSync({
				homeDir: home,
				profile: "jabbu",
				env: { HOME: userHome },
				...(init ? { init: true } : {}),
				out: (line) => lines.push(line),
				now: () => Date.UTC(2026, 10, 12),
			});
			return { code, lines };
		}

		test("--init: mirrors, rewrites config.yml, absolute links, login links, managed skills and memory once", () => {
			const first = sync(true);
			expect(first.lines.at(-1)).toBe(`omp_profile_sync changed=${first.code}`);
			expect(first.code).toBeGreaterThan(0);
			expect(lstatSync(target).mode & 0o777).toBe(0o700);
			for (const rel of ["RULES.md", "models.yml", "mcp.json", "extensions/a/index.ts"]) {
				expect(readFileSync(join(target, rel), "utf8")).toBe(readFileSync(join(source, rel), "utf8"));
			}
			for (const rel of ["RULES.md.bak-1", "extensions/a/index.ts.bak", "sessions", "history.db", "models.db"]) {
				expect(existsSync(join(target, rel))).toBe(false);
			}
			const config = readFileSync(join(target, "config.yml"), "utf8");
			expect(config).toContain(`  - ${target}/extensions/omp-ulw\n`);
			expect(config).toContain(`  - ${target}/extensions/b\n`);
			expect(config).toContain("keep: ~/.omp/agentx/no\n");
			expect(config).toContain(`last: "${target}"`);
			expect(config).not.toContain(".omp/agent/");
			const s1 = join(target, "skills", "s1");
			expect(lstatSync(s1).isSymbolicLink()).toBe(true);
			expect(isAbsolute(readlinkSync(s1))).toBe(true);
			expect(readlinkSync(s1)).toBe(realpathSync(shared));
			expect(readFileSync(join(s1, "SKILL.md"), "utf8")).toBe("shared skill\n");
			expect(existsSync(join(target, "skills", "broken"))).toBe(false);
			expect(first.lines.some((l) => l.startsWith("warn skipped broken link skills/broken"))).toBe(true);
			for (const name of ["agent.db", "agent.db-shm", "agent.db-wal"]) {
				const stat = lstatSync(join(target, name));
				expect(stat.isSymbolicLink()).toBe(true);
				expect(stat.isFile()).toBe(false);
				expect(readlinkSync(join(target, name))).toBe(join(source, name));
			}
			expect(readFileSync(join(target, "managed-skills", "m1", "SKILL.md"), "utf8")).toBe("m1 v1\n");
			expect(rows(join(target, "memories", "mnemopi", "mnemopi.db"))).toEqual(["owner-1"]);
			expect(rows(join(target, "memories", "mnemopi", "banks", "b1", "mnemopi.db"))).toEqual(["bank-1"]);
			expect(readFileSync(join(home, "omp", "last-sync"), "utf8")).toContain("2026-11-12T00:00:00.000Z");

			// Same input again: nothing to do, with or without --init.
			const quiet = ["warn skipped broken link skills/broken -> ../nowhere", "omp_profile_sync changed=0"];
			expect(sync().lines).toEqual(quiet);
			expect(sync(true).lines).toEqual(quiet);
		});

		test("r36 F5: --init on a corrupt memory db names the file instead of a raw SQLiteError", () => {
			const corrupt = join(source, "memories", "mnemopi", "mnemopi.db");
			writeFileSync(corrupt, "garbage-not-a-database-bytes");
			expect(() => syncProfile({ source, target, userHome, init: true })).toThrow(
				`cannot copy ${corrupt}: file is not a database`,
			);
		});

		test("a failed memory copy does not claim the memory was copied (r38 F3)", () => {
			// A bank the profile has no db for yet, holding bytes that are not a database: the bank vacuum fails there.
			const srcBankDb = join(source, "memories", "mnemopi", "banks", "b2", "mnemopi.db");
			mkdirSync(dirname(srcBankDb), { recursive: true });
			writeFileSync(srcBankDb, "garbage-not-a-database-bytes");
			let caught: unknown;
			try {
				syncProfile({ source, target, userHome, init: true });
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(Error);
			const partial =
				typeof caught === "object" && caught !== null && "partialSyncResult" in caught
					? caught.partialSyncResult
					: undefined;
			const changed =
				typeof partial === "object" && partial !== null && "changed" in partial && Array.isArray(partial.changed)
					? partial.changed
					: [];
			expect(changed).not.toContain("copied memories/mnemopi (banks=1)");
			expect(existsSync(join(target, "memories", "mnemopi", "banks", "b2", "mnemopi.db"))).toBe(false);
		});

		test("a bank added after the first --init reaches the profile on the next --init (r38 F4)", () => {
			sync(true);
			// The owner created a second bank after the first init; the bot added a memory row of its own.
			sqlite(join(source, "memories", "mnemopi", "banks", "b2", "mnemopi.db"), "bank-2");
			sqlite(join(target, "memories", "mnemopi", "mnemopi.db"), "bot-1");
			const { code, lines } = sync(true);
			expect(code).toBeGreaterThan(0);
			expect(lines).toContain("copied memories/mnemopi (banks=1)");
			expect(rows(join(target, "memories", "mnemopi", "banks", "b2", "mnemopi.db"))).toEqual(["bank-2"]);
			// The existing main db and bank are untouched: the bot's memory and the first bank stay.
			expect(rows(join(target, "memories", "mnemopi", "mnemopi.db"))).toEqual(["owner-1", "bot-1"]);
			expect(rows(join(target, "memories", "mnemopi", "banks", "b1", "mnemopi.db"))).toEqual(["bank-1"]);
			expect(sync(true).code).toBe(0);
		});

		test("a bank that gains a second .db after the first --init gets it on the next --init (r52 F6)", () => {
			sync(true);
			// The owner's bank gained a second store after the first init; the bot added a row to its own copy.
			sqlite(join(source, "memories", "mnemopi", "banks", "b1", "extra.db"), "extra-1");
			sqlite(join(target, "memories", "mnemopi", "banks", "b1", "mnemopi.db"), "bot-bank-1");
			const { code, lines } = sync(true);
			expect(code).toBeGreaterThan(0);
			expect(lines).toContain("copied memories/mnemopi (banks=1)");
			expect(rows(join(target, "memories", "mnemopi", "banks", "b1", "extra.db"))).toEqual(["extra-1"]);
			// The existing bank db is untouched: the bot's row stays.
			expect(rows(join(target, "memories", "mnemopi", "banks", "b1", "mnemopi.db"))).toEqual(["bank-1", "bot-bank-1"]);
			expect(sync(true).code).toBe(0);
			// And a valid second db is never recopied either: a bot row in it survives the next --init.
			sqlite(join(target, "memories", "mnemopi", "banks", "b1", "extra.db"), "bot-extra-1");
			expect(sync(true).code).toBe(0);
			expect(rows(join(target, "memories", "mnemopi", "banks", "b1", "extra.db"))).toEqual(["extra-1", "bot-extra-1"]);
		});

		test("a symlinked source bank whose target is a real directory is followed on --init (r52 F7)", () => {
			const elsewhere = join(root, "elsewhere-bank");
			sqlite(join(elsewhere, "mnemopi.db"), "bank-2");
			put(join(elsewhere, "notes.txt"), "bank notes\n");
			symlinkSync(elsewhere, join(source, "memories", "mnemopi", "banks", "b2"));
			const { code, lines } = sync(true);
			expect(code).toBeGreaterThan(0);
			expect(rows(join(target, "memories", "mnemopi", "banks", "b2", "mnemopi.db"))).toEqual(["bank-2"]);
			expect(readFileSync(join(target, "memories", "mnemopi", "banks", "b2", "notes.txt"), "utf8")).toBe(
				"bank notes\n",
			);
			expect(lines.some((l) => l.includes("skipped symlinked bank"))).toBe(false);
		});

		test("a symlinked source bank with no real directory target is warned about and skipped (r52 F7)", () => {
			symlinkSync(join(root, "nowhere"), join(source, "memories", "mnemopi", "banks", "b2"));
			const fileTarget = join(root, "file-bank.txt");
			writeFileSync(fileTarget, "not a dir\n");
			symlinkSync(fileTarget, join(source, "memories", "mnemopi", "banks", "b3"));
			const { code, lines } = sync(true);
			expect(code).toBeGreaterThan(0);
			expect(lines.some((l) => l.startsWith("warn skipped symlinked bank b2"))).toBe(true);
			expect(lines.some((l) => l.startsWith("warn skipped symlinked bank b3"))).toBe(true);
			expect(existsSync(join(target, "memories", "mnemopi", "banks", "b2"))).toBe(false);
			expect(existsSync(join(target, "memories", "mnemopi", "banks", "b3"))).toBe(false);
			// The real bank still copies, and the warning repeats on a later sync instead of silently succeeding.
			expect(rows(join(target, "memories", "mnemopi", "banks", "b1", "mnemopi.db"))).toEqual(["bank-1"]);
			expect(sync(true).lines.some((l) => l.startsWith("warn skipped symlinked bank b2"))).toBe(true);
		});

		test("a destination db that fails validation with an I/O error fails the sync loudly instead of being overwritten (r52 F5)", () => {
			sync(true);
			// The destination main db is a directory: opening it as SQLite fails with SQLITE_IOERR, not corruption —
			// the old code treated any non-locked failure as corrupt and vacuumed over it (which then failed at the
			// rename instead). The directory is non-empty so dbValid's 0-byte check cannot swallow the open error:
			// an empty directory reports size 0 on some filesystems.
			const dstMain = join(target, "memories", "mnemopi", "mnemopi.db");
			rmSync(dstMain);
			mkdirSync(dstMain);
			writeFileSync(join(dstMain, "keep.txt"), "keep\n");
			expect(() => syncProfile({ source, target, userHome, init: true })).toThrow("disk I/O error");
			expect(lstatSync(dstMain).isDirectory()).toBe(true);
			expect(readFileSync(join(dstMain, "keep.txt"), "utf8")).toBe("keep\n");
			expect(readdirSync(join(target, "memories", "mnemopi")).some((n) => n.includes(".tmp-"))).toBe(false);
		});

		test("a torn bank companion is re-copied on the next --init (r40 F4)", () => {
			put(join(source, "memories", "mnemopi", "banks", "b1", "meta.json"), '{"bank":"b1"}\n');
			sync(true);
			const dstMeta = join(target, "memories", "mnemopi", "banks", "b1", "meta.json");
			expect(readFileSync(dstMeta, "utf8")).toBe('{"bank":"b1"}\n');
			// Wedge the profile the way a killed copy would: a truncated companion behind a valid bank db.
			writeFileSync(dstMeta, '{"ban');
			const { code, lines } = sync(true);
			expect(code).toBeGreaterThan(0);
			expect(lines).toContain("copied memories/mnemopi (banks=1)");
			expect(readFileSync(dstMeta, "utf8")).toBe('{"bank":"b1"}\n');
			// The recovery converges: a second sync has nothing to do.
			expect(sync(true).code).toBe(0);
		});

		test("r45 F3: --init does not copy a bank sidecar through a symlink at its destination", () => {
			put(join(source, "memories", "mnemopi", "banks", "b1", "notes.json"), "sidecar\n");
			const sentinel = join(root, "sentinel.txt");
			writeFileSync(sentinel, "do not touch\n");
			const dstBank = join(target, "memories", "mnemopi", "banks", "b1");
			mkdirSync(dstBank, { recursive: true });
			symlinkSync(sentinel, join(dstBank, "notes.json"));
			sync(true);
			expect(readFileSync(sentinel, "utf8")).toBe("do not touch\n");
			const dst = join(dstBank, "notes.json");
			expect(lstatSync(dst).isSymbolicLink()).toBe(false);
			expect(lstatSync(dst).isFile()).toBe(true);
			expect(readFileSync(dst, "utf8")).toBe("sidecar\n");
		});

		test("a sync racing the owner's write waits out the lock instead of failing instantly (r38 F2)", async () => {
			// A rollback-journal db: in WAL mode a reader never blocks on the writer, so the lock only bites here.
			const srcDb = join(source, "memories", "mnemopi", "mnemopi.db");
			rmSync(srcDb);
			const writer = new Database(srcDb, { create: true });
			writer.run("CREATE TABLE m (v TEXT)");
			writer.run("INSERT INTO m VALUES (?)", ["owner-1"]);
			writer.close();
			// The child releases the lock on its own 150 ms after taking it, while the synchronous sync below is
			// already waiting on it: failing instantly would throw SQLITE_BUSY instead of copying.
			const child = await lockDb(srcDb, 150);
			try {
				const { code } = sync(true);
				expect(code).toBeGreaterThan(0);
				expect(rows(join(target, "memories", "mnemopi", "mnemopi.db"))).toEqual(["owner-1"]);
			} finally {
				await child.exited;
			}
			expect(child.exitCode).toBe(0);
		});

		test("a locked-but-healthy destination db is never overwritten (r43 F4)", async () => {
			sync(true);
			// The bot added a memory row of its own; the db is in rollback-journal mode so a writer's lock bites readers.
			sqlite(join(target, "memories", "mnemopi", "mnemopi.db"), "bot-1");
			const dstDb = join(target, "memories", "mnemopi", "mnemopi.db");
			const journal = new Database(dstDb);
			journal.run("PRAGMA journal_mode=DELETE");
			journal.close();
			// Held until the test closes the child's stdin, so the lock outlasts the busy_timeout whatever the load.
			const child = await lockDb(dstDb, 0);
			try {
				// dbValid waits out the busy_timeout (shortened from the default 5 s), then reads the lock as "live,
				// not corrupt": nothing is copied.
				const result = syncProfile({ source, target, userHome, init: true, busyTimeoutMs: 100 });
				expect(result.changed).toEqual([]);
			} finally {
				child.stdin.end();
				await child.exited;
			}
			expect(child.exitCode).toBe(0);
			expect(rows(dstDb)).toEqual(["owner-1", "bot-1"]);
		});

		test("a failed memory copy leaves the destination's sidecars alone (r43 F3)", () => {
			sync(true);
			// The destination main db is a directory, so the rename cannot land; its -wal sidecar must survive the
			// failed copy — the old code deleted it before the rename.
			const dstMain = join(target, "memories", "mnemopi", "mnemopi.db");
			rmSync(dstMain);
			mkdirSync(dstMain);
			const sidecar = `${dstMain}-wal`;
			writeFileSync(sidecar, "old-wal-pages");
			expect(() => syncProfile({ source, target, userHome, init: true })).toThrow();
			expect(readFileSync(sidecar, "utf8")).toBe("old-wal-pages");
			expect(readdirSync(join(target, "memories", "mnemopi")).some((n) => n.includes(".tmp-"))).toBe(false);
		});

		test("non-db bank files copy atomically and are not recopied when identical (r43 F5)", () => {
			const srcNotes = join(source, "memories", "mnemopi", "banks", "b1", "notes.txt");
			put(srcNotes, "owner notes\n");
			sync(true);
			const dstNotes = join(target, "memories", "mnemopi", "banks", "b1", "notes.txt");
			expect(readFileSync(dstNotes, "utf8")).toBe("owner notes\n");
			expect(readdirSync(join(target, "memories", "mnemopi", "banks", "b1")).some((n) => n.includes(".tmp-"))).toBe(
				false,
			);
			// A partial copy left the bank db missing but the notes file intact: the next --init recopies the db and
			// leaves the identical notes file untouched (same mtime), instead of clobbering it in place.
			rmSync(join(target, "memories", "mnemopi", "banks", "b1", "mnemopi.db"));
			const mtime = statSync(dstNotes).mtimeMs;
			sync(true);
			expect(readFileSync(dstNotes, "utf8")).toBe("owner notes\n");
			expect(statSync(dstNotes).mtimeMs).toBe(mtime);
			expect(rows(join(target, "memories", "mnemopi", "banks", "b1", "mnemopi.db"))).toEqual(["bank-1"]);
			// A truncated notes file is replaced with the full contents, not left torn.
			writeFileSync(dstNotes, "owner no");
			rmSync(join(target, "memories", "mnemopi", "banks", "b1", "mnemopi.db"));
			sync(true);
			expect(readFileSync(dstNotes, "utf8")).toBe("owner notes\n");
		});

		test("a dry run with a missing profile dir lists every change instead of just 'created' (r38 F8)", () => {
			const listed = syncProfile({ source, target, userHome, dryRun: true });
			expect(listed.changed).toContain(`created ${target}`);
			expect(listed.changed).toContain("copied RULES.md");
			expect(listed.changed).toContain("copied managed-skills/m1/SKILL.md");
			expect(listed.changed).toContain("copied config.yml (agent paths rewritten)");
			expect(listed.changed).toContain(`linked agent.db -> ${join(source, "agent.db")}`);
			expect(existsSync(target)).toBe(false);
			// The dry-run list is exactly what the real sync applies.
			const applied = syncProfile({ source, target, userHome });
			expect([...listed.changed].sort()).toEqual([...applied.changed].sort());
			expect([...listed.warnings].sort()).toEqual([...applied.warnings].sort());
		});

		test("a stamp write failure warns instead of failing a sync that applied (r38 F8)", () => {
			// last-sync is a directory, so the atomic stamp rename cannot land.
			mkdirSync(join(home, "omp", "last-sync"), { recursive: true });
			const { code, lines } = sync(true);
			expect(code).toBeGreaterThan(0);
			expect(lines.some((l) => l.startsWith("warn last-sync stamp not written"))).toBe(true);
			expect(lines.at(-1)).toBe(`omp_profile_sync changed=${code}`);
			expect(lstatSync(join(home, "omp", "last-sync")).isDirectory()).toBe(true);
			expect(readdirSync(join(home, "omp")).filter((name) => name.includes(".tmp-"))).toEqual([]);
		});

		test("a successful sync writes last-sync in the validated ts= shape (r38 F8)", () => {
			const { code } = sync(true);
			expect(code).toBeGreaterThan(0);
			expect(readFileSync(join(home, "omp", "last-sync"), "utf8")).toBe(
				`ts=2026-11-12T00:00:00.000Z changed=${code}\n`,
			);
		});

		test("a corrupt partial memory db from a failed init recovers on the next --init (r38 F1)", () => {
			sync(true);
			// Wedge the profile the way a mid-copy failure would: a truncated main db and a corrupt bank db.
			const dstMain = join(target, "memories", "mnemopi", "mnemopi.db");
			const dstBank = join(target, "memories", "mnemopi", "banks", "b1", "mnemopi.db");
			writeFileSync(dstMain, Buffer.alloc(16_384, 0x58));
			writeFileSync(dstBank, "not a database");
			const { code } = sync(true);
			expect(code).toBeGreaterThan(0);
			expect(rows(dstMain)).toEqual(["owner-1"]);
			expect(rows(dstBank)).toEqual(["bank-1"]);
			// The recovery converges: a second sync has nothing to do.
			expect(sync(true).code).toBe(0);
			// A 0-byte main db is the other failure shape (the first write never landed): it recovers too.
			writeFileSync(dstMain, "");
			expect(sync(true).code).toBeGreaterThan(0);
			expect(rows(dstMain)).toEqual(["owner-1"]);
		});

		test("a failed memory vacuum leaves no partial db or temp file behind (r38 F1)", async () => {
			// A source db bigger than the child's file-size cap: the VACUUM INTO dies mid-write. The cap (128 x 512-byte
			// blocks = 64 KiB) still fits the 32 KiB -shm a WAL bank db recreates on open, so the bank copies and only
			// the 200 KiB main db fails.
			const srcDb = join(source, "memories", "mnemopi", "mnemopi.db");
			rmSync(srcDb);
			const big = new Database(srcDb, { create: true });
			big.run("CREATE TABLE m (v TEXT)");
			big.run("INSERT INTO m VALUES (?)", ["x".repeat(200_000)]);
			big.close();
			const script = join(root, "sync-under-limit.ts");
			writeFileSync(
				script,
				`import { syncProfile } from ${JSON.stringify(join(import.meta.dir, "..", "src", "cli", "omp-sync.ts"))};\nconst [src, dst, userHome] = Bun.argv.slice(2);\ntry {\n\tsyncProfile({ source: src as string, target: dst as string, userHome: userHome as string, init: true });\n} catch (error) {\n\tconsole.error(error instanceof Error ? error.message : String(error));\n\tprocess.exit(1);\n}\n`,
			);
			const child = Bun.spawn(
				["/bin/sh", "-c", `ulimit -f 128; exec "${process.execPath}" "$@"`, "sh", script, source, target, userHome],
				{ stdout: "pipe", stderr: "pipe" },
			);
			const [exitCode, out, err] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(exitCode).toBe(1);
			expect(err).toContain("disk I/O error");
			expect(out).toBe("");
			// The small bank copied fine; the main db never landed, and no temp file is left behind.
			const dstDir = join(target, "memories", "mnemopi");
			expect(rows(join(dstDir, "banks", "b1", "mnemopi.db"))).toEqual(["bank-1"]);
			expect(existsSync(join(dstDir, "mnemopi.db"))).toBe(false);
			expect(readdirSync(dstDir).filter((name) => name.includes(".tmp-"))).toEqual([]);
		});

		test("a failed config.yml write keeps the old config and does not claim the copy (r40 F1)", async () => {
			sync(true);
			const dstConfig = join(target, "config.yml");
			const old = readFileSync(dstConfig, "utf8");
			// A changed source config, so the sync has a config write to attempt; every other file is already in sync.
			put(join(source, "config.yml"), `extensions:\n  - ${source}/extensions/c\n`);
			const script = join(root, "sync-config-under-limit.ts");
			writeFileSync(
				script,
				`import { syncProfile } from ${JSON.stringify(join(import.meta.dir, "..", "src", "cli", "omp-sync.ts"))};\nconst [src, dst, userHome] = Bun.argv.slice(2);\ntry {\n\tsyncProfile({ source: src as string, target: dst as string, userHome: userHome as string });\n} catch (error) {\n\tconst partial = (error as { partialSyncResult?: unknown }).partialSyncResult;\n\tconsole.log(JSON.stringify(partial ?? null));\n\tprocess.exit(1);\n}\n`,
			);
			const child = Bun.spawn(
				["/bin/sh", "-c", `ulimit -f 0; exec "${process.execPath}" "$@"`, "sh", script, source, target, userHome],
				{ stdout: "pipe", stderr: "pipe" },
			);
			const [exitCode, out] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(exitCode).toBe(1);
			// The old config survives byte-for-byte, the partial record never claims the copy happened, and no
			// temp file is left behind: the atomic write failed before the rename.
			expect(readFileSync(dstConfig, "utf8")).toBe(old);
			const partial = JSON.parse(out) as { changed: string[] };
			expect(partial.changed).not.toContain("copied config.yml (agent paths rewritten)");
			expect(readdirSync(target).filter((name) => name.includes(".tmp-"))).toEqual([]);
		});

		test("a live source journal file is not copied into a bank (r38 F1)", () => {
			// A journal next to the db being vacuumed itself breaks the readonly open (SQLite tries to recover it), so
			// the filter's case is a journal for another db in the same bank dir.
			put(join(source, "memories", "mnemopi", "banks", "b1", "other.db-journal"), "journal\n");
			put(join(source, "memories", "mnemopi", "banks", "b1", "notes.db-wal"), "wal\n");
			expect(sync(true).code).toBeGreaterThan(0);
			expect(existsSync(join(target, "memories", "mnemopi", "banks", "b1", "other.db-journal"))).toBe(false);
			expect(existsSync(join(target, "memories", "mnemopi", "banks", "b1", "notes.db-wal"))).toBe(false);
		});

		test("a valid bank db is never overwritten by --init, even when the main db is missing (r38 F1)", () => {
			sync(true);
			// The bot added a row to its bank copy; the main db is gone, so init runs again.
			sqlite(join(target, "memories", "mnemopi", "banks", "b1", "mnemopi.db"), "bot-bank-1");
			rmSync(join(target, "memories", "mnemopi", "mnemopi.db"));
			expect(sync(true).code).toBeGreaterThan(0);
			expect(rows(join(target, "memories", "mnemopi", "banks", "b1", "mnemopi.db"))).toEqual(["bank-1", "bot-bank-1"]);
			expect(rows(join(target, "memories", "mnemopi", "mnemopi.db"))).toEqual(["owner-1"]);
		});

		test("a bot-created profile-only file is stashed before a companion-only sync deletes it (r38 F5)", () => {
			sync(true);
			put(join(target, "managed-skills", "m1", "notes.md"), "bot notes\n");
			put(join(source, "managed-skills", "m1", "helper.sh"), "helper\n");
			const { code, lines } = sync();
			expect(code).toBeGreaterThan(0);
			// The companion synced and the bot file left the live tree — but a copy sits in revisions/.
			expect(readFileSync(join(target, "managed-skills", "m1", "helper.sh"), "utf8")).toBe("helper\n");
			expect(existsSync(join(target, "managed-skills", "m1", "notes.md"))).toBe(false);
			expect(lines).toContain("removed managed-skills/m1/notes.md");
			expect(lines.some((l) => l.startsWith("warn managed-skills/m1: stashed 1 deleted profile-only entry"))).toBe(
				true,
			);
			const revisions = join(target, "managed-skills", "m1", "revisions");
			const stashed = readdirSync(revisions);
			expect(stashed).toHaveLength(1);
			expect(stashed[0]?.startsWith("deleted-")).toBe(true);
			expect(readFileSync(join(revisions, stashed[0] as string, "notes.md"), "utf8")).toBe("bot notes\n");
			// The stash adds no rollback candidate (no top-level .md file).
			expect(readdirSync(revisions).filter((name) => name.endsWith(".md"))).toEqual([]);
		});

		test("a dir-to-file type change in a managed skill records the removal and stashes the old subtree (r52 F1)", () => {
			sync(true);
			// The owner replaced the m1 helper directory with a single file; the profile still holds the directory
			// with bot-side notes inside.
			const dstHelper = join(target, "managed-skills", "m1", "helper");
			mkdirSync(join(dstHelper, "deep"), { recursive: true });
			writeFileSync(join(dstHelper, "deep", "bot-notes.md"), "bot notes\n");
			put(join(source, "managed-skills", "m1", "helper"), "helper file\n");
			const { lines } = sync();
			expect(lines).toContain("removed managed-skills/m1/helper");
			expect(lines).toContain("copied managed-skills/m1/helper");
			expect(readFileSync(join(target, "managed-skills", "m1", "helper"), "utf8")).toBe("helper file\n");
			expect(existsSync(join(target, "managed-skills", "m1", "helper", "deep"))).toBe(false);
			expect(lines.some((l) => l.startsWith("warn managed-skills/m1: stashed 1 deleted profile-only entry"))).toBe(
				true,
			);
			const revisions = join(target, "managed-skills", "m1", "revisions");
			const stashed = readdirSync(revisions).filter((name) => name.startsWith("deleted-"));
			expect(stashed).toHaveLength(1);
			expect(readFileSync(join(revisions, stashed[0] as string, "helper", "deep", "bot-notes.md"), "utf8")).toBe(
				"bot notes\n",
			);
		});

		test("a file-to-directory type change in a managed skill records the removal and stashes the old file (r52 F1)", () => {
			sync(true);
			// The profile holds a file where the owner now has a directory.
			put(join(target, "managed-skills", "m1", "data"), "bot file\n");
			put(join(source, "managed-skills", "m1", "data", "inner.txt"), "owner inner\n");
			const { lines } = sync();
			expect(lines).toContain("removed managed-skills/m1/data");
			expect(lines).toContain("created managed-skills/m1/data/");
			expect(readFileSync(join(target, "managed-skills", "m1", "data", "inner.txt"), "utf8")).toBe("owner inner\n");
			const revisions = join(target, "managed-skills", "m1", "revisions");
			const stashed = readdirSync(revisions).filter((name) => name.startsWith("deleted-"));
			expect(stashed).toHaveLength(1);
			expect(readFileSync(join(revisions, stashed[0] as string, "data"), "utf8")).toBe("bot file\n");
		});

		test("a type-changed companion is stashed even when a SKILL.md update snapshots first (r52 F1)", () => {
			sync(true);
			const dstHelper = join(target, "managed-skills", "m1", "helper");
			mkdirSync(join(dstHelper, "deep"), { recursive: true });
			writeFileSync(join(dstHelper, "deep", "bot-notes.md"), "bot notes\n");
			put(join(source, "managed-skills", "m1", "helper"), "helper file\n");
			const later = new Date(Date.now() + 60_000);
			put(join(source, "managed-skills", "m1", "SKILL.md"), "m1 v2\n");
			utimesSync(join(source, "managed-skills", "m1", "SKILL.md"), later, later);
			const { lines } = sync();
			expect(readFileSync(join(target, "managed-skills", "m1", "SKILL.md"), "utf8")).toBe("m1 v2\n");
			expect(readFileSync(join(target, "managed-skills", "m1", "helper"), "utf8")).toBe("helper file\n");
			expect(lines).toContain("removed managed-skills/m1/helper");
			expect(lines).toContain("copied managed-skills/m1/helper");
			expect(lines.some((l) => l.startsWith("warn managed-skills/m1: stashed 1 replaced profile entry"))).toBe(true);
			// Both the SKILL.md snapshot and the deleted-* stash sit under revisions/.
			const revisions = join(target, "managed-skills", "m1", "revisions");
			const stashed = readdirSync(revisions).filter((name) => name.startsWith("deleted-"));
			expect(stashed).toHaveLength(1);
			expect(readFileSync(join(revisions, stashed[0] as string, "helper", "deep", "bot-notes.md"), "utf8")).toBe(
				"bot notes\n",
			);
		});

		test("a dir-to-file type change in a mirrored tree records the removal (r52 F1)", () => {
			sync(true);
			// extensions/a/index.ts is a file in the source; the profile holds a directory at that path.
			const dstFile = join(target, "extensions", "a", "index.ts");
			rmSync(dstFile);
			mkdirSync(join(dstFile, "sub"), { recursive: true });
			writeFileSync(join(dstFile, "sub", "stale.txt"), "stale\n");
			const { lines } = sync();
			expect(lines).toContain("removed extensions/a/index.ts");
			expect(lines).toContain("copied extensions/a/index.ts");
			expect(readFileSync(join(target, "extensions", "a", "index.ts"), "utf8")).toBe("export {};\n");
			expect(existsSync(join(target, "extensions", "a", "index.ts", "sub"))).toBe(false);
		});

		test("when the stash cannot be taken the companion-only mirror is skipped and the profile copy survives (r38 F5)", () => {
			sync(true);
			put(join(target, "managed-skills", "m1", "notes.md"), "bot notes\n");
			put(join(source, "managed-skills", "m1", "helper.sh"), "helper\n");
			// Plant a symlinked revisions/ so the stash refuses, like the snapshot-fail test (r29 F4).
			const victim = join(root, "victim");
			mkdirSync(victim);
			writeFileSync(join(victim, "sentinel"), "keep\n");
			const revisions = join(target, "managed-skills", "m1", "revisions");
			symlinkSync(victim, revisions);
			const { lines } = sync();
			expect(lines.some((l) => l.startsWith("warn managed-skills/m1: could not stash"))).toBe(true);
			expect(readFileSync(join(target, "managed-skills", "m1", "notes.md"), "utf8")).toBe("bot notes\n");
			expect(existsSync(join(target, "managed-skills", "m1", "helper.sh"))).toBe(false);
			expect(readdirSync(victim)).toEqual(["sentinel"]);
			// Once the cause is fixed a later sync retries: the companion syncs and the bot file is stashed.
			rmSync(revisions);
			expect(sync().code).toBeGreaterThan(0);
			expect(readFileSync(join(target, "managed-skills", "m1", "helper.sh"), "utf8")).toBe("helper\n");
			expect(existsSync(join(target, "managed-skills", "m1", "notes.md"))).toBe(false);
			const stashed = readdirSync(join(target, "managed-skills", "m1", "revisions"));
			expect(stashed).toHaveLength(1);
			expect(
				readFileSync(join(target, "managed-skills", "m1", "revisions", stashed[0] as string, "notes.md"), "utf8"),
			).toBe("bot notes\n");
		});

		test("later syncs: deletions mirrored, owner skills added/updated, the bot's own skills and memory kept", () => {
			sync(true);
			rmSync(join(source, "models.yml"));
			rmSync(join(source, "extensions", "a", "index.ts"));
			put(join(source, "managed-skills", "m3", "SKILL.md"), "m3\n");
			put(join(source, "managed-skills", "m1", "SKILL.md"), "m1 v2\n");
			const later = new Date(Date.now() + 60_000);
			utimesSync(join(source, "managed-skills", "m1", "SKILL.md"), later, later);
			// The bot edited m2 after the owner's copy, and made t1 itself.
			put(join(target, "managed-skills", "m2", "SKILL.md"), "m2 by bot\n");
			utimesSync(join(target, "managed-skills", "m2", "SKILL.md"), later, later);
			put(join(target, "managed-skills", "t1", "SKILL.md"), "bot skill\n");
			sqlite(join(source, "memories", "mnemopi", "mnemopi.db"), "owner-2");
			sqlite(join(target, "memories", "mnemopi", "mnemopi.db"), "bot-1");
			// A wrong login link and a stale copy of a mirrored link are repaired.
			rmSync(join(target, "agent.db"));
			writeFileSync(join(target, "agent.db"), "copy");
			rmSync(join(target, "skills", "s1"));
			symlinkSync("../../../.local/share/omp-sync/skills/s1", join(target, "skills", "s1"));

			const { code, lines } = sync(true);
			expect(code).toBeGreaterThan(0);
			expect(existsSync(join(target, "models.yml"))).toBe(false);
			expect(existsSync(join(target, "extensions", "a", "index.ts"))).toBe(false);
			expect(lines).toContain("removed models.yml");
			expect(readFileSync(join(target, "managed-skills", "m3", "SKILL.md"), "utf8")).toBe("m3\n");
			expect(readFileSync(join(target, "managed-skills", "m1", "SKILL.md"), "utf8")).toBe("m1 v2\n");
			expect(readFileSync(join(target, "managed-skills", "t1", "SKILL.md"), "utf8")).toBe("bot skill\n");
			expect(lstatSync(join(target, "agent.db")).isSymbolicLink()).toBe(true);
			expect(readlinkSync(join(target, "skills", "s1"))).toBe(realpathSync(shared));
			// --init copies the memory only into a profile that has none.
			expect(rows(join(target, "memories", "mnemopi", "mnemopi.db"))).toEqual(["owner-1", "bot-1"]);
			expect(sync().code).toBe(0);
		});

		test("without --init a newer bot-side skill stays; with --init the owner's tree wins", () => {
			sync(true);
			const later = new Date(Date.now() + 60_000);
			put(join(target, "managed-skills", "m2", "SKILL.md"), "m2 by bot\n");
			utimesSync(join(target, "managed-skills", "m2", "SKILL.md"), later, later);
			expect(sync().code).toBe(0);
			expect(readFileSync(join(target, "managed-skills", "m2", "SKILL.md"), "utf8")).toBe("m2 by bot\n");
			expect(sync(true).code).toBe(1);
			expect(readFileSync(join(target, "managed-skills", "m2", "SKILL.md"), "utf8")).toBe("m2 v1\n");
		});

		test("a sync mirror refuses while another writer holds the skill lock; a dry run takes no lock", () => {
			sync(true);
			const m1 = join(target, "managed-skills", "m1");
			put(join(source, "managed-skills", "m1", "SKILL.md"), "m1 v2\n");
			const later = new Date(Date.now() + 60_000);
			utimesSync(join(source, "managed-skills", "m1", "SKILL.md"), later, later);
			expect(() => withSkillLock(m1, () => sync())).toThrow("already_running");
			expect(readFileSync(join(target, "managed-skills", "m1", "SKILL.md"), "utf8")).toBe("m1 v1\n");
			// A dry run only lists changes, so it takes no lock and succeeds under the same hold.
			const listed = withSkillLock(m1, () => syncProfile({ source, target, userHome, dryRun: true }));
			expect(listed.changed).toContain("copied managed-skills/m1/SKILL.md");
		});

		test("a failed sync prints its partial record and leaves last-sync at the last success (r29 F7)", () => {
			sync(true);
			const before = readFileSync(join(home, "omp", "last-sync"), "utf8");
			const later = new Date(Date.now() + 60_000);
			put(join(source, "managed-skills", "m1", "SKILL.md"), "m1 v2\n");
			utimesSync(join(source, "managed-skills", "m1", "SKILL.md"), later, later);
			// m1 mirrors, then m2's held lock throws: the profile is half-synced.
			const m2 = join(target, "managed-skills", "m2");
			const lines: string[] = [];
			expect(() =>
				withSkillLock(m2, () =>
					runProfileSync({
						homeDir: home,
						profile: "jabbu",
						env: { HOME: userHome },
						out: (line) => lines.push(line),
						now: () => Date.UTC(2026, 10, 12),
					}),
				),
			).toThrow("already_running");
			expect(readFileSync(join(target, "managed-skills", "m1", "SKILL.md"), "utf8")).toBe("m1 v2\n");
			// Warnings first, then the applied changes as `partial ...`; no `omp_profile_sync` line: the sync threw.
			expect(lines).toContain("warn skipped broken link skills/broken -> ../nowhere");
			expect(lines.at(-1)).toBe("partial copied managed-skills/m1/SKILL.md");
			expect(lines.some((l) => l.startsWith("omp_profile_sync"))).toBe(false);
			expect(readFileSync(join(home, "omp", "last-sync"), "utf8")).toBe(before);
		});

		test("syncProfile attaches the partial result to the error it throws (r29 F7)", () => {
			sync(true);
			const later = new Date(Date.now() + 60_000);
			put(join(source, "managed-skills", "m1", "SKILL.md"), "m1 v2\n");
			utimesSync(join(source, "managed-skills", "m1", "SKILL.md"), later, later);
			const m2 = join(target, "managed-skills", "m2");
			let caught: unknown;
			withSkillLock(m2, () => {
				try {
					syncProfile({ source, target, userHome });
				} catch (error) {
					caught = error;
				}
			});
			expect(caught).toBeInstanceOf(Error);
			const partial = (caught as { partialSyncResult?: { changed: string[]; warnings: string[] } }).partialSyncResult;
			expect(partial?.changed).toEqual(["copied managed-skills/m1/SKILL.md"]);
			expect(partial?.warnings).toContain("skipped broken link skills/broken -> ../nowhere");
		});

		test("an overwriting sync snapshots the profile SKILL.md into revisions/ first", () => {
			sync(true);
			const later = new Date(Date.now() + 60_000);
			put(join(source, "managed-skills", "m1", "SKILL.md"), "m1 v2\n");
			utimesSync(join(source, "managed-skills", "m1", "SKILL.md"), later, later);
			expect(sync().code).toBeGreaterThan(0);
			expect(readFileSync(join(target, "managed-skills", "m1", "SKILL.md"), "utf8")).toBe("m1 v2\n");
			const revisions = readdirSync(join(target, "managed-skills", "m1", "revisions"));
			expect(revisions).toHaveLength(1);
			expect(readFileSync(join(target, "managed-skills", "m1", "revisions", revisions[0] as string), "utf8")).toBe(
				"m1 v1\n",
			);
		});

		test("--init overwriting a bot-side skill snapshots it into revisions/ first", () => {
			sync(true);
			const later = new Date(Date.now() + 60_000);
			put(join(target, "managed-skills", "m2", "SKILL.md"), "m2 by bot\n");
			utimesSync(join(target, "managed-skills", "m2", "SKILL.md"), later, later);
			expect(sync(true).code).toBe(1);
			expect(readFileSync(join(target, "managed-skills", "m2", "SKILL.md"), "utf8")).toBe("m2 v1\n");
			const revisions = readdirSync(join(target, "managed-skills", "m2", "revisions"));
			expect(revisions).toHaveLength(1);
			expect(readFileSync(join(target, "managed-skills", "m2", "revisions", revisions[0] as string), "utf8")).toBe(
				"m2 by bot\n",
			);
		});

		test("a differing but older source SKILL.md warns instead of silently keeping the profile copy", () => {
			sync(true);
			const later = new Date(Date.now() + 60_000);
			put(join(target, "managed-skills", "m2", "SKILL.md"), "m2 by bot\n");
			utimesSync(join(target, "managed-skills", "m2", "SKILL.md"), later, later);
			const { code, lines } = sync();
			expect(code).toBe(0);
			expect(readFileSync(join(target, "managed-skills", "m2", "SKILL.md"), "utf8")).toBe("m2 by bot\n");
			expect(lines.some((l) => l.startsWith("warn managed-skills/m2: owner's SKILL.md differs"))).toBe(true);
		});

		test("a deleted source SKILL.md warns of the deletion, not a version tie (r40 F5)", () => {
			sync(true);
			rmSync(join(source, "managed-skills", "m1", "SKILL.md"));
			const { code, lines } = sync();
			expect(code).toBe(0);
			// The profile copy is the only copy left, so it stays — but the warning names the deletion.
			expect(readFileSync(join(target, "managed-skills", "m1", "SKILL.md"), "utf8")).toBe("m1 v1\n");
			expect(lines.some((l) => l.startsWith("warn managed-skills/m1: owner's SKILL.md is gone"))).toBe(true);
			expect(lines.some((l) => l.includes("differs but is not newer"))).toBe(false);
		});

		test("companion files sync too: added, edited and owner-deleted, with SKILL.md untouched (r29 F2)", () => {
			sync(true);
			const helper = join(source, "managed-skills", "m1", "helper.sh");
			put(helper, "helper v1\n");
			expect(sync().code).toBeGreaterThan(0);
			expect(readFileSync(join(target, "managed-skills", "m1", "helper.sh"), "utf8")).toBe("helper v1\n");
			put(helper, "helper v2\n");
			expect(sync().code).toBeGreaterThan(0);
			expect(readFileSync(join(target, "managed-skills", "m1", "helper.sh"), "utf8")).toBe("helper v2\n");
			rmSync(helper);
			expect(sync().code).toBeGreaterThan(0);
			expect(existsSync(join(target, "managed-skills", "m1", "helper.sh"))).toBe(false);
			// SKILL.md itself never changed, so no snapshot was taken for these companion-only mirrors — but the
			// deleted companion is stashed under revisions/ first (r38 F5), so it stays recoverable.
			const stashed = readdirSync(join(target, "managed-skills", "m1", "revisions"));
			expect(stashed).toHaveLength(1);
			expect(stashed[0]?.startsWith("deleted-")).toBe(true);
			expect(
				readFileSync(join(target, "managed-skills", "m1", "revisions", stashed[0] as string, "helper.sh"), "utf8"),
			).toBe("helper v2\n");
		});

		test("an overwritten skill file is replaced, not truncated in place, so a hard-linked copy keeps the old content (r29 F6)", () => {
			put(join(source, "managed-skills", "m1", "helper.sh"), "helper v1\n");
			sync(true);
			const dstHelper = join(target, "managed-skills", "m1", "helper.sh");
			const linked = join(root, "linked-helper");
			linkSync(dstHelper, linked);
			const later = new Date(Date.now() + 60_000);
			put(join(source, "managed-skills", "m1", "SKILL.md"), "m1 v2\n");
			utimesSync(join(source, "managed-skills", "m1", "SKILL.md"), later, later);
			put(join(source, "managed-skills", "m1", "helper.sh"), "helper v2\n");
			expect(sync().code).toBeGreaterThan(0);
			expect(readFileSync(dstHelper, "utf8")).toBe("helper v2\n");
			// copyFileSync truncated the destination in place, so a hard-linked copy saw the new bytes too; the
			// atomic rename replaces the inode, leaving the linked copy at the old content.
			expect(readFileSync(linked, "utf8")).toBe("helper v1\n");
			expect(readdirSync(join(target, "managed-skills", "m1")).filter((n) => n.includes(".tmp"))).toEqual([]);
		});

		test("when the pre-overwrite snapshot fails the mirror is skipped and the profile copy survives (r29 F4)", () => {
			sync(true);
			const later = new Date(Date.now() + 60_000);
			put(join(source, "managed-skills", "m1", "SKILL.md"), "m1 v2\n");
			utimesSync(join(source, "managed-skills", "m1", "SKILL.md"), later, later);
			// Plant a symlinked revisions/ so backupSkillRevision refuses the snapshot.
			const victim = join(root, "victim");
			mkdirSync(victim);
			writeFileSync(join(victim, "sentinel"), "keep\n");
			const revisions = join(target, "managed-skills", "m1", "revisions");
			symlinkSync(victim, revisions);
			const { lines } = sync();
			expect(lines.some((l) => l.startsWith("warn managed-skills/m1: could not snapshot"))).toBe(true);
			expect(readFileSync(join(target, "managed-skills", "m1", "SKILL.md"), "utf8")).toBe("m1 v1\n");
			expect(readdirSync(victim)).toEqual(["sentinel"]);
			// Once the cause is fixed a later sync retries and succeeds, snapshotting the old copy first.
			rmSync(revisions);
			expect(sync().code).toBeGreaterThan(0);
			expect(readFileSync(join(target, "managed-skills", "m1", "SKILL.md"), "utf8")).toBe("m1 v2\n");
			const saved = readdirSync(join(target, "managed-skills", "m1", "revisions"));
			expect(saved).toHaveLength(1);
			expect(readFileSync(join(target, "managed-skills", "m1", "revisions", saved[0] as string), "utf8")).toBe(
				"m1 v1\n",
			);
		});

		test("a non-directory profile skill entry is repaired instead of wedging on the snapshot (r52 F4)", () => {
			sync(true);
			// The profile's m1 is a plain file, left by the bot or the operator; the owner's skill is newer.
			const dstSkill = join(target, "managed-skills", "m1");
			rmSync(dstSkill, { recursive: true, force: true });
			writeFileSync(dstSkill, "not a skill\n");
			const later = new Date(Date.now() + 60_000);
			put(join(source, "managed-skills", "m1", "SKILL.md"), "m1 v2\n");
			utimesSync(join(source, "managed-skills", "m1", "SKILL.md"), later, later);
			const { lines } = sync();
			expect(lstatSync(dstSkill).isDirectory()).toBe(true);
			expect(readFileSync(join(dstSkill, "SKILL.md"), "utf8")).toBe("m1 v2\n");
			expect(lines.some((l) => l.includes("could not snapshot"))).toBe(false);
		});

		test("a symlinked profile skill entry is replaced, the link target untouched (r52 F4)", () => {
			sync(true);
			const victim = join(root, "victim");
			mkdirSync(victim);
			writeFileSync(join(victim, "keep.txt"), "keep\n");
			const dstSkill = join(target, "managed-skills", "m1");
			rmSync(dstSkill, { recursive: true, force: true });
			symlinkSync(victim, dstSkill);
			const later = new Date(Date.now() + 60_000);
			put(join(source, "managed-skills", "m1", "SKILL.md"), "m1 v2\n");
			utimesSync(join(source, "managed-skills", "m1", "SKILL.md"), later, later);
			const { lines } = sync();
			expect(lstatSync(dstSkill).isDirectory()).toBe(true);
			expect(lstatSync(dstSkill).isSymbolicLink()).toBe(false);
			expect(readFileSync(join(dstSkill, "SKILL.md"), "utf8")).toBe("m1 v2\n");
			expect(lines.some((l) => l.includes("could not snapshot"))).toBe(false);
			expect(readdirSync(victim)).toEqual(["keep.txt"]);
		});

		test("a directory at a login link path is refused with a warning, not deleted (r52 F3)", () => {
			sync(true);
			// The profile's agent.db is a real directory with bot-side content, not the login store.
			const dstDb = join(target, "agent.db");
			rmSync(dstDb);
			mkdirSync(join(dstDb, "sub"), { recursive: true });
			writeFileSync(join(dstDb, "sub", "keep.txt"), "keep\n");
			const { code, lines } = sync();
			expect(code).toBe(0);
			expect(lines.some((l) => l.startsWith("warn agent.db is a directory, refusing to replace it"))).toBe(true);
			expect(lstatSync(dstDb).isDirectory()).toBe(true);
			expect(readFileSync(join(dstDb, "sub", "keep.txt"), "utf8")).toBe("keep\n");
			expect(lstatSync(join(target, "agent.db-shm")).isSymbolicLink()).toBe(true);
			expect(readdirSync(target).filter((n) => n.includes(".tmp-"))).toEqual([]);
		});

		test("a login link pointing elsewhere is replaced, the old target untouched (r52 F3)", () => {
			sync(true);
			const victim = join(root, "victim.txt");
			writeFileSync(victim, "victim\n");
			const dstDb = join(target, "agent.db");
			rmSync(dstDb);
			symlinkSync(victim, dstDb);
			const { lines } = sync();
			expect(lstatSync(dstDb).isSymbolicLink()).toBe(true);
			expect(readlinkSync(dstDb)).toBe(join(source, "agent.db"));
			expect(readFileSync(victim, "utf8")).toBe("victim\n");
			expect(lines).toContain(`linked agent.db -> ${join(source, "agent.db")}`);
			expect(readdirSync(target).filter((n) => n.includes(".tmp-"))).toEqual([]);
		});

		test("a sync whose source is the profile target (or contains it) is refused (r52 F8)", () => {
			// Same directory: the sync must refuse before the login-link loop can delete the owner's agent.db.
			const same = join(root, "same-agent");
			mkdirSync(same, { recursive: true });
			writeFileSync(join(same, "agent.db"), "login\n");
			expect(() => syncProfile({ source: same, target: same })).toThrow("must not be the same or contain each other");
			expect(readFileSync(join(same, "agent.db"), "utf8")).toBe("login\n");
			expect(lstatSync(join(same, "agent.db")).isSymbolicLink()).toBe(false);
			// Either direction of containment is refused too.
			expect(() => syncProfile({ source, target: join(source, "profiles", "jabbu", "agent") })).toThrow(
				"must not be the same or contain each other",
			);
			expect(() => syncProfile({ source: join(target, "sub"), target })).toThrow(
				"must not be the same or contain each other",
			);
			// A dry run refuses too: the guard is not a write.
			expect(() => syncProfile({ source: same, target: same, dryRun: true })).toThrow(
				"must not be the same or contain each other",
			);
		});

		test("no 'profile version kept' warning when the owner's newer SKILL.md overwrites the profile copy (r29 F1)", () => {
			sync(true);
			const later = new Date(Date.now() + 60_000);
			put(join(source, "managed-skills", "m1", "SKILL.md"), "m1 v2\n");
			utimesSync(join(source, "managed-skills", "m1", "SKILL.md"), later, later);
			const { lines } = sync();
			expect(readFileSync(join(target, "managed-skills", "m1", "SKILL.md"), "utf8")).toBe("m1 v2\n");
			expect(lines.some((l) => l.includes("profile version kept"))).toBe(false);
		});

		test("a differing but older SKILL.md keeps the whole skill, companion files included (r29 F1+F2)", () => {
			sync(true);
			const later = new Date(Date.now() + 60_000);
			put(join(target, "managed-skills", "m2", "SKILL.md"), "m2 by bot\n");
			utimesSync(join(target, "managed-skills", "m2", "SKILL.md"), later, later);
			put(join(source, "managed-skills", "m2", "helper.sh"), "owner helper\n");
			const { code, lines } = sync();
			expect(code).toBe(0);
			expect(existsSync(join(target, "managed-skills", "m2", "helper.sh"))).toBe(false);
			expect(readFileSync(join(target, "managed-skills", "m2", "SKILL.md"), "utf8")).toBe("m2 by bot\n");
			expect(lines.some((l) => l.startsWith("warn managed-skills/m2: owner's SKILL.md differs"))).toBe(true);
		});

		test("no 'profile version kept' warning when --init overwrites a bot-side skill (r29 F1)", () => {
			sync(true);
			const later = new Date(Date.now() + 60_000);
			put(join(target, "managed-skills", "m2", "SKILL.md"), "m2 by bot\n");
			utimesSync(join(target, "managed-skills", "m2", "SKILL.md"), later, later);
			const { lines } = sync(true);
			expect(readFileSync(join(target, "managed-skills", "m2", "SKILL.md"), "utf8")).toBe("m2 v1\n");
			expect(lines.some((l) => l.includes("profile version kept"))).toBe(false);
		});

		test("a profile-only companion file survives an owner SKILL.md update; an owner-deleted one stays too (r29 F5)", () => {
			sync(true);
			put(join(target, "managed-skills", "m1", "notes.md"), "bot notes\n");
			put(join(source, "managed-skills", "m1", "helper.sh"), "helper\n");
			const later = new Date(Date.now() + 60_000);
			put(join(source, "managed-skills", "m1", "SKILL.md"), "m1 v2\n");
			utimesSync(join(source, "managed-skills", "m1", "SKILL.md"), later, later);
			expect(sync().code).toBeGreaterThan(0);
			expect(readFileSync(join(target, "managed-skills", "m1", "SKILL.md"), "utf8")).toBe("m1 v2\n");
			expect(readFileSync(join(target, "managed-skills", "m1", "helper.sh"), "utf8")).toBe("helper\n");
			expect(readFileSync(join(target, "managed-skills", "m1", "notes.md"), "utf8")).toBe("bot notes\n");
			// The mirror's snapshot covers SKILL.md only, so deleting profile-only files would destroy bot-side
			// work with no backup: they are preserved, and an owner-deleted companion file therefore stays.
			rmSync(join(source, "managed-skills", "m1", "helper.sh"));
			put(join(source, "managed-skills", "m1", "SKILL.md"), "m1 v3\n");
			utimesSync(join(source, "managed-skills", "m1", "SKILL.md"), later, later);
			expect(sync().code).toBeGreaterThan(0);
			expect(readFileSync(join(target, "managed-skills", "m1", "SKILL.md"), "utf8")).toBe("m1 v3\n");
			expect(readFileSync(join(target, "managed-skills", "m1", "helper.sh"), "utf8")).toBe("helper\n");
			expect(readFileSync(join(target, "managed-skills", "m1", "notes.md"), "utf8")).toBe("bot notes\n");
		});

		test("a symlinked profile root is refused and nothing is copied through it (r28 F2)", () => {
			const victim = join(root, "victim");
			mkdirSync(victim);
			writeFileSync(join(victim, "sentinel"), "keep\n");
			mkdirSync(dirname(target), { recursive: true });
			symlinkSync(victim, target);
			expect(() => sync(true)).toThrow("is a symbolic link, refusing to sync through it");
			// A dry run writes nothing, but it must still refuse: the check is not a write.
			expect(() => syncProfile({ source, target, userHome, dryRun: true })).toThrow("is a symbolic link");
			expect(readdirSync(victim)).toEqual(["sentinel"]);
			expect(readFileSync(join(victim, "sentinel"), "utf8")).toBe("keep\n");
		});

		test("a symlinked managed-skills root is refused and the victim dir is untouched (r28 F2)", () => {
			sync(true);
			const victim = join(root, "victim");
			mkdirSync(victim);
			writeFileSync(join(victim, "sentinel"), "keep\n");
			const dstRoot = join(target, "managed-skills");
			rmSync(dstRoot, { recursive: true, force: true });
			symlinkSync(victim, dstRoot);
			expect(() => sync()).toThrow("is a symbolic link, refusing to sync through it");
			expect(readdirSync(victim)).toEqual(["sentinel"]);
		});

		test("a symlinked memory bank dir is refused on --init (r28 F2)", () => {
			sync(true);
			const victim = join(root, "victim");
			mkdirSync(victim);
			writeFileSync(join(victim, "sentinel"), "keep\n");
			const bank = join(target, "memories", "mnemopi", "banks", "b1");
			rmSync(join(target, "memories", "mnemopi", "mnemopi.db"));
			rmSync(bank, { recursive: true, force: true });
			symlinkSync(victim, bank);
			expect(() => sync(true)).toThrow("is a symbolic link, refusing to sync through it");
			expect(readdirSync(victim)).toEqual(["sentinel"]);
		});

		test("a symlinked managed skill and a plain-file entry are skipped with a warning, profile untouched (r29 F3)", () => {
			const elsewhere = join(root, "elsewhere-skill");
			put(join(elsewhere, "SKILL.md"), "elsewhere\n");
			symlinkSync(elsewhere, join(source, "managed-skills", "m-sym"));
			put(join(source, "managed-skills", "not-a-dir"), "just a file\n");
			const { lines } = sync(true);
			expect(existsSync(join(target, "managed-skills", "m-sym"))).toBe(false);
			expect(existsSync(join(target, "managed-skills", "not-a-dir"))).toBe(false);
			expect(lines.some((l) => l.startsWith("warn managed-skills/m-sym: skipped symlinked skill"))).toBe(true);
			expect(lines.some((l) => l.startsWith("warn managed-skills/not-a-dir: skipped non-directory skill entry"))).toBe(
				true,
			);
			// The real skills still sync, and the skipped entries stay skipped on a later sync.
			expect(readFileSync(join(target, "managed-skills", "m1", "SKILL.md"), "utf8")).toBe("m1 v1\n");
			expect(sync().lines.some((l) => l.startsWith("warn managed-skills/m-sym: skipped symlinked skill"))).toBe(true);
		});

		test("a skill whose name contains '.bak' syncs; backup files inside mirrored trees are still skipped (r29 F8)", () => {
			put(join(source, "managed-skills", "demo.bak", "SKILL.md"), "demo bak\n");
			put(join(source, "managed-skills", "my.bakery-notes", "SKILL.md"), "bakery\n");
			const { lines } = sync(true);
			expect(readFileSync(join(target, "managed-skills", "demo.bak", "SKILL.md"), "utf8")).toBe("demo bak\n");
			expect(readFileSync(join(target, "managed-skills", "my.bakery-notes", "SKILL.md"), "utf8")).toBe("bakery\n");
			// The file-level skip is unchanged: RULES.md.bak-1 / extensions/a/index.ts.bak never land.
			expect(existsSync(join(target, "RULES.md.bak-1"))).toBe(false);
			expect(existsSync(join(target, "extensions", "a", "index.ts.bak"))).toBe(false);
			expect(lines.some((l) => l.includes("managed-skills/demo.bak"))).toBe(true);
		});

		test("a non-file entry in a mirrored tree is skipped with a warning, not silently (r38 F7)", () => {
			const pipe = join(source, "extensions", "f", "pipe");
			mkdirSync(dirname(pipe), { recursive: true });
			expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
			const { lines } = sync(true);
			expect(lines.some((l) => l.startsWith("warn skipped non-file entry extensions/f/pipe"))).toBe(true);
			expect(existsSync(join(target, "extensions", "f", "pipe"))).toBe(false);
			// The rest of the tree still syncs.
			expect(readFileSync(join(target, "extensions", "a", "index.ts"), "utf8")).toBe("export {};\n");
		});

		test("skills/ and managed-skills/ symlinks pointing directly to the owner's source are preserved; unrelated symlinks are still refused", () => {
			mkdirSync(target, { recursive: true });
			symlinkSync(join(source, "skills"), join(target, "skills"));
			symlinkSync(join(source, "managed-skills"), join(target, "managed-skills"));
			const first = sync();
			expect(lstatSync(join(target, "skills")).isSymbolicLink()).toBe(true);
			expect(lstatSync(join(target, "managed-skills")).isSymbolicLink()).toBe(true);
			expect(first.lines.some((l) => l.includes("managed-skills") || l.includes("skills/"))).toBe(false);
			// Unrelated symlink at managed-skills is still refused by assertRealDir.
			const elsewhere = join(root, "elsewhere-skills");
			mkdirSync(elsewhere, { recursive: true });
			rmSync(join(target, "managed-skills"));
			symlinkSync(elsewhere, join(target, "managed-skills"));
			expect(() => sync()).toThrow("refusing to sync through it");
		});

		test("jabbu-pocket omp sync: --init flag through the command, and a home without ompProfile is refused", async () => {
			const f = fake();
			expect(await ompCommand(["sync", "--init"], home, {}, deps(f, { HOME: userHome }))).toBe(0);
			expect(f.lines.at(-1)).toMatch(/^omp_profile_sync changed=\d+$/);
			writeConfig({});
			await expect(omp(fake(), "sync")).rejects.toThrow("ompProfile is not set");
		});
	});
});

describe("omp-profile", () => {
	const SESSIONS = mkdtempSync(join(tmpdir(), "jabbu-profile-sessions-"));
	const SESSION_DIR = join(SESSIONS, "s");
	afterAll(() => rmSync(SESSIONS, { recursive: true, force: true }));

	/** A parent env with every key the profile wiring touches: an inherited agent dir and bot secrets (fake values). */
	const BASE = {
		PATH: "/usr/bin:/bin",
		HOME: "/home/u",
		PI_CODING_AGENT_DIR: "/custom/agent",
		SLACK_BOT_TOKEN: "xoxb-TEST-0",
		JABBU_HOME: "/home/u/.jabbu",
		FOO: "1",
	};

	const dirs: string[] = [];
	const tempDir = (prefix: string): string => trackedTempDir(dirs, prefix);
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	/** The argv and env of the child a real `RpcOmpDriver` starts with `options` (on an in-memory omp peer). */
	async function rpcChild(
		options: Omit<RpcOmpDriverOptions, "ompExecutable" | "cwd" | "sessionDir">,
	): Promise<{ cmd: string[]; env: Record<string, string> }> {
		const work = tempDir("jabbu-profile-cwd-");
		const peer = new FakeOmpPeer();
		const driver = new RpcOmpDriver({
			ompExecutable: fakeOmpExecutable(work),
			cwd: join(work, "ws"),
			// Same for every call, so argv comparisons see only what the options change.
			sessionDir: SESSION_DIR,
			spawn: peer.spawn,
			...options,
		});
		await driver.start();
		try {
			const child = peer.spawned.at(-1);
			if (child === undefined) throw new Error("the driver did not spawn a child");
			// The executable path differs per call; the argv after it is what the comparison is about.
			return { cmd: child.argv.slice(1), env: child.options.env };
		} finally {
			await driver.stop();
		}
	}

	/** Every `omp -p` call of a fake runner. */
	function recordingRunner(): {
		calls: Array<{ cmd: string[]; opts: RunProcessOptions }>;
		run: (cmd: string[], opts: RunProcessOptions) => Promise<{ code: number; stdout: string; timedOut: boolean }>;
	} {
		const calls: Array<{ cmd: string[]; opts: RunProcessOptions }> = [];
		return {
			calls,
			run: async (cmd, opts) => {
				calls.push({ cmd: inlinePromptFile(cmd), opts });
				return { code: 0, stdout: "OK\n", timedOut: false };
			},
		};
	}

	/** The prefix a non-isolated `omp -p` argv now starts with: the binary, then the hosted overlay ahead of the owner's. */
	const printPrefix = (bin = "omp") => [bin, "-p", "--no-session", "--config", hostedOmpOverlayPath()];
	const PRINT = { task: "요약", cwd: "/ws", systemPromptAppendix: "FLOORS", ompBin: "/bin/omp" };

	describe("AC-1: without ompProfile the children are what they were", () => {
		test("the daemon's rpc options are the old literal and the spawned child env/argv match the old options", async () => {
			expect(botRpcEnv(undefined, BASE)).toEqual({
				env: { OMP_WIKI_NOTE_DISABLE: "1", PI_INTENT_TRACING: "1", OMP_HOST_DRIVER: "jabbu-pocket" },
			});
			const before = await rpcChild({
				model: "m",
				env: { OMP_WIKI_NOTE_DISABLE: "1", PI_INTENT_TRACING: "1", OMP_HOST_DRIVER: "jabbu-pocket" },
				extraArgs: ["--x"],
			});
			const after = await rpcChild({ model: "m", ...botRpcEnv(undefined, BASE), extraArgs: ["--x"] });
			expect(after).toEqual(before);
			// No baseEnv: the child env is the daemon's own process env minus bot secrets, as before.
			expect(after.env).toEqual(
				buildChildEnv({ OMP_WIKI_NOTE_DISABLE: "1", PI_INTENT_TRACING: "1", OMP_HOST_DRIVER: "jabbu-pocket" }),
			);
		});

		test("runOmpPrint keeps the inherited agent dir, adds no OMP_PROFILE and only the hosted overlay to its argv", async () => {
			const { calls, run } = recordingRunner();
			await runOmpPrint({ ...PRINT, inheritedEnv: BASE, run });
			expect(calls[0]?.opts.env).toEqual(dispatchEnv(BASE));
			expect(calls[0]?.opts.env?.PI_CODING_AGENT_DIR).toBe("/custom/agent");
			expect(calls[0]?.opts.env).not.toHaveProperty("OMP_PROFILE");
			expect(calls[0]?.cmd).toEqual([...printPrefix("/bin/omp"), "--append-system-prompt", "FLOORS", "--", "요약"]);
		});
	});

	describe("AC-2: ompProfile reaches every bot omp child", () => {
		test("rpc driver (chat, lane and monitor turns): OMP_PROFILE set, PI_CODING_AGENT_DIR and bot secrets gone", async () => {
			const plain = await rpcChild({ ...botRpcEnv(undefined), baseEnv: BASE });
			const child = await rpcChild(botRpcEnv("jabbu", BASE));
			expect(child.env.OMP_PROFILE).toBe("jabbu");
			expect(child.env).not.toHaveProperty("PI_CODING_AGENT_DIR");
			expect(child.env).not.toHaveProperty("SLACK_BOT_TOKEN");
			expect(child.env).not.toHaveProperty("JABBU_HOME");
			expect(child.env).toMatchObject({
				OMP_WIKI_NOTE_DISABLE: "1",
				PI_INTENT_TRACING: "1",
				FOO: "1",
				PATH: BASE.PATH,
			});
			expect(child.cmd).toEqual(plain.cmd);
		});

		test("runOmpPrint with ompProfile: OMP_PROFILE set, PI_CODING_AGENT_DIR dropped, argv unchanged", async () => {
			const { calls, run } = recordingRunner();
			await runOmpPrint({ ...PRINT, inheritedEnv: BASE, run, ompProfile: "jabbu" });
			await runOmpPrint({ ...PRINT, inheritedEnv: BASE, run });
			expect(calls[0]?.opts.env?.OMP_PROFILE).toBe("jabbu");
			expect(calls[0]?.opts.env).not.toHaveProperty("PI_CODING_AGENT_DIR");
			expect(calls[0]?.cmd).toEqual(calls[1]?.cmd as string[]);
		});

		test("an explicit env (a caller's own agent dir) still wins over the profile", async () => {
			const { calls, run } = recordingRunner();
			await runOmpPrint({
				...PRINT,
				inheritedEnv: BASE,
				run,
				ompProfile: "jabbu",
				env: { PI_CODING_AGENT_DIR: "/qa" },
			});
			expect(calls[0]?.opts.env?.PI_CODING_AGENT_DIR).toBe("/qa");
		});

		test("simple dispatch (jabbu_dispatch omp -p) runs with the configured profile", async () => {
			const { calls, run } = recordingRunner();
			const built = buildDispatchTool({
				originKey: "discord/dm/200000000000000001",
				ompExecutable: "omp",
				ompProfile: "jabbu",
				homeDir: "/h",
				workspaceDir: "/h/workspace",
				log: { info() {}, warn() {} },
				run,
			});
			const saved = process.env.PI_CODING_AGENT_DIR;
			process.env.PI_CODING_AGENT_DIR = "/custom/agent";
			try {
				await built.execute({ task: "빌드 상태 요약" }, { signal: new AbortController().signal });
			} finally {
				if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = saved;
			}
			expect(calls).toHaveLength(1);
			expect(calls[0]?.opts.env?.OMP_PROFILE).toBe("jabbu");
			expect(calls[0]?.opts.env).not.toHaveProperty("PI_CODING_AGENT_DIR");
		});
	});

	describe("AC-3: ompProfile follows omp's profile name rule", () => {
		function homeWith(extra: Record<string, unknown>): string {
			const home = tempDir("jabbu-profile-cfg-");
			writeFileSync(
				join(home, "config.json"),
				JSON.stringify({
					schemaVersion: 1,
					channels: {
						discord: {
							ownerUserId: "100000000000000001",
							applicationId: "600000000000000000",
							botTokenFile: "secrets/bot.token",
						},
					},
					ompExecutable: "/usr/local/bin/omp",
					workspaceDir: "workspace",
					...extra,
				}),
			);
			return home;
		}
		const load = (home: string) => loadConfig(home, { checkTokens: false });

		test.each([["Jabbu"], [".jabbu"], ["-x"], ["omp bot"], ["a/b"], [""], ["x".repeat(65)], [7]])(
			"%p is refused naming ompProfile",
			(value) => {
				let error: unknown;
				try {
					load(homeWith({ ompProfile: value }));
				} catch (caught) {
					error = caught;
				}
				expect(error).toBeInstanceOf(ConfigError);
				expect((error as ConfigError).message).toContain("ompProfile");
			},
		);

		test("a valid name loads, absent stays undefined, and changing it needs a restart", () => {
			expect(load(homeWith({ ompProfile: "jabbu" })).ompProfile).toBe("jabbu");
			expect(load(homeWith({ ompProfile: "a1._-z" })).ompProfile).toBe("a1._-z");
			expect(load(homeWith({ ompProfile: "x".repeat(64) })).ompProfile).toBe("x".repeat(64));
			expect(load(homeWith({})).ompProfile).toBeUndefined();
			expect(load(homeWith({})).warnings).toBeUndefined();
			expect(RESTART_FIELDS).toContain("ompProfile");
		});
	});

	describe("ompConfigOverlay: one --config for every omp child of the install", () => {
		/** A loaded config (tokens unchecked) whose home has `overlay` as `glm.omp.yml`, set as `ompConfigOverlay` unless `null`. */
		function loaded(overlay: string | null, extra: Record<string, unknown> = {}): JabbuConfig {
			const home = tempDir("jabbu-overlay-cfg-");
			if (overlay !== null) writeFileSync(join(home, "glm.omp.yml"), overlay);
			writeFileSync(
				join(home, "config.json"),
				JSON.stringify({
					schemaVersion: 1,
					channels: {
						discord: {
							ownerUserId: "100000000000000001",
							applicationId: "600000000000000000",
							botTokenFile: "secrets/bot.token",
						},
					},
					ompExecutable: "/usr/local/bin/omp",
					workspaceDir: "workspace",
					...(overlay === null ? {} : { ompConfigOverlay: "glm.omp.yml" }),
					...extra,
				}),
			);
			return loadConfig(home, { checkTokens: false });
		}

		async function simpleDispatchArgv(ompConfigOverlay: string | undefined): Promise<string[]> {
			const { calls, run } = recordingRunner();
			const built = buildDispatchTool({
				originKey: "discord/dm/200000000000000001",
				ompExecutable: "omp",
				...(ompConfigOverlay === undefined ? {} : { ompConfigOverlay }),
				homeDir: "/h",
				workspaceDir: "/h/workspace",
				log: { info() {}, warn() {} },
				run,
			});
			await built.execute({ task: "빌드 상태 요약" }, { signal: new AbortController().signal });
			expect(calls).toHaveLength(1);
			return calls[0]?.cmd ?? [];
		}

		test("AC-1: chat, monitor and lane RPC children and the simple dispatch run get --config <overlay>", async () => {
			const config = loaded("modelRoles:\n  default: zai/glm-5.3-flash\n");
			const overlay = join(config.homeDir, "glm.omp.yml");
			expect(config.ompConfigOverlay).toBe(overlay);
			const child = await rpcChild({
				model: "m",
				...botRpcEnv(undefined, BASE),
				overlayConfig: overlay,
				extraArgs: ["--x"],
			});
			expect(child.cmd).toEqual([
				"--mode",
				"rpc",
				"--no-title",
				"--model",
				"m",
				"--session-dir",
				SESSION_DIR,
				"--config",
				overlay,
				"--x",
			]);
			const argv = await simpleDispatchArgv(overlay);
			expect(argv.slice(0, 7)).toEqual([...printPrefix(), "--config", overlay]);
			expect(argv[7]).toBe("--append-system-prompt");
			expect(argv.slice(-2)).toEqual(["--", "빌드 상태 요약"]);
		});

		test("AC-2: without the key the RPC child argv is byte for byte the old one and the simple dispatch gets only the hosted overlay", async () => {
			const config = loaded(null);
			expect("ompConfigOverlay" in config).toBe(false);
			const before = await rpcChild({ model: "m", env: { OMP_WIKI_NOTE_DISABLE: "1" }, extraArgs: ["--x"] });
			expect(before.cmd).toEqual(["--mode", "rpc", "--no-title", "--model", "m", "--session-dir", SESSION_DIR, "--x"]);
			const argv = await simpleDispatchArgv(undefined);
			expect(argv.slice(0, 5)).toEqual(printPrefix());
			expect(argv[5]).toBe("--append-system-prompt");
			expect(argv).toHaveLength(9);
			expect(argv.filter((arg) => arg === "--config")).toHaveLength(1);
		});
	});

	test("a child whose dialogs reach the owner runs as rpc-ui (omp's ask tool needs a UI session); others stay rpc", async () => {
		const headless = await rpcChild({ model: "m", extraArgs: ["--x"] });
		const rest = ["--no-title", "--model", "m", "--session-dir", SESSION_DIR, "--x"];
		expect(headless.cmd).toEqual(["--mode", "rpc", ...rest]);
		const answered = await rpcChild({ model: "m", extraArgs: ["--x"], answerDialog: async () => ({ value: "x" }) });
		expect(answered.cmd).toEqual(["--mode", "rpc-ui", ...rest]);
	});
});
