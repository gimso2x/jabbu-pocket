import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctorCommand } from "../src/cli/index";
import { openBotStore } from "../src/core/origin";
import { startIpcServer } from "../src/daemon/ipc";
import { packageVersion } from "../src/daemon/package-version";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { acceptanceItems } from "../src/tasks/docs";
import { openTaskLedger } from "../src/tasks/ledger";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runCliCapture, runMain } from "./helpers/daemon-process";
import { emptyStatus } from "./helpers/status-report";

describe("cli-capture", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-cli-capture-");
	});
	afterEach(() => home.remove());

	describe("runCliCapture", () => {
		test("answers like runMain: the exit code, stdout and stderr of one call", async () => {
			const listed = await runCliCapture(home.dir, ["tasks", "list", "--json"]);
			expect(listed.code).toBe(0);
			expect(listed.stdout).not.toBe("");
			for (const args of [["drain", "--bogus"], ["no-such-command"], ["tasks", "list", "--json"]]) {
				const inProcess = await runCliCapture(home.dir, args);
				expect(inProcess).toEqual(await runMain(home.dir, args));
			}
		});

		test("puts the real writers back, also after the command throws", async () => {
			const out = process.stdout.write;
			const err = process.stderr.write;
			await runCliCapture(home.dir, ["drain", "--bogus"]);
			expect(process.stdout.write).toBe(out);
			expect(process.stderr.write).toBe(err);

			// Not an argv: runCli throws before its own error handling.
			await expect(runCliCapture(home.dir, null as unknown as string[])).rejects.toThrow();
			expect(process.stdout.write).toBe(out);
			expect(process.stderr.write).toBe(err);
			expect((await runCliCapture(home.dir, ["drain", "--bogus"])).code).toBe(2);
		});

		test("a second call while one runs throws instead of sharing the writers", async () => {
			const first = runCliCapture(home.dir, ["drain", "--bogus"]);
			await expect(runCliCapture(home.dir, ["drain", "--bogus"])).rejects.toThrow("another call is still running");
			expect((await first).code).toBe(2);
		});
	});
});

describe("cli-help", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-cli-help-");
	});
	afterEach(() => home.remove());

	/** Commands that did not answer `<cmd> --help` before; `init`, `apply`, `onboarding`, `check-backup-migrates`, `lanes` already did. */
	const COMMANDS = [
		"status",
		"doctor",
		"gc",
		"backup",
		"freeze",
		"unfreeze",
		"gates",
		"inject",
		"drain",
		"deliveries",
		"omp",
		"quota",
		"restore",
		"reload",
		"monitors",
		"tasks",
		"skills",
		"dashboard",
		"units",
		"upload",
		"daemon",
	];

	describe("<command> --help", () => {
		test("prints that command's usage on stdout and exits 0", async () => {
			const runs = COMMANDS.map((command) => runMain(home.dir, [command, "--help"]).then((run) => ({ command, run })));
			for (const { command, run } of await Promise.all(runs)) {
				expect(run.code, `${command}: ${run.stderr}`).toBe(0);
				expect(run.stderr, command).toBe("");
				expect(run.stdout.startsWith(`usage:\n  ${command} `), command).toBe(true);
				// Only this command's lines: the next command's name does not open a line.
				const lines = run.stdout.split("\n").filter((line) => /^ {2}\S/.test(line));
				expect(
					lines.every((line) => line.startsWith(`  ${command}`)),
					command,
				).toBe(true);
			}
		});

		test("`daemon --help` prints usage without booting the daemon (a home with no config.json)", async () => {
			const bare = mkdtempSync(join(tmpdir(), "jabbu-cli-help-bare-"));
			try {
				const run = await runMain(bare, ["daemon", "--help"]);
				expect(run.code, run.stderr).toBe(0);
				expect(run.stdout.startsWith("usage:\n  daemon ")).toBe(true);
				expect(existsSync(join(bare, "jabbu.sock"))).toBe(false);
				expect(readdirSync(bare)).toEqual([]);
			} finally {
				rmSync(bare, { recursive: true, force: true });
			}
		});

		test("--help with another argument is refused as a usage error (exit 2, nothing on stdout)", async () => {
			const bare = mkdtempSync(join(tmpdir(), "jabbu-cli-help-extra-"));
			try {
				const runs = await Promise.all([
					runMain(home.dir, ["status", "--help", "x"]),
					runMain(bare, ["daemon", "--help", "x"]),
					runMain(home.dir, ["status", "--json", "--help"]),
				]);
				for (const run of runs) {
					expect(run.code, run.stderr).toBe(2);
					expect(run.stdout).toBe("");
				}
				expect(readdirSync(bare)).toEqual([]);
			} finally {
				rmSync(bare, { recursive: true, force: true });
			}
		});

		test("--help after a subcommand stays a usage error", async () => {
			const runs = await Promise.all([
				runMain(home.dir, ["skills", "lock", "--help"]),
				runMain(home.dir, ["quota", "status", "--help"]),
				runMain(home.dir, ["tasks", "list", "--help"]),
			]);
			for (const run of runs) {
				expect(run.code, run.stderr).toBe(2);
				expect(run.stdout).toBe("");
			}
		});

		// The cold-start budget (§8) rests on the shape of these two files, not on a stopwatch: help answers from the leaf
		// usage text, so `--help` reads no command module (and none of the daemon, dashboard or ledger code behind them).
		test("help.ts reads only the leaf usage module, and usage.ts reads nothing", () => {
			const sources = new Map(
				["help.ts", "usage.ts"].map((name) => [
					name,
					readFileSync(join(import.meta.dir, "..", "src", "cli", name), "utf8"),
				]),
			);
			const imports = (src: string): string[] =>
				[...src.matchAll(/^import[\s\S]*?from\s+"([^"]+)";/gm)].map((match) => match[1] ?? "");
			expect(imports(sources.get("help.ts") ?? "")).toEqual(["./usage"]);
			expect(imports(sources.get("usage.ts") ?? "")).toEqual([]);
			expect(sources.get("usage.ts") ?? "").not.toContain('from "./');
		});
	});
});

