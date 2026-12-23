import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DispatchHostConfig, DispatchPoolConfig } from "../src/config-dispatch-hosts";
import { realProcessRunner } from "../src/dispatch/omp";
import { referencesLocalWorkspace, runSimpleWithOffload } from "../src/dispatch/simple-remote";
import { buildDispatchTool } from "../src/dispatch/tool";
import { hostedOmpOverlayPath } from "../src/omp/hosted-overlay";
import type { ProcessRunner, RunProcessOptions, RunProcessResult } from "../src/omp/process-runner-types";
import { createHostHealthCache } from "../src/ops/host-health";
import { createRemoteProbeCache } from "../src/ops/remote-capacity";

interface OmpRun {
	tag: string;
	task: string;
	args: string[];
	configs: { path: string; text: string }[];
}

const GIB = 1024 ** 3;
const PROBE = [
	"MEM MemTotal: 25165824",
	"MEM MemAvailable: 20971520",
	"LOAD 0.25",
	"CPUS 4",
	`DISK ${80 * GIB} ${100 * GIB}`,
	"WORKERS 0",
].join("\n");
const DROP = "client_loop: send disconnect: Broken pipe";
const REFUSED = "ssh: connect to host node3 port 22: Connection refused\r\n";
const UNCERTAIN = "결과가 불확실합니다";

const unquote = (word: string): string => (word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word);
const answer = (code: number | null, stderr = "", stdout = ""): RunProcessResult => ({
	code,
	stdout,
	stderr,
	timedOut: false,
});

let dir = "";
let workDir = "";
let ompBin = "";
let logFile = "";
let overlay = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-simple-remote-"));
	workDir = join(dir, "work");
	for (const sub of ["work", "home", "tmp"]) mkdirSync(join(dir, sub));
	logFile = join(dir, "omp-runs.jsonl");
	overlay = join(dir, "owner.yml");
	writeFileSync(overlay, "retry:\n  maxRetries: 1\n");
	ompBin = join(dir, "omp");
	writeFileSync(
		ompBin,
		[
			`#!${process.execPath}`,
			'const fs = require("node:fs");',
			"const args = process.argv.slice(2);",
			"const configs = args.flatMap((a, i) =>",
			'	a === "--config" ? [{ path: args[i + 1], text: fs.readFileSync(args[i + 1], "utf8") }] : [],',
			");",
			"const run = { tag: process.env.TAG, task: args.at(-1), args, configs };",
			`fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(run) + "\\n");`,
			'console.log("FAKE_OUT");',
			"process.exit(Number(process.env.FAKE_EXIT ?? 0));",
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** Every time the fake omp ran, on either side. */
const ompRuns = (): OmpRun[] =>
	existsSync(logFile)
		? readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as OmpRun)
		: [];

/** The "remote host": really runs the script the ssh argv carries, with its own HOME and TMPDIR. */
const onHost = (script: string, stdin: string | undefined, env: Record<string, string> = {}) =>
	realProcessRunner(["bash", "-c", script], {
		timeoutMs: 20_000,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: join(dir, "home"),
			TMPDIR: join(dir, "tmp"),
			TAG: "remote",
			...env,
		},
		...(stdin === undefined ? {} : { stdin }),
	});

/** Runs only the script's first line (the shell was entered), then the connection is gone. */
const dropAfterShell =
	(stderr: string): Print =>
	async (script, stdin) => ({ ...(await onHost(script.split("\n")[0] as string, stdin)), code: 255, stderr });

type Print = (script: string, stdin: string | undefined, opts: RunProcessOptions) => Promise<RunProcessResult>;

function fakeRunner(print: Print, localRuns: RunProcessOptions[] = []): ProcessRunner {
	return async (cmd, opts) => {
		if (cmd[0] !== "ssh") {
			localRuns.push(opts);
			return realProcessRunner(cmd, { ...opts, env: { ...opts.env, TAG: "local" } });
		}
		const script = unquote(cmd.at(-1) ?? "");
		if (script.includes("/proc/meminfo")) return answer(0, "", PROBE);
		if (script.includes("PROFILE") && script.includes("--version"))
			return answer(0, "", `OMP /bin/omp\nVER v\nSDRUN ok\nCWD ${workDir}\nPROFILE skip\n`);
		return print(script, opts.stdin, opts);
	};
}

