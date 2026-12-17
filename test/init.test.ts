import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { initCommand } from "../src/cli/init";
import { loadConfig } from "../src/config";
import { EXIT_START_REFUSED } from "../src/discord/app-check";
import { renderUnit } from "../src/ops/units-render";
import { runCliCapture } from "./helpers/daemon-process";
import { isRoot } from "./helpers/privileges";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

describe("init", () => {
	const MAIN = join(import.meta.dir, "..", "src", "main.ts");
	const OWNER = "100000000000000001"; // gitleaks:allow (fake snowflake)
	const APP = "100000000000000002"; // gitleaks:allow (fake snowflake)

	const dirs: string[] = [];
	const tempDir = (prefix: string): string => trackedTempDir(dirs, prefix);
	afterAll(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	/** `jabbu-pocket init` in a child process whose HOME and JABBU_HOME both point into a temp dir. */
	function init(args: string[], home: string, path = ""): { code: number; out: string; err: string } {
		const run = Bun.spawnSync([process.execPath, MAIN, "init", ...args], {
			env: { HOME: join(home, ".."), JABBU_HOME: home, PATH: path },
			stdout: "pipe",
			stderr: "pipe",
		});
		return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
	}

	const mode = (path: string): number => statSync(path).mode & 0o777;

	function filesUnder(dir: string): string[] {
		return readdirSync(dir, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => join(entry.parentPath, entry.name));
	}

	function freshHome(): string {
		return join(tempDir("jabbu-init-"), ".jabbu");
	}

	describe("jabbu-pocket init: the printed next-step commands", () => {
		test("a home with a space and a quote still parses in bash and unquotes to the same paths", () => {
			const home = join(tempDir("jabbu-init-"), "a b", "it's");
			const run = init(["--owner", OWNER, "--app-id", APP, "--omp", process.execPath], home);
			expect(run.code, run.err).toBe(0);
			const commands = run.out.split("\n").filter((line) => line.startsWith("  cat >") || line.includes("JABBU_HOME="));
			expect(commands.length).toBe(2);
			const script = commands
				.map((line) => line.replace("cat >", "printf '%s\\n'").replace("jb doctor", "/usr/bin/printenv JABBU_HOME"))
				.join("\n");
			const syntax = Bun.spawnSync(["bash", "-n", "-c", script], { stderr: "pipe" });
			expect(syntax.stderr.toString()).toBe("");
			expect(syntax.exitCode).toBe(0);
			const unquoted = Bun.spawnSync(["bash", "-c", script], { stdout: "pipe", stderr: "pipe" });
			expect(unquoted.stdout.toString().split("\n")).toEqual([join(home, "secrets", "discord-bot-token"), home, ""]);
		});
	});

	describe("jabbu-pocket init", () => {
		test("AC-1: creates home, secrets, workspace, config.json; loadConfig accepts it once tokens exist", () => {
			const home = freshHome();
			const run = init(["--owner", OWNER, "--app-id", APP, "--omp", process.execPath], home);
			expect(run.err).toBe("");
			expect(run.code).toBe(0);
			expect(mode(home)).toBe(0o700);
			expect(mode(join(home, "secrets"))).toBe(0o700);
			expect(statSync(join(home, "workspace")).isDirectory()).toBe(true);
			expect(mode(join(home, "workspace"))).toBe(0o700);
			expect(mode(join(home, "config.json"))).toBe(0o600);
			expect(run.out).toContain(join(home, "secrets", "discord-bot-token"));
			expect(run.out).toContain("doctor");

			writeFileSync(join(home, "secrets", "discord-bot-token"), "fake-discord-token\n", { mode: 0o600 });
			const config = loadConfig(home);
			expect(config.channels.discord?.ownerUserId).toBe(OWNER);
			expect(config.channels.discord?.applicationId).toBe(APP);
			const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
			expect(raw.channels).toEqual({
				discord: { ownerUserId: OWNER, botTokenFile: "secrets/discord-bot-token", applicationId: APP },
			});
			expect(config.ompExecutable).toBe(process.execPath);
			expect(config.workspaceDir).toBe(join(home, "workspace"));
			expect(config.channels.discord?.botTokenFile).toBe(join(home, "secrets", "discord-bot-token"));
			expect(config.sessionRetentionDays).toBe(30);
		});

		test("--platform discord writes a Discord-only config that loads once the bot token file exists", () => {
			const home = freshHome();
			const owner = OWNER;
			const app = APP;
			const run = init(["--platform", "discord", "--owner", owner, "--app-id", app, "--omp", process.execPath], home);
			expect(run.err).toBe("");
			expect(run.code).toBe(0);
			expect(run.out).toContain(join(home, "secrets", "discord-bot-token"));
			const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
			expect(raw.channels).toEqual({
				discord: { ownerUserId: owner, botTokenFile: "secrets/discord-bot-token", applicationId: app },
			});
			writeFileSync(join(home, "secrets", "discord-bot-token"), "fake-discord-token\n", { mode: 0o600 });
			const config = loadConfig(home);
			expect(config.channels.discord?.ownerUserId).toBe(owner);
		});

		test("--platform discord without a Discord id for --owner or --app-id exits 2 and creates nothing", () => {
			for (const args of [
				["--owner", "U0123456789", "--app-id", APP],
				["--owner", OWNER],
			]) {
				const home = freshHome();
				const run = init(["--platform", "discord", ...args, "--omp", process.execPath], home);
				expect(run.code).toBe(2);
				expect(run.err).toContain("must be a Discord id");
				expect(existsSync(home)).toBe(false);
			}
		});

		test("AC-1: --workspace is used as an absolute workspaceDir; --omp falls back to omp on PATH", () => {
			const home = freshHome();
			const bin = tempDir("jabbu-init-bin-");
			const omp = join(bin, "omp");
			writeFileSync(omp, "#!/bin/sh\n");
			chmodSync(omp, 0o755);
			const workspace = join(tempDir("jabbu-init-ws-"), "work");
			const run = init(["--owner", OWNER, "--app-id", APP, "--workspace", workspace], home, bin);
			expect(run.err).toBe("");
			expect(run.code).toBe(0);
			const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
			expect(raw.ompExecutable).toBe(omp);
			expect(raw.workspaceDir).toBe(workspace);
			expect(statSync(workspace).isDirectory()).toBe(true);
			expect(mode(workspace)).toBe(0o700);
		});

		test("AC-2: an existing config.json is left byte-identical and init exits 2", () => {
			const home = freshHome();
			mkdirSync(home, { recursive: true, mode: 0o700 });
			const before = '{"schemaVersion": 1, "mine": true}\n';
			writeFileSync(join(home, "config.json"), before, { mode: 0o600 });
			const run = init(["--owner", OWNER, "--app-id", APP, "--omp", process.execPath], home);
			expect(run.code).toBe(2);
			expect(readFileSync(join(home, "config.json"), "utf8")).toBe(before);
			expect(readdirSync(home)).toEqual(["config.json"]);
		});

		test("a config created between the pre-check and the write gets the clean refusal, never EEXIST (r34 F6)", () => {
			// The race window is between the pre-check (config.json absent) and the "wx" write. Another writer lands in it
			// deterministically here: the last directory init creates before the write (the workspace) triggers it. A
			// separate watcher process racing the real init only won by scheduling luck and lost on loaded CI runners.
			const home = freshHome();
			const target = join(home, "config.json");
			const marker = '{"other writer": true}\n';
			const realMkdir = fs.mkdirSync;
			const mkdir = spyOn(fs, "mkdirSync").mockImplementation(((
				path: fs.PathLike,
				options?: fs.MakeDirectoryOptions,
			) => {
				const made = realMkdir(path, options);
				if (path === join(home, "workspace")) writeFileSync(target, marker, { flag: "wx" });
				return made;
			}) as typeof fs.mkdirSync);
			let err = "";
			const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
				err += String(chunk);
				return true;
			}) as typeof process.stderr.write);
			let code: number;
			try {
				code = initCommand(["--owner", OWNER, "--app-id", APP, "--omp", process.execPath], {
					HOME: join(home, ".."),
					JABBU_HOME: home,
					PATH: "",
				});
			} finally {
				stderr.mockRestore();
				mkdir.mockRestore();
			}
			expect(code).toBe(2);
			expect(err).toContain("already exists; nothing changed");
			expect(err).not.toContain("EEXIST");
			expect(readFileSync(target, "utf8")).toBe(marker);
		});

		for (const [name, args] of [
			["missing --owner", ["--app-id", APP, "--omp", process.execPath]],
			["missing --app-id", ["--owner", OWNER, "--omp", process.execPath]],
			["non-numeric owner", ["--owner", "u0123456789", "--app-id", APP, "--omp", process.execPath]],
			["too short owner", ["--owner", "1000001", "--app-id", APP, "--omp", process.execPath]],
		] as Array<[string, string[]]>) {
			test(`AC-2: ${name} exits 2 and creates nothing`, () => {
				const home = freshHome();
				const run = init(args, home);
				expect(run.code).toBe(2);
				expect(run.err).not.toBe("");
				expect(existsSync(home)).toBe(false);
			});
		}

		test("a non-executable --omp exits 2 and creates nothing", () => {
			const home = freshHome();
			const omp = join(tempDir("jabbu-init-omp-"), "omp");
			writeFileSync(omp, "#!/bin/sh\n", { mode: 0o644 });
			const run = init(["--owner", OWNER, "--app-id", APP, "--omp", omp], home);
			expect(run.code).toBe(2);
			expect(run.err).toContain("is not executable");
			expect(existsSync(home)).toBe(false);
		});

		test("a file where the home, the workspace or one of their parents goes exits 2 and creates nothing", () => {
			const root = tempDir("jabbu-init-files-");
			const file = join(root, "plain-file");
			writeFileSync(file, "x");
			const workspaceCases = [file, join(file, "ws")];
			for (const workspace of workspaceCases) {
				const home = join(root, "home");
				const run = init(
					["--owner", OWNER, "--app-id", APP, "--omp", process.execPath, "--workspace", workspace],
					home,
				);
				expect(run.code).toBe(2);
				expect(run.err).toContain(`--workspace ${workspace}`);
				expect(run.err).not.toContain("Error:");
				expect(existsSync(home)).toBe(false);
			}
			for (const home of [file, join(file, ".jabbu")]) {
				const run = init(["--owner", OWNER, "--app-id", APP, "--omp", process.execPath], home);
				expect(run.code).toBe(2);
				expect(run.err).toContain(`home ${home}`);
				expect(run.err).not.toContain("Error:");
			}
			// HOME is `root` here; `.bun` is the child bun's own cache, not something init made.
			expect(readdirSync(root).filter((name) => name !== ".bun")).toEqual(["plain-file"]);
		});

		test("an empty JABBU_HOME is unset: the home is ~/.jabbu, nothing lands in the current directory", () => {
			const cwd = tempDir("jabbu-init-cwd-");
			const userHome = tempDir("jabbu-init-home-");
			const empty = Bun.spawnSync(
				[process.execPath, MAIN, "init", "--owner", OWNER, "--app-id", APP, "--omp", process.execPath],
				{
					env: { HOME: userHome, JABBU_HOME: "", PATH: "" },
					cwd,
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			expect(empty.stderr.toString()).toBe("");
			expect(empty.exitCode).toBe(0);
			expect(existsSync(join(userHome, ".jabbu", "config.json"))).toBe(true);
			expect(empty.stdout.toString()).not.toContain("JABBU_HOME=");
			expect(readdirSync(cwd)).toEqual([]);
		});

		test("a directory as --omp and an empty --omp or --workspace exit 2 and create nothing", () => {
			const home = freshHome();
			const cases: Array<[string[], string]> = [
				[["--owner", OWNER, "--app-id", APP, "--omp", tempDir("jabbu-init-dir-")], "is a directory"],
				[["--owner", OWNER, "--app-id", APP, "--omp", ""], "--omp is empty"],
				[["--owner", OWNER, "--app-id", APP, "--omp", process.execPath, "--workspace", ""], "--workspace is empty"],
			];
			for (const [args, message] of cases) {
				const run = init(args, home);
				expect(run.code).toBe(2);
				expect(run.err).toContain(message);
				expect(existsSync(home)).toBe(false);
			}
		});

		test("a relative --omp exits 2 and creates nothing", () => {
			const home = freshHome();
			for (const omp of ["./omp", "omp", "bin/omp"]) {
				const run = init(["--owner", OWNER, "--app-id", APP, "--omp", omp], home);
				expect(run.code).toBe(2);
				expect(run.err).toContain("--omp must be an absolute path");
				expect(existsSync(home)).toBe(false);
			}
		});

		test("a relative --workspace exits 2 and creates nothing", () => {
			const home = freshHome();
			for (const workspace of ["work", "./work", "a/b"]) {
				const run = init(
					["--owner", OWNER, "--app-id", APP, "--omp", process.execPath, "--workspace", workspace],
					home,
				);
				expect(run.code).toBe(2);
				expect(run.err).toContain("--workspace must be absolute");
				expect(existsSync(home)).toBe(false);
			}
		});

		test("r44 F1: a pre-existing --workspace keeps its mode", () => {
			const home = freshHome();
			const workspace = join(tempDir("jabbu-init-ws-"), "shared");
			mkdirSync(workspace, { recursive: true, mode: 0o755 });
			chmodSync(workspace, 0o755);
			const run = init(["--owner", OWNER, "--app-id", APP, "--omp", process.execPath, "--workspace", workspace], home);
			expect(run.err).toBe("");
			expect(run.code).toBe(0);
			expect(mode(workspace)).toBe(0o755);
			const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
			expect(raw.workspaceDir).toBe(workspace);
		});

		test("r44 F1: a pre-existing --workspace reached through a symlink keeps the target's mode", () => {
			const home = freshHome();
			const outside = join(tempDir("jabbu-init-outside-"), "shared");
			mkdirSync(outside, { mode: 0o755 });
			chmodSync(outside, 0o755);
			const link = join(tempDir("jabbu-init-ws-"), "link");
			symlinkSync(outside, link);
			const run = init(["--owner", OWNER, "--app-id", APP, "--omp", process.execPath, "--workspace", link], home);
			expect(run.err).toBe("");
			expect(run.code).toBe(0);
			expect(mode(outside)).toBe(0o755);
		});

		test("--help prints the usage and exits 0", () => {
			const home = freshHome();
			const run = init(["--help"], home);
			expect(run.code).toBe(0);
			expect(run.out).toContain("init [--platform discord] --owner <Discord user id>");
			expect(existsSync(home)).toBe(false);
		});

		test("no omp on PATH and no --omp exits 2 and creates nothing", () => {
			const home = freshHome();
			const run = init(["--owner", OWNER, "--app-id", APP], home, tempDir("jabbu-init-empty-path-"));
			expect(run.code).toBe(2);
			expect(run.err).toContain("omp");
			expect(existsSync(home)).toBe(false);
		});

		test("AC-3: secrets stays empty and no file under the home holds a token", () => {
			const home = freshHome();
			expect(init(["--owner", OWNER, "--app-id", APP, "--omp", process.execPath], home).code).toBe(0);
			expect(readdirSync(join(home, "secrets"))).toEqual([]);
			const files = filesUnder(home);
			expect(files).toContain(join(home, "config.json"));
			for (const file of files) {
				const text = readFileSync(file, "utf8");
				expect(text).not.toMatch(/[\w-]{24}\.[\w-]{6}\.[\w-]{27,}/);
			}
		});

		test("qa-l #5: a secrets symlink is refused and its target keeps its mode", () => {
			const home = freshHome();
			const outside = join(tempDir("jabbu-init-outside-"), "shared");
			mkdirSync(outside, { mode: 0o755 });
			chmodSync(outside, 0o755);
			mkdirSync(home, { recursive: true, mode: 0o700 });
			symlinkSync(outside, join(home, "secrets"));
			const run = init(["--owner", OWNER, "--app-id", APP, "--omp", process.execPath], home);
			expect(run.code).toBe(2);
			expect(run.err).toContain("secrets");
			expect(mode(outside)).toBe(0o755);
			expect(existsSync(join(home, "config.json"))).toBe(false);
		});
	});
});

