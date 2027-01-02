import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRemoteStart } from "../src/dispatch/remote-preflight";
import { runSimpleWithOffload } from "../src/dispatch/simple-remote";
import { buildDispatchTool } from "../src/dispatch/tool";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { createHostHealthCache } from "../src/ops/host-health";
import { createRemoteProbeCache } from "../src/ops/remote-capacity";

const silent = { info() {}, warn() {} };
const signal = new AbortController().signal;
let home: string;

beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-safety-dispatch-remote-")));
	mkdirSync(join(home, "work"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Plays the host: the script an ssh argv carries, run by a local bash whose home is `home`. */
function onHost(argv: readonly string[], stdin?: string): RunProcessResult {
	const word = argv.at(-1) ?? "";
	const script = word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word;
	const done = Bun.spawnSync(["bash", "-c", script], {
		cwd: tmpdir(),
		env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: tmpdir() },
		stdin: Buffer.from(stdin ?? ""),
	});
	return { code: done.exitCode, stdout: done.stdout.toString(), stderr: done.stderr.toString(), timedOut: false };
}

describe("a remote directory under ~/", () => {
	test("the simple offload's print runs in the host's home, and an absolute path runs there", async () => {
		const ompBin = join(home, "omp");
		writeFileSync(ompBin, "#!/bin/bash\npwd -P\n", { mode: 0o755 });
		const run: ProcessRunner = async (cmd, options) => {
			const script = cmd.at(-1) ?? "";
			if (script.includes("/proc/meminfo"))
				return {
					code: 0,
					stdout: `MEM MemTotal: ${24 << 20}\nMEM MemAvailable: ${20 << 20}\nLOAD 0.2\nCPUS 4\nDISK ${80 * 1024 ** 3} ${100 * 1024 ** 3}\nWORKERS 0`,
					timedOut: false,
				};
			if (script.includes("PROFILE") && script.includes("--version"))
				return {
					code: 0,
					stdout: `OMP ${ompBin}\nVER v\nSDRUN ok\nCWD ${home}/work\nPROFILE skip\n`,
					timedOut: false,
				};
			return onHost(cmd, options.stdin);
		};
		for (const workDir of ["~/work", join(home, "work")]) {
			const result = await runSimpleWithOffload(
				{ task: "t", cwd: home, systemPromptAppendix: "F", ompBin: "/bin/omp-local", run },
				{
					originKey: "discord/ch/100",
					homeDir: "/h/.jabbu",
					workspaceDir: "/h/workspace",
					pinnedLocal: false,
					dispatchPool: { simpleOffload: true },
					dispatchHosts: {
						box: {
							ssh: "box",
							runtime: "ssh-omp",
							ompBin,
							workDir,
							pool: { enabled: true, weight: 25, maxWorkers: 4, minFreeMemGiB: 4, minFreeDiskGiB: 10 },
						},
					},
					probeCache: createRemoteProbeCache(),
					healthCache: createHostHealthCache(),
					log: silent,
				},
			);
			expect({ workDir, output: result.output }).toEqual({ workDir, output: join(home, "work") });
		}
	});

	/** The start check with a garbled health answer, which leaves the directory to the direct `realpath`. */
	const check = (cwd: string) =>
		checkRemoteStart({
			host: "box",
			entry: { ssh: "box", runtime: "ssh-omp" },
			cwd,
			workspaceDir: "/h/workspace",
			cache: createHostHealthCache(),
			run: async (cmd) =>
				(cmd.at(-1) ?? "").includes("--version") ? { code: 0, stdout: "???\n", timedOut: false } : onHost(cmd),
		});

	test("the worker start's direct resolution opens ~ and ~/ too", async () => {
		expect(await check("~/work")).toEqual({ ok: true, cwd: join(home, "work") });
		expect(await check("~")).toEqual({ ok: true, cwd: home });
		expect(await check(join(home, "work"))).toEqual({ ok: true, cwd: join(home, "work") });
	});

	test("~user and $HOME are not opened, and a secrets directory reached through ~/ is refused", async () => {
		expect((await check("~nobody/work")).ok).toBe(false);
		expect((await check("$HOME/work")).ok).toBe(false);
		mkdirSync(join(home, ".jabbu", "secrets"), { recursive: true });
		expect((await check("~/.jabbu/secrets")).ok).toBe(false);
	});
});

test('host: "auto" is an unknown host like any other name', async () => {
	const tool = buildDispatchTool({
		originKey: "discord/dm/200000000000000001",
		ompExecutable: "omp",
		homeDir: home,
		workspaceDir: join(home, "work"),
		dispatchHosts: () => ({ box: { ssh: "box" } }),
		log: silent,
	});
	await expect(tool.execute({ host: "auto", name: "w", task: "t" }, { signal })).rejects.toThrow(
		"알 수 없는 호스트: auto (등록된 호스트: box)",
	);
});