const host = (): DispatchHostConfig => ({
	ssh: "node3",
	runtime: "ssh-omp",
	ompBin,
	workDir,
	memoryHigh: "6G",
	memoryMax: "8G",
	pool: { enabled: true, weight: 25, maxWorkers: 4, minFreeMemGiB: 4, minFreeDiskGiB: 10 },
	repos: {},
});

// The penalty keeps the pick on the remote host whatever the test machine's load is.
const POOL: DispatchPoolConfig = { simpleOffload: true, localPenalty: 1_000 };

type Ctx = Parameters<typeof runSimpleWithOffload>[1];

async function simple(print: Print, over: { task?: string; timeoutMs?: number; ctx?: Partial<Ctx> } = {}) {
	const localRuns: RunProcessOptions[] = [];
	const events: string[] = [];
	const result = await runSimpleWithOffload(
		{
			task: over.task ?? "설명해줘",
			cwd: dir,
			systemPromptAppendix: "FLOORS",
			ompBin,
			overlayConfig: overlay,
			run: fakeRunner(print, localRuns),
			...(over.timeoutMs === undefined ? {} : { timeoutMs: over.timeoutMs }),
		},
		{
			originKey: "discord/ch/100",
			homeDir: "/home/u/.jabbu",
			workspaceDir: dir,
			pinnedLocal: false,
			dispatchPool: POOL,
			dispatchHosts: { node3: host() },
			probeCache: createRemoteProbeCache(),
			healthCache: createHostHealthCache(),
			log: { info: (event) => events.push(event), warn: (event) => events.push(event) },
			...over.ctx,
		},
	);
	return { result, localRuns, events };
}

const tags = (): string[] => ompRuns().map((run) => run.tag);

