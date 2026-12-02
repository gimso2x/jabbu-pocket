import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";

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
	"trace-inputs",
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
});