describe("units", () => {
	const REPO = resolve(import.meta.dir, "..");
	const MAIN = join(REPO, "src", "main.ts");
	const UNITS = [
		"jabbu-backup.service",
		"jabbu-backup.timer",
		"jabbu-dashboard.service",
		"jabbu-gc.service",
		"jabbu-gc.timer",
		"jabbu.service",
	];
	const SERVICES = UNITS.filter((name) => name.endsWith(".service"));

	const dirs: string[] = [];
	const tempDir = (prefix: string): string => trackedTempDir(dirs, prefix);
	afterAll(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	/** `jabbu-pocket units render …` in-process with HOME in a temp dir; JABBU_HOME only when given. */
	async function render(
		args: string[],
		home: string,
		jabbuHome?: string,
	): Promise<{ code: number; out: string; err: string }> {
		const run = await runCliCapture(jabbuHome, ["units", "render", ...args], { HOME: home });
		return { code: run.code, out: run.stdout, err: run.stderr };
	}

	/** Dry-run output split back into `# <file>` sections. */
	function sections(out: string): Map<string, string> {
		const result = new Map<string, string>();
		for (const chunk of out.split(/^# (?=\S+\.(?:service|timer)$)/m).slice(1)) {
			const newline = chunk.indexOf("\n");
			result.set(chunk.slice(0, newline), chunk.slice(newline + 1));
		}
		return result;
	}

	/** The body of a unit's `[Service]` section: a directive placed outside it is not a service directive. */
	function serviceSection(unit: string): string {
		const lines = unit.split("\n");
		const start = lines.findIndex((line) => line.trim() === "[Service]");
		if (start < 0) return "";
		const end = lines.findIndex((line, index) => index > start && /^\[[^\]]+\]$/.test(line));
		return (end < 0 ? lines.slice(start + 1) : lines.slice(start + 1, end)).join("\n");
	}

	describe("jabbu-pocket units render --dry-run", () => {
		test("AC-4: placeholders and owner paths are gone; ExecStart is this bun and this checkout", async () => {
			const home = tempDir("jabbu-units-home-");
			const run = await render(["--dry-run"], home);
			expect(run.err).toBe("");
			expect(run.code).toBe(0);
			expect(run.out).not.toMatch(/@[A-Z_]+@/);
			// The renderer's own inputs (this bun, this checkout, the temp HOME) may live under a user's /home;
			// no other home path (a hardcoded owner path) may appear in the output.
			const scrubbed = run.out
				.replaceAll(process.execPath, "<bun>")
				.replaceAll(REPO, "<repo>")
				.replaceAll(dirname(process.execPath), "<bun-dir>")
				.replaceAll(home, "<home>");
			expect(scrubbed).not.toContain("/home/");

			const units = sections(run.out);
			expect([...units.keys()].sort()).toEqual(UNITS);
			for (const [name, command] of [
				["jabbu.service", "daemon"],
				["jabbu-backup.service", "backup"],
				["jabbu-gc.service", "gc"],
				["jabbu-dashboard.service", "dashboard"],
			] as const) {
				// `--no-env-file`: the daemon took `~/.env` in through Bun's automatic loading and handed it to every omp
				// child, so each rendered service starts bun with the flag (src/omp/env.ts decides what the child may see).
				expect(units.get(name)).toContain(
					`\nExecStart=${process.execPath} --no-env-file ${join(REPO, "src", "main.ts")} ${command}\n`,
				);
			}
			expect(units.get("jabbu.service")?.split("\n")).toEqual(
				expect.arrayContaining(["KillMode=mixed", "TimeoutStopSec=90"]),
			);
			// r34 F1: gc must pull the backup into the same transaction (After= alone orders
			// nothing when no backup job is running), so it never prunes what was not just backed up.
			expect(units.get("jabbu-gc.service")).toContain("\nRequires=jabbu-backup.service\n");
			const path =
				units
					.get("jabbu.service")
					?.split("\n")
					.find((line) => line.startsWith("Environment=PATH="))
					?.slice("Environment=PATH=".length)
					.split(":") ?? [];
			expect(path[0]).toBe(dirname(process.execPath));
			expect(path).toContain(join(home, ".local", "bin"));
			expect(path).toContain(join(home, ".bun", "bin"));
			// The bun directory leads the list and is dropped from the fixed tail (a bun in /usr/local/bin is not listed twice).
			const tail = ["/usr/local/bin", "/usr/bin", "/bin"].filter((dir) => dir !== dirname(process.execPath));
			expect(path.slice(-tail.length)).toEqual(tail);
			expect(new Set(path).size).toBe(path.length);
			expect(run.out).not.toContain("Environment=JABBU_HOME=");
		});

		test("AC-1: [Service] keeps the daemon alive when one child is OOM-killed (OOMPolicy=continue)", async () => {
			const home = tempDir("jabbu-units-home-");
			const run = await render(["--dry-run"], home);
			expect(run.code).toBe(0);
			const service = serviceSection(sections(run.out).get("jabbu.service") ?? "");
			// Without it systemd's default OOMPolicy=stop stops every unit in the cgroup: the daemon and its other sessions die.
			expect(service).toContain("OOMPolicy=continue");
			// It is a [Service] directive: the same line under [Unit] or [Install] would do nothing.
			expect(sections(run.out).get("jabbu.service")?.split("\n")).toContain("OOMPolicy=continue");
			expect(service.split("\n")).toEqual(expect.arrayContaining(["KillMode=mixed", "LimitCORE=0"]));
		});

		test("[Service] does not restart a daemon whose start Discord refused for good (the daemon's exit status)", async () => {
			const home = tempDir("jabbu-units-home-");
			const run = await render(["--dry-run"], home);
			expect(run.code).toBe(0);
			const service = serviceSection(sections(run.out).get("jabbu.service") ?? "").split("\n");
			expect(service).toEqual(
				expect.arrayContaining(["Restart=on-failure", `RestartPreventExitStatus=${EXIT_START_REFUSED}`]),
			);
		});

		test("AC-4: JABBU_HOME adds one Environment=JABBU_HOME= line to every .service and none to timers", async () => {
			const home = tempDir("jabbu-units-home-");
			const jabbuHome = join(home, "bot-home");
			const run = await render(["--dry-run"], home, jabbuHome);
			expect(run.code).toBe(0);
			const units = sections(run.out);
			for (const name of UNITS) {
				const lines = units.get(name)?.split("\n") ?? [];
				const env = lines.filter((line) => line.startsWith("Environment=JABBU_HOME="));
				expect(env).toEqual(SERVICES.includes(name) ? [`Environment=JABBU_HOME=${jabbuHome}`] : []);
			}
		});
	});

	describe("jabbu-pocket units render --instance", () => {
		const INSTANCE_UNITS = [
			"jabbu-tteok-backup.service",
			"jabbu-tteok-backup.timer",
			"jabbu-tteok-gc.service",
			"jabbu-tteok-gc.timer",
			"jabbu-tteok.service",
		];

		test("renames every unit, drops the dashboard and keeps the instance's JABBU_HOME", async () => {
			const home = tempDir("jabbu-units-home-");
			const jabbuHome = join(home, "tteok-home");
			const run = await render(["--instance", "tteok", "--dry-run"], home, jabbuHome);
			expect(run.err).toBe("");
			expect(run.code).toBe(0);
			expect(run.out).toContain("# jabbu-tteok.service\n");
			expect(run.out).not.toContain("jabbu-dashboard");
			const units = sections(run.out);
			expect([...units.keys()].sort()).toEqual(INSTANCE_UNITS);
			for (const name of INSTANCE_UNITS.filter((unit) => unit.endsWith(".service"))) {
				expect(units.get(name)?.split("\n")).toContain(`Environment=JABBU_HOME=${jabbuHome}`);
			}
			expect(units.get("jabbu-tteok.service")).toContain("Description=jabbu-tteok (chat bot");
			expect(units.get("jabbu-tteok-gc.service")).toContain("\nAfter=jabbu-tteok-backup.service\n");
			expect(units.get("jabbu-tteok-gc.service")).toContain("\nRequires=jabbu-tteok-backup.service\n");
			expect(units.get("jabbu-tteok-backup.timer")).toContain("Description=jabbu-tteok daily backup timer");
		});

		test("AC-1: --instance demo keeps OOMPolicy=continue inside the renamed unit's [Service]", async () => {
			const home = tempDir("jabbu-units-home-");
			const run = await render(["--instance", "demo", "--dry-run"], home, join(home, "demo-home"));
			expect(run.err).toBe("");
			expect(run.code).toBe(0);
			// The instance rewrite touches Description= and After=/Requires= only: the policy must survive it.
			const service = serviceSection(sections(run.out).get("jabbu-demo.service") ?? "");
			expect(service).toContain("OOMPolicy=continue");
			expect(service.split("\n")).toEqual(expect.arrayContaining(["KillMode=mixed", "LimitCORE=0"]));
		});

		test("without --instance the rendered units are the unchanged ones", async () => {
			const home = tempDir("jabbu-units-home-");
			const plain = await render(["--dry-run"], home, join(home, "h"));
			expect([...sections(plain.out).keys()].sort()).toEqual(UNITS);
			expect(plain.out).not.toContain("jabbu-tteok");
		});

		test("rejects a missing JABBU_HOME and a bad name with exit 2", async () => {
			const home = tempDir("jabbu-units-home-");
			expect((await render(["--instance", "tteok", "--dry-run"], home)).code).toBe(2);
			for (const bad of ["Tteok", "1a", "a_b", "a".repeat(25), "", "backup", "gc", "dashboard"]) {
				const run = await render(["--instance", bad, "--dry-run"], home, join(home, "h"));
				expect(run.code).toBe(2);
				expect(run.out).toBe("");
			}
			// An empty JABBU_HOME is unset (config.ts): the default install's units, and no second install.
			const empty = await render(["--dry-run"], home, "");
			expect(empty.err).toBe("");
			expect(empty.code).toBe(0);
			expect([...sections(empty.out).keys()].sort()).toEqual(UNITS);
			expect(empty.out).not.toContain("Environment=JABBU_HOME");
			const emptyInstance = await render(["--instance", "tteok", "--dry-run"], home, "");
			expect(emptyInstance.code).toBe(2);
			expect(emptyInstance.err).toContain("--instance needs JABBU_HOME");
		});

		test("an instance named like another install's backup/gc/dashboard unit is refused by name", async () => {
			const home = tempDir("jabbu-units-home-");
			for (const bad of ["a-backup", "a-gc", "a-dashboard"]) {
				const run = await render(["--instance", bad, "--dry-run"], home, join(home, "h"));
				expect(run.code).toBe(2);
				expect(run.out).toBe("");
				expect(run.err).toContain(`ends in -${bad.split("-")[1]}`);
			}
		});

		test("--out writes the instance files", async () => {
			const home = tempDir("jabbu-units-home-");
			const out = join(tempDir("jabbu-units-out-"), "user");
			const run = await render(["--instance", "tteok", "--out", out], home, join(home, "h"));
			expect(run.code).toBe(0);
			expect(readdirSync(out).sort()).toEqual(INSTANCE_UNITS);
			expect(run.out).toContain("enable --now jabbu-tteok-backup.timer jabbu-tteok-gc.timer");
		});
	});

	describe("jabbu-pocket units render --out", () => {
		test("AC-5: writes all units, a second run with the same content exits 0", async () => {
			const home = tempDir("jabbu-units-home-");
			const out = join(tempDir("jabbu-units-out-"), "user");
			const first = await render(["--out", out], home);
			expect(first.err).toBe("");
			expect(first.code).toBe(0);
			expect(readdirSync(out).sort()).toEqual(UNITS);
			const dry = sections((await render(["--dry-run"], home)).out);
			for (const name of UNITS) expect(readFileSync(join(out, name), "utf8")).toBe(dry.get(name) ?? "");
			expect(first.out).toContain("systemctl --user daemon-reload");

			const again = await render(["--out", out], home);
			expect(again.code).toBe(0);
		});

		test("AC-5: a different existing unit is not overwritten, nothing else is written, exit 2 names it", async () => {
			const home = tempDir("jabbu-units-home-");
			const out = tempDir("jabbu-units-out-");
			expect((await render(["--out", out], home)).code).toBe(0);
			const mine = "[Service]\nExecStart=/opt/my/bun /opt/my/jabbu/src/main.ts daemon\n";
			writeFileSync(join(out, "jabbu.service"), mine);
			rmSync(join(out, "jabbu-gc.timer"));

			const run = await render(["--out", out], home);
			expect(run.code).toBe(2);
			expect(run.err).toContain(join(out, "jabbu.service"));
			expect(readFileSync(join(out, "jabbu.service"), "utf8")).toBe(mine);
			expect(existsSync(join(out, "jabbu-gc.timer"))).toBe(false);
		});

		test("--out '' is a usage error and writes nothing into the current directory", async () => {
			const home = tempDir("jabbu-units-home-");
			const cwd = tempDir("jabbu-units-cwd-");
			const run = Bun.spawnSync([process.execPath, MAIN, "units", "render", "--out", ""], {
				env: { HOME: home, PATH: "/usr/bin:/bin" },
				cwd,
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(run.exitCode).toBe(2);
			expect(run.stderr.toString()).toContain("--out is empty");
			expect(readdirSync(cwd)).toEqual([]);
		});

		test("an --out that is a file, or a unit path that is a directory, is a usage error naming it", async () => {
			const home = tempDir("jabbu-units-home-");
			const file = join(tempDir("jabbu-units-out-"), "plain-file");
			writeFileSync(file, "x");
			for (const out of [file, join(file, "user")]) {
				const run = await render(["--out", out], home);
				expect(run.code).toBe(2);
				expect(run.err).toContain(`--out ${out}`);
				expect(run.err).not.toContain("Error:");
			}
			const out = tempDir("jabbu-units-out-");
			mkdirSync(join(out, "jabbu.service"));
			const run = await render(["--out", out], home);
			expect(run.code).toBe(2);
			expect(run.err).toContain(`${join(out, "jabbu.service")} is not a file`);
			expect(readdirSync(out)).toEqual(["jabbu.service"]);
		});
	});

	describe("jabbu-pocket units render JABBU_HOME quoting", () => {
		test("a home with a space, quote, backslash or % is one quoted Environment= assignment", async () => {
			const home = tempDir("jabbu-units-home-");
			const jabbuHome = join(home, 'sp dir "q" \\b 100%');
			const run = await render(["--dry-run"], home, jabbuHome);
			expect(run.code).toBe(0);
			const line = sections(run.out)
				.get("jabbu.service")
				?.split("\n")
				.find((l) => l.startsWith("Environment="));
			expect(line).toBe(`Environment="JABBU_HOME=${home}/sp dir \\"q\\" \\\\b 100%%"`);
		});

		test("a home with a newline is refused", async () => {
			const home = tempDir("jabbu-units-home-");
			const run = await render(["--dry-run"], home, join(home, "a\n[Service]\nExecStartPre=/bin/false"));
			expect(run.code).toBe(2);
			expect(run.out).toBe("");
			expect(run.err).toContain("JABBU_HOME");
		});
	});

	describe("qa-l low units (#7 #8 #9)", () => {
		test("--no-env-file survives the ExecStart rewrite and is on all four services", () => {
			// The flag sits between @BUN@ and @REPO_DIR@, the one place the rewrite walks through: a regex that only knows
			// `@BUN@ @REPO_DIR@` would drop it, and the field list below names every service template on disk.
			for (const name of SERVICES) {
				const template = readFileSync(join(REPO, "packaging", name), "utf8");
				expect(template).toMatch(/^ExecStart=@BUN@ --no-env-file @REPO_DIR@\/src\/main\.ts \S+$/m);
				const text = renderUnit(name, template, { bun: "/opt/bun", repoDir: "/srv/repo", home: "/home/a" });
				expect(text).toContain("\nExecStart=/opt/bun --no-env-file /srv/repo/src/main.ts ");
				expect(text).not.toContain("--no-env-file --no-env-file");
			}
		});

		test("#7: a placeholder-looking path value is not substituted a second time", () => {
			const template =
				"[Service]\nEnvironment=PATH=@PATH@\nExecStart=@BUN@ @REPO_DIR@/src/main.ts daemon\nWorkingDirectory=@HOME@\n";
			const text = renderUnit("jabbu.service", template, {
				bun: "/opt/@REPO_DIR@/bun",
				repoDir: "/srv/@BUN@/repo",
				home: "/home/@PATH@",
			});
			expect(text).toContain("ExecStart=/opt/@REPO_DIR@/bun /srv/@BUN@/repo/src/main.ts daemon");
			expect(text).toContain("WorkingDirectory=/home/@PATH@");
			expect(text).toContain("Environment=PATH=/opt/@REPO_DIR@:/home/@PATH@/.local/bin:");
		});

		test("r44 F2: a `$` in the bun/checkout path is doubled in ExecStart, literal in Environment=", () => {
			const template =
				"[Service]\nEnvironment=PATH=@PATH@\nExecStart=@BUN@ --no-env-file @REPO_DIR@/src/main.ts daemon\n";
			const text = renderUnit("jabbu.service", template, {
				bun: "/opt/$bin/bun",
				repoDir: "/srv/$work/repo",
				home: "/home/$user",
				jabbuHome: "/home/$user/.jabbu",
			});
			// Command lines expand `$VAR` (systemd.service(5)): a literal dollar goes out doubled.
			expect(text).toContain('ExecStart="/opt/$$bin/bun" --no-env-file "/srv/$$work/repo/src/main.ts" daemon');
			// Environment= performs no variable expansion (systemd.exec(5)): the dollar stays single.
			expect(text).toContain(
				'Environment="PATH=/opt/$bin:/home/$user/.local/bin:/home/$user/.bun/bin:/usr/local/bin:/usr/bin:/bin"',
			);
			expect(text).toContain('Environment="JABBU_HOME=/home/$user/.jabbu"');
		});

		test("#8: a checkout path with a newline is refused like a HOME with one", async () => {
			const root = tempDir("jabbu-units-nl-");
			const dir = join(root, "a\nExecStartPre=/bin/false", "src", "cli");
			mkdirSync(dir, { recursive: true });
			const copy = join(dir, "units.ts");
			writeFileSync(copy, readFileSync(join(REPO, "src", "cli", "units.ts"), "utf8"));
			// The module names its usage line from the leaf `usage.ts` beside it and renders through `ops/units-render.ts`:
			// the copy needs both.
			writeFileSync(join(dir, "usage.ts"), readFileSync(join(REPO, "src", "cli", "usage.ts"), "utf8"));
			mkdirSync(join(dir, "..", "ops"));
			writeFileSync(
				join(dir, "..", "ops", "units-render.ts"),
				readFileSync(join(REPO, "src", "ops", "units-render.ts"), "utf8"),
			);
			const mod = (await import(copy)) as typeof import("../src/cli/units");
			let err = "";
			const write = process.stderr.write.bind(process.stderr);
			process.stderr.write = ((chunk: string) => {
				err += chunk;
				return true;
			}) as typeof process.stderr.write;
			let code: number;
			try {
				code = mod.unitsCommand(["render", "--dry-run"], { HOME: root });
			} finally {
				process.stderr.write = write;
			}
			expect(code).toBe(2);
			expect(err).toContain("checkout path");
		});

		test.skipIf(isRoot)("#9: an --out that cannot be written is a usage error naming the errno", async () => {
			// root writes into a 0o500 dir, so EACCES cannot be provoked
			const home = tempDir("jabbu-units-home-");
			const out = join(home, "ro");
			mkdirSync(out);
			chmodSync(out, 0o500);
			const run = await render(["--out", join(out, "sub")], home);
			chmodSync(out, 0o700);
			expect(run.code).toBe(2);
			expect(run.err).toContain("--out");
			expect(run.err).toContain("EACCES");
		});
	});
});

describe("units-init-qa-i-low", () => {
	const MAIN = join(import.meta.dir, "..", "src", "main.ts");

	const dirs: string[] = [];
	const tempDir = (prefix: string): string => trackedTempDir(dirs, prefix);
	afterAll(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	async function render(args: string[], env: Record<string, string>, jabbuHome?: string) {
		return runCliCapture(jabbuHome, ["units", "render", ...args], env);
	}

	describe("units render: HOME and JABBU_HOME values", () => {
		test("HOME with a newline or other control character is refused (exit 2, nothing printed)", async () => {
			for (const home of ["/tmp/a\nExecStartPre=/bin/id", "/tmp/a\tb"]) {
				const run = await render(["--dry-run"], { HOME: home });
				expect(run.code).toBe(2);
				expect(run.stdout).toBe("");
			}
		});

		test("JABBU_HOME with a tab is refused", async () => {
			const run = await render(["--dry-run"], { HOME: "/tmp/h" }, "/tmp/a\tb");
			expect(run.code).toBe(2);
			expect(run.stdout).toBe("");
		});

		test("an empty HOME is unset: the default out dir is not relative to the cwd", async () => {
			const cwd = tempDir("jabbu-units-cwd-");
			const before = process.cwd();
			process.chdir(cwd);
			try {
				const run = await render(["--dry-run"], { HOME: "" });
				expect(run.code).toBe(0);
				expect(run.stdout).not.toMatch(/Environment=PATH=[^/\n]*(^|:)\.local/m);
				expect(run.stdout).toMatch(/Environment=PATH=.*:\/(?:[^:\n]+\/)*\.local\/bin:/);
			} finally {
				process.chdir(before);
			}
		});

		test("HOME holding $& or $' is substituted literally", async () => {
			const run = await render(["--dry-run"], { HOME: "/tmp/a$&b$'c" });
			expect(run.code).toBe(0);
			expect(run.stdout).not.toMatch(/@[A-Z_]+@/);
			expect(run.stdout).toContain("/tmp/a$&b$'c/.local/bin");
		});

		test("a % in the checkout-derived paths is escaped for systemd specifiers", async () => {
			const run = await render(["--dry-run"], { HOME: "/tmp/h%x" });
			expect(run.code).toBe(0);
			expect(run.stdout).toContain("/tmp/h%%x/.local/bin");
			expect(run.stdout).not.toMatch(/h%x/);
		});
	});

	describe("units render: dangling symlinks", () => {
		test("a dangling unit file link is refused and its target is not created", async () => {
			const out = tempDir("jabbu-units-out-");
			const outside = join(tempDir("jabbu-units-outside-"), "evil.txt");
			symlinkSync(outside, join(out, "jabbu.service"));
			const run = await render(["--out", out], { HOME: "/tmp/h" });
			expect(run.code).toBe(2);
			expect(existsSync(outside)).toBe(false);
		});

		test("a dangling --out link is refused with a usage line, not a raw mkdir error", async () => {
			const base = tempDir("jabbu-units-dl-");
			symlinkSync(join(base, "missing"), join(base, "dl"));
			const run = await render(["--out", join(base, "dl")], { HOME: "/tmp/h" });
			expect(run.code).toBe(2);
			expect(run.stderr.startsWith("units: ")).toBe(true);
			expect(existsSync(join(base, "missing"))).toBe(false);
		});
	});

	describe("init --workspace overlapping the home", () => {
		function init(workspace: (home: string) => string) {
			const root = tempDir("jabbu-init-ws-");
			const home = join(root, ".jabbu");
			const omp = join(root, "omp");
			writeFileSync(omp, "#!/bin/sh\n", { mode: 0o755 });
			const run = Bun.spawnSync(
				[
					process.execPath,
					MAIN,
					"init",
					"--owner",
					"100000000000000001",
					"--app-id",
					"600000000000000000",
					"--omp",
					omp,
					"--workspace",
					workspace(home),
				],
				{ env: { HOME: root, JABBU_HOME: home, PATH: "" }, stdout: "pipe", stderr: "pipe" },
			);
			return { code: run.exitCode, err: run.stderr.toString(), home, root };
		}

		test.each([
			["config.json", (home: string) => join(home, "config.json")],
			["secrets", (home: string) => join(home, "secrets")],
			["a dir under secrets", (home: string) => join(home, "secrets", "w")],
			["the home itself", (home: string) => home],
		])("%s is refused with exit 2 and leaves nothing behind", (_label, workspace) => {
			const run = init(workspace);
			expect(run.code).toBe(2);
			expect(run.err).toContain("init: --workspace");
			expect(existsSync(run.home)).toBe(false);
		});

		test("a sibling directory under the home still works", () => {
			const run = init((home) => join(home, "work"));
			expect(run.code, run.err).toBe(0);
		});
	});
});