describe("simple offload: a lost connection", () => {
	test.each([
		["connection refused", REFUSED],
		["name resolution", "ssh: Could not resolve hostname node3: Name or service not known"],
		["auth", "u@node3: Permission denied (publickey,password)."],
		["host key", "Host key verification failed."],
		[
			"key exchange, then the close",
			"kex_exchange_identification: read: Connection reset by peer\r\nConnection reset by 10.0.0.1 port 22",
		],
		[
			"too many auth failures",
			"Received disconnect from 10.0.0.1 port 22:2: Too many authentication failures\nDisconnected from 10.0.0.1 port 22",
		],
	])("%s before the shell runs the task locally, once", async (_name, stderr) => {
		const { result, events } = await simple(async () => answer(255, stderr));
		expect(tags()).toEqual(["local"]);
		expect(result).toMatchObject({ ok: true, output: "FAKE_OUT" });
		expect(events).toContain("dispatch_simple_remote_fallback");
	});

	test("a drop right after entering the shell is uncertain and nothing runs", async () => {
		const { result, localRuns, events } = await simple(dropAfterShell(DROP));
		expect(ompRuns()).toHaveLength(0);
		expect(localRuns).toHaveLength(0);
		expect(result).toMatchObject({ ok: false, code: 255 });
		expect(result.failure).toStartWith("종료 코드 255: node3");
		expect(result.failure).toContain(UNCERTAIN);
		expect(result.failure).toContain(DROP);
		expect(result.output).toBe("(빈 출력)");
		expect(events).toContain("dispatch_simple_remote_uncertain");
	});

	test("a drop while omp ran does not run it again and keeps the partial output without the marker", async () => {
		const { result, localRuns } = await simple(async (script, stdin) => ({
			...(await onHost(script, stdin)),
			code: 255,
			stderr: DROP,
		}));
		expect(tags()).toEqual(["remote"]);
		expect(localRuns).toHaveLength(0);
		expect(result.output).toBe("FAKE_OUT");
		expect(result.failure).toContain("node3");
		expect(result.failure).toContain(UNCERTAIN);
	});

	test.each([
		["a bare close", "Connection closed by 10.0.0.1 port 22"],
		["empty stderr", ""],
		["server not responding", "Timeout, server node3 not responding."],
		["closed by remote host", "Connection to node3 closed by remote host."],
		["a refusal that is not the last word", `${REFUSED}${DROP}`],
	])("no marker and no confirmation (%s) never runs locally", async (_name, stderr) => {
		const { result, localRuns } = await simple(async () => answer(255, stderr));
		expect(ompRuns()).toHaveLength(0);
		expect(localRuns).toHaveLength(0);
		expect(result.ok).toBe(false);
		expect(result.failure).toContain(UNCERTAIN);
	});

	test("with the marker seen, an auth-looking last line is the task's own and nothing runs locally", async () => {
		const { result, localRuns } = await simple(dropAfterShell("git@example.com: Permission denied (publickey)."));
		expect(ompRuns()).toHaveLength(0);
		expect(localRuns).toHaveLength(0);
		expect(result.failure).toContain(UNCERTAIN);
	});

	test("a killed ssh is uncertain", async () => {
		const { result, localRuns } = await simple(() =>
			realProcessRunner(["bash", "-c", "kill -9 $$"], { timeoutMs: 20_000 }),
		);
		expect(localRuns).toHaveLength(0);
		expect(result).toMatchObject({ ok: false, code: null });
		expect(result.failure).toStartWith("종료 코드 없음: node3");
	});

	test("an ssh that could not be spawned runs locally", async () => {
		await simple(() => realProcessRunner([join(dir, "no-such-ssh")], { timeoutMs: 20_000 }));
		expect(tags()).toEqual(["local"]);
	});

	test("the chat-facing text of a mid-run drop says the result is uncertain", async () => {
		const tool = buildDispatchTool({
			originKey: "discord/ch/100",
			ompExecutable: ompBin,
			homeDir: "/home/u/.jabbu",
			workspaceDir: dir,
			dispatchPool: () => POOL,
			dispatchHosts: () => ({ node3: host() }),
			probeCache: createRemoteProbeCache(),
			run: fakeRunner(async (script, stdin) => ({ ...(await onHost(script, stdin)), code: 255, stderr: DROP })),
			log: { info() {}, warn() {} },
		});
		const text = await tool.execute({ task: "설명해줘" }, { signal: new AbortController().signal });
		expect(text).toContain("FAKE_OUT");
		expect(text).toContain("사유: node3와의 연결이 끊겨 결과가 불확실합니다");
		expect(tags()).toEqual(["remote"]);
	});
});

describe("simple offload: the remote run", () => {
	test("success: the marker is removed even after a login profile printed first", async () => {
		const plain = await simple((script, stdin) => onHost(script, stdin));
		expect(plain.result).toMatchObject({ ok: true, output: "FAKE_OUT" });
		const noisy = await simple((script, stdin) => onHost(`echo PROFILE_NOISE\n${script}`, stdin));
		expect(noisy.result.output).toBe("PROFILE_NOISE\nFAKE_OUT");
		expect(tags()).toEqual(["remote", "remote"]);
	});

	test.each([
		["success", "0", 0],
		["omp failure", "1", 1],
		["omp exit 255, remapped", "255", 254],
	])("%s: the hosted overlay precedes the owner's, and both are removed afterwards", async (_name, exit, code) => {
		const { result, localRuns } = await simple((script, stdin) => onHost(script, stdin, { FAKE_EXIT: exit }));
		expect(result.code).toBe(code);
		expect(localRuns).toHaveLength(0);
		const runs = ompRuns();
		expect(runs).toHaveLength(1);
		const configs = runs[0]?.configs ?? [];
		expect(configs.map((c) => c.path.split("/").at(-1))).toEqual(["hosted.yml", "overlay.yml"]);
		expect(configs.map((c) => c.text)).toEqual([
			readFileSync(hostedOmpOverlayPath(), "utf8"),
			readFileSync(overlay, "utf8"),
		]);
		for (const config of configs) {
			expect(existsSync(config.path)).toBe(false);
			expect(existsSync(dirname(config.path))).toBe(false);
		}
	});
});

