import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";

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
		const commands = ["skills", "omp", "restore", "trace-inputs", "unfreeze", "units"];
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