describe("cli-low", () => {
	const MAIN = join(import.meta.dir, "..", "src", "main.ts");

	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-cli-low-");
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

	describe("CLI argument errors are usage errors (exit 2, one line)", () => {
		test("unknown options, missing values and dash-leading values of every parser", async () => {
			const runs = await Promise.all([
				runMain(home.dir, ["drain", "--bogus"]),
				runMain(home.dir, ["drain", "--help", "x"]),
				runMain(home.dir, ["drain", "--timeout"]),
				runMain(home.dir, ["backup", "--keep", "-1"]),
				runMain(home.dir, ["inject", "--bogus"]),
				runMain(home.dir, ["inject", "--origin", "discord/dm/200000000000000001", "--as-owner", "--text"]),
			]);
			const commands = ["drain", "drain", "drain", "backup", "inject", "inject"];
			for (const [i, run] of runs.entries()) expectUsageLine(run, commands[i] ?? "");
		});

		test("the retired feedback command is unknown: usage text, exit 2", async () => {
			const run = await runMain(home.dir, ["feedback"]);
			expect(run.code).toBe(2);
			expect(run.stderr.startsWith("usage: jabbu-pocket <command>")).toBe(true);
			expect(run.stderr).not.toMatch(/^\s+feedback\b/m);
		});

		test("the retired briefing and offsite commands are unknown: usage text, exit 2; tasks flow is a one-line usage error", async () => {
			const [briefing, offsite, flow] = await Promise.all([
				runMain(home.dir, ["briefing", "--out", join(home.dir, "b.png")]),
				runMain(home.dir, ["offsite"]),
				runMain(home.dir, ["tasks", "flow", "--out", join(home.dir, "flow")]),
			]);
			for (const run of [briefing, offsite]) {
				expect(run.code).toBe(2);
				expect(run.stderr.startsWith("usage: jabbu-pocket <command>")).toBe(true);
				expect(run.stderr).not.toMatch(/briefing|offsite \[|tasks flow/);
			}
			expectUsageLine(flow, "tasks");
			expect(flow.stderr).toBe("tasks: unknown subcommand flow (jabbu-pocket --help)\n");
		});

		test("drain --timeout '' is refused instead of meaning 0 minutes", async () => {
			const run = await runMain(home.dir, ["drain", "--wait", "--timeout", ""]);
			expect(run.code).toBe(2);
			expect(run.stderr).toContain("drain: --timeout must be");
		});

		test("inject --text '' or blanks is refused before the daemon is asked", async () => {
			for (const text of ["", "   \n"]) {
				const run = await runMain(home.dir, [
					"inject",
					"--origin",
					"discord/dm/200000000000000001",
					"--as-owner",
					"--text",
					text,
				]);
				expect(run.code).toBe(2);
				expect(run.stderr).toContain("--text is empty");
				expect(run.stderr).not.toContain("daemon not reachable");
			}
		});
	});

	describe("CLI commands without a daemon", () => {
		test("inject into a home without config.json fails at once and names JABBU_HOME", async () => {
			const run = await runMain(join(home.dir, "missing"), [
				"inject",
				"--origin",
				"discord/dm/200000000000000001",
				"--as-owner",
				"--text",
				"hi",
			]);
			expect(run.code).toBe(1);
			expect(run.stderr).toContain("set JABBU_HOME");
			expect(run.stderr).not.toContain("daemon not reachable");
		});

		test("--version and version print the package version and exit 0", async () => {
			for (const command of ["--version", "version"]) {
				const run = await runCliCapture(home.dir, [command]);
				expect(run.code).toBe(0);
				expect(run.stdout).toMatch(/^jabbu-pocket \d+\.\d+\.\d+\n$/);
				expect(run.stderr).toBe("");
			}
			expect((await runCliCapture(home.dir, ["--version", "extra"])).code).toBe(2);
		});

		test("a relative JABBU_HOME is refused with exit 2 before any command runs", async () => {
			const run = await runCliCapture(home.dir, ["doctor"], { JABBU_HOME: "relative-home" });
			expect(run.code).toBe(2);
			expect(run.stdout).toBe("");
			expect(run.stderr).toContain("JABBU_HOME must be absolute");
		});

		test("daemon before init points at the init command (r55 newuser F5)", async () => {
			const missing = join(home.dir, "no-such-home");
			const run = await runCliCapture(missing, ["daemon"]);
			expect(run.code).toBe(1);
			expect(run.stdout).toBe("");
			expect(run.stderr).toBe(`daemon: home_missing: ${missing} (no home yet: run the \`init\` command first)\n`);
		});

		test("daemon, doctor, reload and --help refuse stray arguments (exit 2, one line)", async () => {
			// A home with no config.json: without the guard `daemon` would fail on the config (exit 1).
			const bare = mkdtempSync(join(tmpdir(), "jabbu-cli-bare-"));
			try {
				const runs = [
					await runMain(bare, ["daemon", "--help", "x"]),
					await runCliCapture(home.dir, ["doctor", "extra"]),
					await runCliCapture(home.dir, ["reload", "--force"]),
				];
				const commands = ["daemon", "doctor", "reload"];
				for (const [i, run] of runs.entries()) expectUsageLine(run, commands[i] ?? "");
				// `--help`/`help` with extras print the usage (exit 2), not a one-line error.
				for (const args of [
					["--help", "extra"],
					["help", "extra"],
				] as const) {
					const run = await runCliCapture(home.dir, [...args]);
					expect(run.code).toBe(2);
					expect(run.stdout).toBe("");
					expect(run.stderr.startsWith("usage: jabbu-pocket <command>")).toBe(true);
				}
			} finally {
				rmSync(bare, { recursive: true, force: true });
			}
		});

		test("reload says the daemon is not reachable, exit 1", async () => {
			const run = await runMain(home.dir, ["reload"]);
			expect(run.code).toBe(1);
			expect(run.stderr).toStartWith("reload: daemon not reachable (");
			expect(run.stderr).not.toContain("Error:");
		});

		test("reload refuses a daemon answer of the wrong shape instead of a TypeError (qa-l #4)", async () => {
			const answers: unknown[] = [
				{ ok: true },
				{ ok: true, changed: ["a"], restartRequired: "model", cli: [] },
				{ ok: true, changed: [1], restartRequired: [], cli: [] },
				{ ok: true, changed: [], restartRequired: [], cli: [], warnings: ["nope"] },
				{ ok: true, changed: [], restartRequired: [], cli: [], warnings: [{ field: "x" }] },
				null,
			];
			for (const answer of answers) {
				const server = startIpcServer(join(home.dir, "jabbu.sock"), async () => answer);
				try {
					const run = await runCliCapture(home.dir, ["reload"]);
					expect(run.code).toBe(1);
					expect(run.stdout).toBe("");
					expect(run.stderr).toBe("reload: unexpected daemon answer\n");
				} finally {
					server.stop();
				}
			}
			const good = startIpcServer(join(home.dir, "jabbu.sock"), async () => ({
				ok: true,
				changed: ["mentionFreeChannels"],
				restartRequired: [],
				cli: ["x", "y"],
			}));
			try {
				const run = await runCliCapture(home.dir, ["reload"]);
				expect(run.code, run.stderr).toBe(0);
				expect(run.stdout).toBe("config_reloaded changed=mentionFreeChannels restart_required=- cli=x,y\n");
			} finally {
				good.stop();
			}
			const warned = startIpcServer(join(home.dir, "jabbu.sock"), async () => ({
				ok: true,
				changed: ["mentionFreeChannels"],
				restartRequired: [],
				cli: ["x", "y"],
				warnings: [{ field: "recorrdsRepo", reason: "unknown_key" }],
			}));
			try {
				const run = await runCliCapture(home.dir, ["reload"]);
				expect(run.code, run.stderr).toBe(0);
				expect(run.stdout).toBe(
					"config_reloaded changed=mentionFreeChannels restart_required=- cli=x,y\nconfig_warnings: recorrdsRepo (unknown_key)\n",
				);
			} finally {
				warned.stop();
			}
		});

		test("status warns when the daemon version differs from this checkout", async () => {
			const server = startIpcServer(join(home.dir, "jabbu.sock"), async () => ({
				ok: true,
				status: emptyStatus({
					version: "0.0.0-old",
				}),
			}));
			try {
				const run = await runCliCapture(home.dir, ["status", "--json"]);
				expect(run.code).toBe(0);
				expect(JSON.parse(run.stdout).version).toBe("0.0.0-old");
				expect(run.stderr).toContain("daemon version 0.0.0-old differs from this checkout");
			} finally {
				server.stop();
			}
		});

		test("status warns when the daemon accepts but never answers, and still falls back to the database (r36 F1)", async () => {
			openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul").close();
			// The handler never replies, so the CLI waits out its IPC timeout (the test hook shortens the real 10s).
			const server = startIpcServer(join(home.dir, "jabbu.sock"), () => new Promise(() => {}));
			try {
				const hook = { JABBU_TEST_HOOKS: "1", JABBU_TEST_STATUS_IPC_MS: "200" };
				const run = await runCliCapture(home.dir, ["status", "--json"], hook);
				expect(run.code).toBe(0);
				expect(JSON.parse(run.stdout).daemonRunning).toBe(false);
				expect(run.stderr).toContain("did not answer within 0.2s");
			} finally {
				server.stop();
			}
		}, 30_000);

		test("status names a bad daemon reply instead of blaming a 10s timeout (r48 CLI F1)", async () => {
			openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul").close();
			// The daemon answers, but with garbage: reply once the request arrives, so the CLI reads the bad line.
			const server = Bun.listen({
				unix: join(home.dir, "jabbu.sock"),
				socket: {
					data(socket) {
						socket.write("not-json\n");
						socket.end();
					},
				},
			});
			try {
				const run = await runCliCapture(home.dir, ["status", "--json"]);
				expect(run.code).toBe(0);
				expect(JSON.parse(run.stdout).daemonRunning).toBe(false);
				expect(run.stderr).toContain("daemon answered, but the reply was not usable JSON");
				expect(run.stderr).not.toContain("did not answer within 10s");
			} finally {
				server.stop(true);
			}
		}, 10_000);

		test("status names a closed daemon connection instead of blaming a 10s timeout (r48 CLI F1)", async () => {
			openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul").close();
			// The daemon takes the request and closes without answering: the CLI must name the close, not a timeout.
			const server = Bun.listen({
				unix: join(home.dir, "jabbu.sock"),
				socket: {
					data(socket) {
						socket.end();
					},
				},
			});
			try {
				const run = await runCliCapture(home.dir, ["status", "--json"]);
				expect(run.code).toBe(0);
				expect(JSON.parse(run.stdout).daemonRunning).toBe(false);
				expect(run.stderr).toContain("did not answer (ipc connection closed without a response)");
				expect(run.stderr).not.toContain("did not answer within 10s");
			} finally {
				server.stop(true);
			}
		}, 10_000);

		test("status warns when the daemon head differs from this checkout (r34 F4)", async () => {
			const server = startIpcServer(join(home.dir, "jabbu.sock"), async () => ({
				ok: true,
				status: emptyStatus({
					version: "0.2.0",
					head: "0000000000000000000000000000000000000000",
				}),
			}));
			try {
				const run = await runCliCapture(home.dir, ["status", "--json"]);
				expect(run.code).toBe(0);
				expect(run.stderr).toContain("daemon head 0000000 differs from this checkout");
				expect(run.stderr).not.toContain("daemon version");
			} finally {
				server.stop();
			}
		});

		test("status stays quiet when the daemon head matches this checkout (r34 F4)", async () => {
			const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { stdout: "pipe", stderr: "pipe" })
				.stdout.toString()
				.trim();
			const server = startIpcServer(join(home.dir, "jabbu.sock"), async () => ({
				ok: true,
				status: emptyStatus({
					version: packageVersion(),
					head,
				}),
			}));
			try {
				const run = await runCliCapture(home.dir, ["status", "--json"]);
				expect(run.code).toBe(0);
				expect(run.stderr).not.toContain("differs from this checkout");
			} finally {
				server.stop();
			}
		});

		test("status falls back to the version warning when the daemon head is unknown (r34 F4)", async () => {
			const server = startIpcServer(join(home.dir, "jabbu.sock"), async () => ({
				ok: true,
				status: emptyStatus({
					version: "0.0.0-old",
					head: "unknown",
				}),
			}));
			try {
				const run = await runCliCapture(home.dir, ["status", "--json"]);
				expect(run.code).toBe(0);
				expect(run.stderr).toContain("daemon version 0.0.0-old differs from this checkout");
				expect(run.stderr).not.toContain("daemon head");
			} finally {
				server.stop();
			}
		});

		test("status falls back to the database without reading the bot token, and works on a db-only home", async () => {
			openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul").close();
			chmodSync(join(home.dir, "secrets", "discord-bot-token"), 0o644);
			const loose = await runMain(home.dir, ["status", "--json"]);
			expect(loose.code, loose.stderr).toBe(0);
			expect(JSON.parse(loose.stdout).ompVersion).toBe("omp/0.0.0-stub");

			rmSync(join(home.dir, "config.json"));
			const dbOnly = await runMain(home.dir, ["status", "--json"]);
			expect(dbOnly.code, dbOnly.stderr).toBe(0);
			expect(JSON.parse(dbOnly.stdout).ompVersion).toBe("unknown");
		});
	});

	describe("jabbu-pocket skills rollback", () => {
		test("an empty JABBU_SKILLS_DIR is unset: the agent skills root, never the current directory", () => {
			const cwd = join(home.dir, "cwd");
			mkdirSync(join(cwd, "foo", "revisions"), { recursive: true });
			writeFileSync(join(cwd, "foo", "SKILL.md"), "current\n");
			writeFileSync(join(cwd, "foo", "revisions", "20260101-000000.md"), "old\n");
			const run = Bun.spawnSync([process.execPath, MAIN, "skills", "rollback", "foo"], {
				env: { HOME: home.dir, PATH: "/usr/bin:/bin", JABBU_TEST_HOOKS: "1", JABBU_SKILLS_DIR: "" },
				cwd,
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(run.exitCode).toBe(1);
			expect(run.stderr.toString()).toContain(join(home.dir, ".omp", "agent", "managed-skills", "foo"));
			expect(readFileSync(join(cwd, "foo", "SKILL.md"), "utf8")).toBe("current\n");
		});
	});

	describe("jabbu-pocket doctor dispatch host names", () => {
		test("a control character in a dispatchHosts name cannot forge a doctor line", async () => {
			const path = join(home.dir, "config.json");
			const config = JSON.parse(readFileSync(path, "utf8"));
			writeFileSync(
				path,
				JSON.stringify({ ...config, dispatchHosts: { "evil\nok forged": { ssh: "wsl", runtime: "ssh-omp" } } }),
				{ mode: 0o600 },
			);
			const run: ProcessRunner = async () => ({ code: 0, stdout: "omp: current (v10)\n", stderr: "", timedOut: false });
			const lines: string[] = [];
			await doctorCommand(home.dir, (line) => lines.push(line), { doctor: async () => 0, run });
			const hostLines = lines.filter((line) => line.includes("evil"));
			expect(hostLines).toEqual([
				"ok dispatch host evil\\u000aok forged: ssh wsl",
				"ok ssh-omp runtime on evil\\u000aok forged: omp: current (v10)",
			]);
			for (const line of lines) expect(line).not.toContain("\n");
			expect(existsSync(path)).toBe(true);
		});
	});

	describe("tasks CLI reads (qa-l low B)", () => {
		const dbPath = () => join(home.dir, "jabbu.db");
		function registerTask(title: string): string {
			const ledger = openTaskLedger(dbPath(), "Asia/Seoul");
			const row = ledger.register({
				title,
				risk: "L2",
				originKey: "discord/dm/200000000000000001/t/700000000000000001",
				threadRef: "200000000000000001:700000000000000001",
				host: null,
				repo: "/r/repo",
				acceptance: acceptanceItems(["a"]),
			});
			ledger.close();
			return row.taskId;
		}

		// qa-l #45: a title with a terminal escape must not forge a row or move the cursor.
		test("tasks list escapes control characters of ledger text", async () => {
			registerTask("real\u001b[2K\nforged  working  L0");
			const list = await runCliCapture(home.dir, ["tasks", "list"]);
			expect(list.code, list.stderr).toBe(0);
			expect(list.stdout).not.toContain("\u001b");
			expect(list.stdout).toContain("\\u001b[2K\\u000aforged");
			expect(list.stdout.trimEnd().split("\n")).toHaveLength(1);
		});

		// qa-l #40: an owner-paused task reads as paused in the text list and the json.
		test("tasks list marks a paused task in text and json", async () => {
			const id = registerTask("pausable");
			const ledger = openTaskLedger(dbPath(), "Asia/Seoul");
			ledger.pauseTask(id);
			ledger.close();
			expect((await runCliCapture(home.dir, ["tasks", "list"])).stdout).toContain("(멈춤)");
			const json = JSON.parse((await runCliCapture(home.dir, ["tasks", "list", "--json"])).stdout) as {
				tasks: Array<{ paused: boolean }>;
			};
			expect(json.tasks.map((task) => task.paused)).toEqual([true]);
		});

		test("tasks and monitors reject extra positional arguments instead of silently dropping them", async () => {
			const id = registerTask("one-target");
			expect((await runCliCapture(home.dir, ["tasks", "show", id, "extra"])).code).toBe(2);
			expect((await runCliCapture(home.dir, ["tasks", "list", "extra"])).code).toBe(2);
			// The mutating case: two ids on close must close nothing, not just the first.
			const closed = await runCliCapture(home.dir, ["tasks", "close", id, id, "--as", "done"]);
			expect(closed.code, closed.stderr).toBe(2);
			const ledger = openTaskLedger(dbPath(), "Asia/Seoul");
			expect(ledger.require(id).status).not.toBe("done");
			ledger.close();
			const monitorShown = await runCliCapture(home.dir, ["monitors", "show", "nosuch", "extra"]);
			expect(monitorShown.code, monitorShown.stderr).toBe(2);
			expect(monitorShown.stderr).toContain("too many arguments");
		});

		test("tasks flags belong to their subcommand: --as only for close, --json only for list", async () => {
			const id = registerTask("flag-target");
			expect((await runCliCapture(home.dir, ["tasks", "list", "--as", "done"])).code).toBe(2);
			expect((await runCliCapture(home.dir, ["tasks", "show", id, "--as", "done"])).code).toBe(2);
			expect((await runCliCapture(home.dir, ["tasks", "close", id, "--json"])).code).toBe(2);
			expect((await runCliCapture(home.dir, ["tasks", "list", "--json"])).code).toBe(0);
			const closed = await runCliCapture(home.dir, ["tasks", "close", id, "--as", "done"]);
			expect(closed.code, closed.stderr).toBe(0);
		});

		// qa-l #44: a ledger from before task_transitions existed shows its task with an empty history.
		test("tasks show on a ledger without task_transitions is not a raw SQLiteError", async () => {
			const id = registerTask("old ledger");
			const db = new Database(dbPath(), { strict: true });
			db.run("DROP TABLE task_transitions");
			db.close();
			const show = await runCliCapture(home.dir, ["tasks", "show", id]);
			expect(show.stderr).not.toContain("SQLiteError");
			expect(JSON.parse(show.stdout.trim().split("\n")[0] ?? "{}").history).toEqual([]);
		});

		// qa-l #43: a WAL ledger on a read-only directory cannot create -shm/-wal; it is still read (immutable).
		test("tasks list and show read a WAL ledger in a read-only directory", async () => {
			const id = registerTask("on a read-only medium");
			expect(existsSync(`${dbPath()}-wal`)).toBe(false);
			chmodSync(home.dir, 0o555);
			try {
				const list = await runCliCapture(home.dir, ["tasks", "list", "--json"]);
				expect(list.code, list.stderr).toBe(0);
				expect(JSON.parse(list.stdout).tasks).toHaveLength(1);
				const show = await runCliCapture(home.dir, ["tasks", "show", id]);
				expect(show.stderr).not.toContain("SQLiteError");
			} finally {
				chmodSync(home.dir, 0o755);
			}
		});
	});
});