describe("simple offload: one time limit for the remote attempt and the fallback", () => {
	test.each([
		["default limit", undefined, 8_000, 592_000],
		["caller limit", 30_000, 8_000, 22_000],
		["limit used up", 5_000, 8_000, 1],
		["clock going back", 30_000, -8_000, 30_000],
	])("%s", async (_name, timeoutMs, step, rest) => {
		let clock = 1_000_000;
		let remoteLimit: number | undefined;
		const localRuns: RunProcessOptions[] = [];
		const run = fakeRunner(async (_script, _stdin, opts) => {
			remoteLimit = opts.timeoutMs;
			clock += step;
			return answer(255, REFUSED);
		});
		// The local run is only observed: a 1 ms limit would kill a real child before it could log.
		await runSimpleWithOffload(
			{
				task: "설명해줘",
				cwd: dir,
				systemPromptAppendix: "FLOORS",
				ompBin,
				run: async (cmd, opts) => {
					if (cmd[0] === "ssh") return run(cmd, opts);
					localRuns.push(opts);
					return answer(0, "", "LOCAL_OK");
				},
				...(timeoutMs === undefined ? {} : { timeoutMs }),
			},
			{
				originKey: "discord/ch/100",
				homeDir: "/home/u/.jabbu",
				workspaceDir: dir,
				pinnedLocal: false,
				dispatchPool: POOL,
				dispatchHosts: { node3: host() },
				probeCache: createRemoteProbeCache(),
				healthCache: createHostHealthCache(),
				now: () => clock,
				log: { info() {}, warn() {} },
			},
		);
		expect(remoteLimit).toBe(timeoutMs ?? 600_000);
		expect(localRuns.map((o) => o.timeoutMs)).toEqual([rest]);
	});

	test("without a remote attempt the local run has the full limit", async () => {
		const { localRuns } = await simple(async () => answer(0), { ctx: { pinnedLocal: true } });
		expect(localRuns.map((o) => o.timeoutMs)).toEqual([600_000]);
	});
});

describe("simple offload: local paths spelled from the user home", () => {
	test.each([
		"~/.jabbu 확인",
		"~/.jabbu/workspace/memo.md 읽어",
		"$HOME/.jabbu/config.json",
		`\${HOME}/.jabbu 정리`,
		'"$HOME"/.jabbu/config.json',
		"~/.jabbu를 봐",
		"경로는 ~/.jabbu.",
	])("%s names the local home", (task) => {
		expect(referencesLocalWorkspace(task, "/srv/ws", "/home/u/.jabbu", "/home/u")).toBe(true);
	});

	test.each([
		"~/.jabbu-workers/x",
		"~/.jabbu2",
		"~/.jabbu_old",
		"~/.jabbu.json",
		"~/xjabbu",
		"~/work/app",
		"$HOME/work/app",
	])("%s does not", (task) => {
		expect(referencesLocalWorkspace(task, "/srv/ws", "/home/u/.jabbu", "/home/u")).toBe(false);
	});

	const homeCtx = { homeDir: join(homedir(), ".jabbu"), workspaceDir: join(homedir(), ".jabbu/workspace") };

	test.each(["~/.jabbu/workspace/memo.md", "$HOME/.jabbu", `\${HOME}/.jabbu`, '"$HOME"/.jabbu'])(
		"a task naming %s stays local",
		async (path) => {
			let remote = 0;
			await simple(
				async () => {
					remote += 1;
					return answer(0);
				},
				{ task: `${path} 읽어`, ctx: homeCtx },
			);
			expect(remote).toBe(0);
			expect(tags()).toEqual(["local"]);
		},
	);

	test.each(["~/.jabbu-workers/x", "~/work/app", "$HOME/work/app"])(
		"a task naming %s goes remote unchanged",
		async (path) => {
			const task = `${path} 읽어`;
			await simple((script, stdin) => onHost(script, stdin), { task, ctx: homeCtx });
			expect(ompRuns().map((run) => [run.tag, run.task])).toEqual([["remote", task]]);
		},
	);
});
