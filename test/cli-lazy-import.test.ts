import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openStore } from "../src/store/db";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const repo = join(import.meta.dir, "..");
const tempDir = useTempDirs();
const version = (JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { version: string }).version;

interface Ran {
	code: number;
	stdout: string;
	stderr: string;
}

async function run(cmd: string[], env: Record<string, string>): Promise<Ran> {
	const proc = Bun.spawn(cmd, {
		cwd: repo,
		env: { ...process.env, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	return { code: await proc.exited, stdout, stderr };
}

const cli = (args: string[], home: string): Promise<Ran> => run(["bun", "src/main.ts", ...args], { JABBU_HOME: home });

describe("cli fast paths", () => {
	const home = "relative-home";
	const absoluteHome = tempDir("jabbu-lazy-home-");

	test.each([["--version"], ["version"]])("%s prints the package version", async (arg) => {
		expect(await cli([arg], home)).toEqual({ code: 0, stdout: `jabbu-pocket ${version}\n`, stderr: "" });
	});

	test("--help, help and no argument print the same usage on stderr", async () => {
		const ran = await Promise.all([cli(["--help"], home), cli(["help"], home), cli([], home)]);
		for (const r of ran) {
			expect(r.code).toBe(0);
			expect(r.stdout).toBe("");
			expect(r.stderr.startsWith("usage: jabbu-pocket")).toBe(true);
		}
		expect(ran[1]?.stderr).toBe(ran[0]?.stderr);
		expect(ran[2]?.stderr).toBe(ran[0]?.stderr);
	});

	test.each([["status"], ["daemon"], ["doctor"], ["tasks"], ["dashboard"]])(
		"%s --help prints its own usage",
		async (name) => {
			const r = await cli([name, "--help"], home);
			expect(r.code).toBe(0);
			expect(r.stdout.startsWith("usage:")).toBe(true);
			expect(r.stderr).toBe("");
		},
	);

	test.each([
		["--version", "extra"],
		["--help", "extra"],
		["help", "extra"],
		["no-such", "--help"],
	])("stray argument %s %s is a usage error", async (first: string, second: string) => {
		const r = await cli([first, second], absoluteHome);
		expect(r.code).toBe(2);
		expect(r.stdout).toBe("");
		expect(r.stderr.startsWith("usage: jabbu-pocket")).toBe(true);
	});

	test("daemon --help with another argument stays a parseArgs error", async () => {
		const r = await cli(["daemon", "--help", "x"], absoluteHome);
		expect(r.code).toBe(2);
		expect(r.stderr).toBe("daemon: Unknown option '--help' (jabbu-pocket --help)\n");
	});

	test("a relative JABBU_HOME only fails the commands that need the home", async () => {
		for (const args of [["--version"], ["--help"], ["status", "--help"]]) expect((await cli(args, home)).code).toBe(0);
		const r = await cli(["doctor"], home);
		expect(r.code).toBe(2);
		expect(r.stderr).toBe("doctor: home_relative: JABBU_HOME (JABBU_HOME must be absolute)\n");
	});
});

describe("cli ConfigError branches", () => {
	test("a home without config.json or a missing home points at init", async () => {
		const bare = tempDir("jabbu-lazy-home-");
		chmodSync(bare, 0o700);
		const noConfig = await cli(["daemon"], bare);
		expect(noConfig.code).toBe(1);
		expect(noConfig.stderr).toContain("config_missing");
		expect(noConfig.stderr.endsWith("(no home yet: run the `init` command first)\n")).toBe(true);

		const noHome = await cli(["daemon"], join(bare, "absent"));
		expect(noHome.code).toBe(1);
		expect(noHome.stderr).toContain("home_missing");
		expect(noHome.stderr.endsWith("(no home yet: run the `init` command first)\n")).toBe(true);
	});

	test("any other ConfigError prints its message with exit 1", async () => {
		const bad = tempDir("jabbu-lazy-home-");
		chmodSync(bad, 0o700);
		writeFileSync(join(bad, "config.json"), "{}", { mode: 0o600 });
		const r = await cli(["daemon"], bad);
		expect(r.code).toBe(1);
		expect(r.stderr).toBe(`daemon: config_invalid: ${join(bad, "config.json")} (field=schemaVersion)\n`);
	});
});

describe("Store modules register the ledgers themselves", () => {
	function backupCopy(): string {
		const dir = tempDir("jabbu-lazy-store-");
		const source = join(dir, "source.db");
		openStore({ path: source, clock: { now: () => 1_000 }, timezone: "Asia/Seoul", redact: (text) => text }).close();
		const backup = join(dir, "backup.db");
		copyFileSync(source, backup);
		return backup;
	}

	// No `--preload`: the bunfig test preload (which imports store-ledgers) applies to `bun test` only.
	async function runScript(script: string): Promise<void> {
		const r = await run(["bun", "-e", `${script}\nconsole.log("ok");`], {});
		expect(r.stderr).not.toContain("store ledgers not registered");
		expect(r.stdout.trim()).toBe("ok");
		expect(r.code).toBe(0);
	}

	test("DaemonStore opens", async () => {
		const dir = tempDir("jabbu-lazy-store-");
		const url = pathToFileURL(join(repo, "src/daemon/daemon-store.ts")).href;
		await runScript(
			`const { DaemonStore } = await import(${JSON.stringify(url)});
new DaemonStore(${JSON.stringify(join(dir, "daemon.db"))}, { now: () => 1_000 }, () => {}, () => {}, { debug() {}, info() {}, warn() {}, error() {} }, {}, "Asia/Seoul").close();`,
		);
	});

	test("checkBackupMigrates opens a snapshot", async () => {
		const url = pathToFileURL(join(repo, "src/cli/check-backup-migrates.ts")).href;
		await runScript(
			`const { checkBackupMigrates } = await import(${JSON.stringify(url)});
checkBackupMigrates(${JSON.stringify(backupCopy())}, "Asia/Seoul");`,
		);
	});

	test("verifyRestoreCopy opens a copy", async () => {
		const url = pathToFileURL(join(repo, "src/ops/restore-verify.ts")).href;
		await runScript(
			`const { verifyRestoreCopy } = await import(${JSON.stringify(url)});
verifyRestoreCopy(${JSON.stringify(backupCopy())}, "Asia/Seoul");`,
		);
	});
});

describe("fast paths do not load config or store-ledgers", () => {
	// A preload that records which of the two modules the process loaded, read from Bun's require cache on exit.
	const recorderSource = `import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
process.on("exit", () => {
	const loaded = Object.keys(createRequire(import.meta.url).cache).filter((key) =>
		/\\/src\\/config\\.ts$|\\/src\\/monitors\\/store-ledgers\\.ts$/.test(key),
	);
	writeFileSync(process.env.LOADED_JSON ?? "", JSON.stringify(loaded));
});
`;

	async function recorded(
		spawnArgs: (recorder: string) => string[],
		env: Record<string, string> = {},
	): Promise<{ ran: Ran; loaded: string[] }> {
		const dir = tempDir("jabbu-lazy-load-");
		const recorder = join(dir, "recorder.ts");
		const loadedJson = join(dir, "loaded.json");
		writeFileSync(recorder, recorderSource);
		const ran = await run(spawnArgs(recorder), { ...env, LOADED_JSON: loadedJson });
		return { ran, loaded: existsSync(loadedJson) ? (JSON.parse(readFileSync(loadedJson, "utf8")) as string[]) : [] };
	}

	test("fast paths load neither config nor store-ledgers", async () => {
		for (const args of [["--version"], ["--help"], ["status", "--help"]]) {
			const { ran, loaded } = await recorded((recorder) => ["bun", "--preload", recorder, "src/main.ts", ...args], {
				JABBU_HOME: "relative-home",
			});
			expect(ran.code).toBe(0);
			expect(loaded).toEqual([]);
		}
	});

	test("the recorder sees config on a command that needs the home", async () => {
		const home = tempDir("jabbu-lazy-home-");
		const { loaded } = await recorded((recorder) => ["bun", "--preload", recorder, "src/main.ts", "doctor"], {
			JABBU_HOME: home,
		});
		expect(loaded.some((key) => key.endsWith("/src/config.ts"))).toBe(true);
	});

	test("the recorder sees store-ledgers when a module that registers it is imported", async () => {
		const url = pathToFileURL(join(repo, "src/daemon/daemon-store.ts")).href;
		const { ran, loaded } = await recorded((recorder) => [
			"bun",
			"--preload",
			recorder,
			"-e",
			`await import(${JSON.stringify(url)});`,
		]);
		expect(ran.code).toBe(0);
		expect(loaded.some((key) => key.endsWith("/src/monitors/store-ledgers.ts"))).toBe(true);
	});
});
