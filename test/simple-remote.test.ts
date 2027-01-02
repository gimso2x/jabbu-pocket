import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { DispatchHostConfig, DispatchPoolConfig } from "../src/config";
import { referencesLocalWorkspace, runSimpleWithOffload } from "../src/dispatch/simple-remote";
import { buildDispatchTool } from "../src/dispatch/tool";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { createHostHealthCache } from "../src/ops/host-health";
import { createRemoteProbeCache } from "../src/ops/remote-capacity";

const node3Host: DispatchHostConfig = {
	ssh: "node3",
	runtime: "ssh-omp",
	ompBin: "/home/u/.bun/bin/omp",
	workDir: "/home/u/work",
	memoryHigh: "6G",
	memoryMax: "8G",
	pool: { enabled: true, weight: 25, maxWorkers: 4, minFreeMemGiB: 4, minFreeDiskGiB: 10 },
	repos: {},
};

describe("simple-remote", () => {
	const tmps: string[] = [];
	const tmpDir = (): string => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-m3-test-"));
		tmps.push(dir);
		return dir;
	};

	const GIB = 1024 ** 3;
	const probeStdout = (opts: { freeMemGiB?: number; workers?: number; freeDiskGiB?: number } = {}) => {
		const freeMemKb = Math.round((opts.freeMemGiB ?? 20) * 1024 * 1024);
		const totalMemKb = 24 * 1024 * 1024;
		const freeDiskBytes = Math.round((opts.freeDiskGiB ?? 80) * GIB);
		const totalDiskBytes = 100 * GIB;
		return [
			`MEM MemTotal: ${totalMemKb}`,
			`MEM MemAvailable: ${freeMemKb}`,
			"LOAD 0.25",
			"CPUS 4",
			`DISK ${freeDiskBytes} ${totalDiskBytes}`,
			`WORKERS ${opts.workers ?? 0}`,
		].join("\n");
	};

	const node2Host: DispatchHostConfig = {
		ssh: "node2",
		runtime: "ssh-omp",
		ompBin: "/home/u/.bun/bin/omp",
		workDir: "/home/u/work",
		memoryHigh: "4G",
		memoryMax: "6G",
		pool: { enabled: true, weight: 10, maxWorkers: 3, minFreeMemGiB: 4, minFreeDiskGiB: 10 },
		repos: {},
	};

	const ok = (stdout = ""): RunProcessResult => ({ code: 0, stdout, stderr: "", timedOut: false });
	const failed = (code: number, stderr: string, stdout = ""): RunProcessResult => ({
		code,
		stdout,
		stderr,
		timedOut: false,
	});

	const unquote = (word: string): string => (word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word);
	/** The script an ssh argv runs on the host: its last word, unquoted. */
	const scriptOf = (cmd: string[]): string => unquote(cmd.at(-1) ?? "");
	const sshHost = (cmd: string[]): string => cmd[cmd.indexOf("--") + 1] ?? "";

	/**
	 * A simple-offload `ProcessRunner`: an ssh probe sees `freeMemGiB(host)` free (20 GiB by default), the preflight health
	 * check finds the host's workdir at `cwd`, and `print` answers the print script; a local run answers `LOCAL_OK` after
	 * `local` sees it.
	 */
	function simpleRunner(opts: {
		print: (script: string, host: string, stdin: string | undefined) => RunProcessResult | Promise<RunProcessResult>;
		local?: (cmd: string[]) => void;
		cwd?: string;
		freeMemGiB?: (host: string) => number;
	}): ProcessRunner {
		return async (cmd, runOpts) => {
			if (cmd[0] !== "ssh") {
				opts.local?.(cmd);
				return ok("LOCAL_OK");
			}
			const script = scriptOf(cmd);
			if (script.includes("/proc/meminfo"))
				return ok(probeStdout({ freeMemGiB: opts.freeMemGiB?.(sshHost(cmd)) ?? 20 }));
			// The simple-offload preflight's health check answers at once (never the print).
			if (script.includes("PROFILE") && script.includes("--version"))
				return ok(`OMP /bin/omp\nVER v\nSDRUN ok\nCWD ${opts.cwd ?? "/home/u/work"}\nPROFILE skip\n`);
			return opts.print(script, sshHost(cmd), runOpts.stdin);
		};
	}

	type SimpleCtx = Parameters<typeof runSimpleWithOffload>[1];

	/** The context of a non-pinned simple run in `dir` over node2 and node3 with the offload on, plus `over`. */
	const simpleCtx = (dir: string, over: Partial<SimpleCtx> = {}): SimpleCtx => ({
		originKey: "discord/ch/100",
		homeDir: "/home/u/.jabbu",
		workspaceDir: dir,
		pinnedLocal: false,
		dispatchPool: { simpleOffload: true },
		dispatchHosts: { node2: node2Host, node3: node3Host },
		probeCache: createRemoteProbeCache(),
		healthCache: createHostHealthCache(),
		log: { info() {}, warn() {} },
		...over,
	});

	const pushLog = (logs: string[]) => ({ info: (ev: string) => logs.push(ev), warn: (ev: string) => logs.push(ev) });

	afterEach(() => {
		for (const dir of tmps.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	describe("M3-B: simple mode remote offload (runSimpleWithOffload / buildDispatchTool)", () => {
		test("the print script really run by bash: an appendix past 128 KiB and a multi-line task arrive whole, the appendix as a file path", async () => {
			const dir = tmpDir();
			const workDir = join(dir, "work");
			mkdirSync(workDir);
			const appendix = `FLOORS\n${"원격".repeat(50_000)}\n끝`;
			const task = "첫 줄\n- 둘째 줄 '따옴표' $HOME";
			expect(Buffer.byteLength(appendix)).toBeGreaterThan(128 * 1024);
			const expected = join(dir, "expected-appendix.txt");
			writeFileSync(expected, appendix);
			const ompBin = join(dir, "omp");
			writeFileSync(
				ompBin,
				[
					"#!/bin/bash",
					'for a in "$@"; do last="$a"; done',
					'while [ $# -gt 0 ]; do if [ "$1" = --append-system-prompt ]; then shift; P="$1"; fi; shift; done',
					`if [ -f "$P" ] && cmp -s "$P" ${JSON.stringify(expected)}; then printf 'SIMPLE_OK\\n%s' "$last"; else echo "bad appendix arg: $P" >&2; exit 3; fi`,
					"",
				].join("\n"),
				{ mode: 0o755 },
			);
			let script = "";
			const run = simpleRunner({
				cwd: workDir,
				print: (sent, _host, stdin) => {
					script = sent;
					const res = spawnSync("bash", ["-c", sent], {
						encoding: "utf8",
						input: stdin,
						env: { ...process.env, HOME: dir },
					});
					return { code: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "", timedOut: false };
				},
			});
			const res = await runSimpleWithOffload(
				{ task, cwd: dir, systemPromptAppendix: appendix, ompBin: "/bin/omp-local", run },
				simpleCtx(dir, { dispatchHosts: { node3: { ...node3Host, ompBin, workDir } } }),
			);
			expect(res).toMatchObject({ ok: true, code: 0 });
			expect(res.output).toBe(`SIMPLE_OK\n${task}`);
			expect(script).not.toContain(Buffer.from(appendix, "utf8").toString("base64").slice(0, 64));
			expect(Buffer.byteLength(script)).toBeLessThan(64 * 1024);
		});

		test("referencesLocalWorkspace detects workspaceDir or homeDir paths", () => {
			expect(referencesLocalWorkspace("/home/u/workspace/notes.md 읽어줘", "/home/u/workspace", "/home/u/.jabbu")).toBe(
				true,
			);
			expect(referencesLocalWorkspace("/home/u/.jabbu/config.json 확인", "/home/u/workspace", "/home/u/.jabbu")).toBe(
				true,
			);
			expect(referencesLocalWorkspace("일반 코드 설명해줘", "/home/u/workspace", "/home/u/.jabbu")).toBe(false);
		});

		test("the conversation's model and thinking ride in the remote print and in its local fallback, read at every call", async () => {
			const dir = tmpDir();
			const scripts: string[] = [];
			const locals: string[][] = [];
			let refused = false;
			let settings: { model?: string; thinking?: string } = { model: "fake/alpha", thinking: "low" };
			const tool = buildDispatchTool({
				originKey: "discord/ch/100",
				ompExecutable: "/bin/omp-local",
				homeDir: "/home/u/.jabbu",
				workspaceDir: dir,
				dispatchPool: () => ({ simpleOffload: true }),
				dispatchHosts: () => ({ node3: node3Host }),
				modelSettings: () => settings,
				probeCache: createRemoteProbeCache(),
				run: simpleRunner({
					print: (script) => {
						scripts.push(script);
						return refused ? failed(255, "ssh: connect to host node3 port 22: Connection refused") : ok("REMOTE_OK");
					},
					local: (cmd) => locals.push(cmd),
				}),
				log: pushLog([]),
			});
			const execute = () => tool.execute({ task: "설명" }, { signal: new AbortController().signal });
			expect(await execute()).toBe("REMOTE_OK");
			expect(scripts.at(-1)).toContain("'--model' 'fake/alpha' '--thinking' 'low'");
			settings = { model: "fake/beta" };
			expect(await execute()).toBe("REMOTE_OK");
			expect(scripts.at(-1)).toContain("'--model' 'fake/beta'");
			expect(scripts.at(-1)).not.toContain("--thinking");
			refused = true;
			expect(await execute()).toBe("LOCAL_OK");
			expect(locals.at(-1)?.join(" ")).toContain("--model fake/beta");
			settings = {};
			await execute();
			expect(scripts.at(-1)).not.toContain("--model");
		});

		test("offloads simple run to highest-scored ssh-omp node, masks secrets, and respects local pins & fallback", async () => {
			const dir = tmpDir();
			const overlay = join(dir, "simple.omp.yml");
			writeFileSync(overlay, "retry:\n  maxRetries: 1\n");
			const sshExecs: Array<{ host: string; script: string; stdin?: string }> = [];
			const localExecs: string[][] = [];
			const logs: string[] = [];
			const fakeSecret = ["sk", "-proj-1234567890abcdef123456"].join("");
			let remoteBehavior: "OK" | "SSH_FAIL" = "OK";

			// node3 has the more free memory, and its workdir exists.
			const run = simpleRunner({
				freeMemGiB: (host) => (host === "node3" ? 20 : 12),
				print: (script, host, stdin) => {
					sshExecs.push({ host, script, ...(stdin === undefined ? {} : { stdin }) });
					if (remoteBehavior === "SSH_FAIL")
						return failed(255, "ssh: connect to host node3 port 22: Connection refused");
					return ok(`REMOTE_OK token=${fakeSecret}`);
				},
				local: (cmd) => localExecs.push(cmd),
			});

			const pool: DispatchPoolConfig = { simpleOffload: true, localPenalty: 20 };
			const hosts: Record<string, DispatchHostConfig> = { node2: node2Host, node3: node3Host };
			const cache = createRemoteProbeCache();

			const tool = buildDispatchTool({
				originKey: "discord/ch/100",
				ompExecutable: "/bin/omp-local",
				ompConfigOverlay: overlay,
				homeDir: "/home/u/.jabbu",
				workspaceDir: "/home/u/ws",
				dispatchPool: () => pool,
				dispatchHosts: () => hosts,
				probeCache: cache,
				run,
				log: pushLog(logs),
			});
			const execute = (params: Parameters<typeof tool.execute>[0]) =>
				tool.execute(params, { signal: new AbortController().signal });

			// 1) simpleOffload=true picks node3, sends stdin prompt + base64 appendix/overlay, masks secrets
			const remoteAns = await execute({ task: "TypeScript 구조 설명" });
			expect(remoteAns).toContain("REMOTE_OK");
			expect(remoteAns).not.toContain(fakeSecret);
			expect(sshExecs).toHaveLength(1);
			expect(sshExecs[0]?.host).toBe("node3");
			const [appendixLine, ...taskLines] = (sshExecs[0]?.stdin ?? "").split("\n");
			expect(taskLines.join("\n")).toBe("TypeScript 구조 설명");
			expect(Buffer.from(appendixLine ?? "", "base64").toString("utf8")).toContain("never use the `ask` tool");
			expect(sshExecs[0]?.script).toContain('--append-system-prompt "$TMPDIR/appendix.txt"');
			expect(sshExecs[0]?.script).not.toContain(appendixLine ?? "");
			expect(sshExecs[0]?.script).toContain("trap 'rm -rf \"$TMPDIR\"' EXIT HUP INT TERM");
			expect(sshExecs[0]?.script).toContain("appendix.txt");
			expect(sshExecs[0]?.script).toContain("overlay.yml");
			expect(sshExecs[0]?.script).toContain('exit "$rc"');
			// The print script never substitutes $HOME for a missing workdir (r67 F5).
			expect(sshExecs[0]?.script).toContain('[ -d "$WD" ] || exit 1');
			expect(sshExecs[0]?.script).not.toContain('|| WD="$HOME"');
			expect(localExecs).toHaveLength(0);
			expect(logs).toContain("dispatch_simple");
			expect(logs).toContain("dispatch_simple_done");

			// 2) mode:"simple" with host:"local" and host:"local" alone stay local with 0 SSH calls
			const beforeSsh = sshExecs.length;
			const pinned1 = await execute({ mode: "simple", host: "local", task: "로컬 실행 1" });
			const pinned2 = await execute({ host: "local", task: "로컬 실행 2" });
			expect(pinned1).toBe("LOCAL_OK");
			expect(pinned2).toBe("LOCAL_OK");
			expect(sshExecs.length).toBe(beforeSsh);
			expect(localExecs).toHaveLength(2);

			// 3) mode:"simple" with non-local host ("wsl") is still refused
			await expect(execute({ mode: "simple", host: "wsl", task: "거부" })).rejects.toThrow("simple 모드");

			// 4) task mentioning local workspace stays local with 0 SSH calls
			const localRef = await execute({ task: "/home/u/ws/notes.md 내용 확인해줘" });
			expect(localRef).toBe("LOCAL_OK");
			expect(sshExecs.length).toBe(beforeSsh);
			expect(localExecs).toHaveLength(3);

			// 5) SSH failure (code 255) falls back to local runOmpPrint automatically
			remoteBehavior = "SSH_FAIL";
			const fallbackAns = await execute({ task: "원격 장애 폴백" });
			expect(fallbackAns).toBe("LOCAL_OK");
			expect(logs).toContain("dispatch_simple_remote_fallback");
			expect(localExecs).toHaveLength(4);

			// 6) simpleOffload=false never runs SSH
			const offRes = await runSimpleWithOffload(
				{ task: "직접 호출", cwd: dir, systemPromptAppendix: "FLOORS", ompBin: "/bin/omp-local", run },
				{
					originKey: "discord/ch/100",
					homeDir: "/home/u/.jabbu",
					workspaceDir: dir,
					pinnedLocal: false,
					dispatchPool: { simpleOffload: false },
					dispatchHosts: hosts,
					probeCache: cache,
					log: { info() {}, warn() {} },
				},
			);
			expect(offRes.output).toBe("LOCAL_OK");
		});

		test("a missing host workdir refuses the offload and runs locally (r67 F5)", async () => {
			const dir = tmpDir();
			const printScripts: string[] = [];
			const localExecs: string[][] = [];
			const logs: string[] = [];
			// The preflight's health check: the picked host's workdir is gone.
			const run = simpleRunner({
				cwd: "missing",
				print: (script) => {
					printScripts.push(script);
					return ok("REMOTE_OK");
				},
				local: (cmd) => localExecs.push(cmd),
			});
			const res = await runSimpleWithOffload(
				{ task: "설명해줘", cwd: dir, systemPromptAppendix: "FLOORS", ompBin: "/bin/omp-local", run },
				simpleCtx(dir, { log: pushLog(logs) }),
			);
			expect(res.output).toBe("LOCAL_OK");
			expect(printScripts).toHaveLength(0); // no print script ever reaches the host
			expect(localExecs).toHaveLength(1);
			expect(logs).toContain("dispatch_simple_remote_refused");
		});

		test("a remote omp exit 255 does not fall back to local: the wrapper remaps it to 254 (r51 F3)", async () => {
			const dir = tmpDir();
			const sshScripts: string[] = [];
			const localExecs: string[][] = [];
			const logs: string[] = [];
			const run = simpleRunner({
				print: (script) => {
					sshScripts.push(script);
					// The wrapper remaps omp's 255 to 254, so ssh reports 254, not its own failure code.
					return failed(254, "omp exited 255 (remapped to 254: ssh failure is 255)", "omp failed");
				},
				local: (cmd) => localExecs.push(cmd),
			});
			const res = await runSimpleWithOffload(
				{ task: "설명해줘", cwd: dir, systemPromptAppendix: "FLOORS", ompBin: "/bin/omp-local", run },
				simpleCtx(dir, { log: pushLog(logs) }),
			);
			expect(res.ok).toBe(false);
			expect(res.code).toBe(254);
			expect(res.output).toBe("omp failed");
			expect(res.failure).toContain("omp exited 255");
			expect(localExecs).toHaveLength(0);
			expect(logs).not.toContain("dispatch_simple_remote_fallback");
			expect(sshScripts[0]).toContain('if [ "$rc" = 255 ]');
			expect(sshScripts[0]).toContain("rc=254");
		});

		test("a missing overlay file fails redacted: no home path in the logged failure (r73 F8)", async () => {
			const dir = tmpDir();
			const localHome = process.env.HOME ?? homedir();
			const missing = join(localHome, ".jabbu/missing-overlay.yml");
			const warns: Array<{ event: string; fields?: Record<string, unknown> }> = [];
			const run = simpleRunner({ print: () => ok("REMOTE_OK") });
			const res = await runSimpleWithOffload(
				{
					task: "설명해줘",
					cwd: dir,
					systemPromptAppendix: "FLOORS",
					ompBin: "/bin/omp-local",
					overlayConfig: missing,
					run,
				},
				simpleCtx(dir, { log: { info() {}, warn: (event, fields) => warns.push({ event, fields }) } }),
			);
			// The overlay read fails before any ssh print, so the run falls back to local — but the failure that is
			// logged must not carry the home path the ENOENT string holds.
			expect(res.output).toBe("LOCAL_OK");
			const fallback = warns.find((w) => w.event === "dispatch_simple_remote_fallback");
			expect(fallback).toBeDefined();
			expect(String(fallback?.fields?.error ?? "")).toContain("오버레이 읽기 실패");
			expect(String(fallback?.fields?.error ?? "")).not.toContain(localHome);
		});

		test("a second simple run sees the first run's reservation and goes local at maxWorkers 1 (r51 F8)", async () => {
			const dir = tmpDir();
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let remoteCalls = 0;
			let localCalls = 0;
			const run = simpleRunner({
				print: async () => {
					remoteCalls += 1;
					started.resolve();
					await release.promise;
					return ok("REMOTE_OK");
				},
				local: () => {
					localCalls += 1;
				},
			});
			const ctx = simpleCtx(dir, {
				dispatchHosts: { node3: { ...node3Host, pool: { ...node3Host.pool, enabled: true, maxWorkers: 1 } } },
			});
			const opts = { task: "설명해줘", cwd: dir, systemPromptAppendix: "FLOORS", ompBin: "/bin/omp-local", run };
			const first = runSimpleWithOffload(opts, ctx);
			await started.promise;
			const second = await runSimpleWithOffload(opts, ctx);
			expect(second.output).toBe("LOCAL_OK");
			expect(localCalls).toBe(1);
			release.resolve();
			const firstRes = await first;
			expect(firstRes.output).toBe("REMOTE_OK");
			expect(remoteCalls).toBe(1);
			// The reservation is released when the run ends: a third run offloads again.
			const third = await runSimpleWithOffload(opts, ctx);
			expect(third.output).toBe("REMOTE_OK");
			expect(remoteCalls).toBe(2);
		});
	});
});
