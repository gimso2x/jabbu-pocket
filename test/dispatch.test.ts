import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskOriginKey } from "../src/core/origin-prefixes";
import { remoteSshArgv } from "../src/core/remote-shell";
import { dispatchEnv, realProcessRunner, remoteShellQuote, runOmpPrint } from "../src/dispatch/omp";
import { buildDispatchTool, type DispatchToolDeps, LONG_WORK_ROUTE } from "../src/dispatch/tool";
import { buildWorkStartTool } from "../src/lanes/tools";
import { hostedOmpOverlayPath } from "../src/omp/hosted-overlay";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import type { ApprovalResult } from "../src/safety/approval";
import { HANDOFF_SCAN_BYTES } from "../src/safety/handoff-risk";
import { buildFloorsPrompt, floorsSystemPrompt } from "../src/safety/prompt";
import { openStore } from "../src/store/db";
import { fakeMailbox, localTask } from "./helpers/local-task";
import { aliveNotZombie as alive } from "./helpers/process-wait";
import { inlinePromptFile } from "./helpers/prompt-file";
import { within } from "./helpers/within";

/** What every non-isolated `omp -p` now starts with: the binary, then the hosted overlay ahead of the owner's. */
const HOSTED_PRINT = ["/bin/omp", "-p", "--no-session", "--config", hostedOmpOverlayPath()];

/** A process that exits 0 printing `stdout`. */
const exit0 = (stdout: string): RunProcessResult => ({ code: 0, stdout, timedOut: false });
const signal = new AbortController().signal;

/** `jabbu_dispatch` for a DM origin with home `/h`, a silent log and a runner answering `{}`; `over` replaces any of it. */
const buildTool = (over: Partial<DispatchToolDeps> = {}) =>
	buildDispatchTool({
		originKey: "discord/dm/200000000000000001",
		ompExecutable: "omp",
		homeDir: "/h",
		workspaceDir: "/h/workspace",
		log: { info() {}, warn() {} },
		run: async () => exit0("{}"),
		...over,
	});

/** A local [TASK] ledger whose headless worker runs on a fake Mailbox port (the worker runtime a local row needs). */
const headless = () => localTask("headless", fakeMailbox().port);

/** Inverse of remoteShellQuote: what the remote POSIX shell makes of one single-quoted word (bare words pass through). */
function unquoteRemote(word: string): string {
	return word.startsWith("'") && word.endsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word;
}

/** A fake ssh-omp worker host: answers the `bash -lc <script>` calls of the worker runtime by what the script does. */
class FakeSshHost {
	/** Agents whose worker directory exists on the host (`exists` answers from it). */
	readonly live = new Set<string>();
	failStart = false;
	/** A prompt fails outright (nothing queued). */
	failPrompt = false;
	failExists = false;
	/** The stderr a `read` fails with (absent: the read succeeds with no output). */
	failRead: string | undefined;
	readonly calls: Array<{ kind: string; agent: string; script: string; stdin: string | undefined }> = [];
	/** Every argv the host was asked, in order, and the env each ran with. */
	readonly argv: string[][] = [];
	readonly envs: Array<Record<string, string | undefined> | undefined> = [];

	readonly run: ProcessRunner = async (cmd, opts) => {
		this.argv.push(cmd);
		this.envs.push(opts.env);
		const [bash, lc, quoted] = cmd.slice(cmd.indexOf("--") + 2);
		if (bash !== "bash" || lc !== "-lc" || quoted === undefined)
			throw new Error(`unexpected command: ${cmd.join(" ")}`);
		const script = unquoteRemote(quoted);
		// The preflight health script: answer with the asked directory, as a real host's `realpath` would.
		if (script.includes("PROFILE") && script.includes("--version")) {
			const asked = /RAW='([^']*)'/.exec(script)?.[1] ?? "";
			const cwd = asked.startsWith("/") ? asked : "/srv/w";
			return exit0(`OMP /bin/omp\nVER omp/1\nSDRUN ok\nCWD ${cwd}\nPROFILE skip\n`);
		}
		const agent = /\.jabbu-workers\/([^"'\s/]+)/.exec(script)?.[1] ?? "";
		const call = (kind: string) => this.calls.push({ kind, agent, script, stdin: opts.stdin });
		if (script.includes("0000-start.txt")) {
			call("start");
			if (this.failStart) return { code: 1, stdout: "", stderr: "boom", timedOut: false };
			this.live.add(agent);
			return exit0("");
		}
		if (script.includes("QUEUED")) {
			call("prompt");
			return this.failPrompt ? { code: 1, stdout: "", stderr: "boom", timedOut: false } : exit0("QUEUED\n");
		}
		if (script.includes("echo YES")) {
			if (this.failExists) return { code: 1, stdout: "", stderr: "boom", timedOut: false };
			return exit0(this.live.has(agent) ? "YES\n" : "NO\n");
		}
		if (script.includes('printf "STATE')) {
			call("read");
			if (this.failRead !== undefined) return { code: 1, stdout: "", stderr: this.failRead, timedOut: false };
			return exit0("STATE inactive\nSESS-PATH \n");
		}
		throw new Error(`unclassified worker script: ${script}`);
	};

	starts() {
		return this.calls.filter((c) => c.kind === "start");
	}
	prompts() {
		return this.calls.filter((c) => c.kind === "prompt");
	}
}

function fileAppears(dir: string, name: string): Promise<void> {
	const done = Promise.withResolvers<void>();
	const watcher = watch(dir, () => {
		if (existsSync(join(dir, name))) done.resolve();
	});
	if (existsSync(join(dir, name))) done.resolve();
	return done.promise.finally(() => watcher.close());
}

/** Whether `pid` is a live process (gone or a zombie waiting to be reaped = not alive). */
/**
 * Resolves once `pid` is gone. The runner returns when the shell exits, right after it sent SIGKILL to the whole
 * group; the kernel finishes killing each member on its own schedule, so a grandchild can still read as alive for a
 * moment. Polls on a short timer, not a setImmediate spin: a busy loop burns a core the parallel files next to this
 * one need. Fails at `ms`.
 */
async function goneWithin(pid: number, ms: number): Promise<void> {
	const deadline = Date.now() + ms;
	while (alive(pid)) {
		if (Date.now() > deadline) throw new Error(`process ${pid} still alive after ${ms} ms`);
		await Bun.sleep(5); // sleep-ok: /proc에서 사라지기까지의 찰나를 5ms씩만 기다리는 유한 폴
	}
}

/** Aborts a shell that backgrounds `sleeper` (a sleep command) and checks the run returns and the sleeper dies. */
async function abortKillsSleeper(prefix: string, sleeper: string, selfPid = false): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	let grandchild: number | undefined;
	try {
		const ready = fileAppears(dir, "pid");
		const abort = new AbortController();
		const cmd = selfPid ? `${sleeper} & wait` : `${sleeper} & echo $! > pid.tmp && mv pid.tmp pid; wait`;
		const run = realProcessRunner(["sh", "-c", cmd], {
			cwd: dir,
			timeoutMs: 600_000,
			signal: abort.signal,
		});
		await within(ready, 4_000, "the grandchild pid file");
		// A sub-second failure here names only what was observed; its cause (a refused fork, an early kill, …) is a
		// hypothesis for the log, nothing this test can prove.
		const pidText = readFileSync(join(dir, "pid"), "utf8").trim();
		if (!/^\d+$/.test(pidText)) {
			throw new Error(`no grandchild pid recorded before the abort (pid file holds ${JSON.stringify(pidText)})`);
		}
		grandchild = Number(pidText);
		if (!alive(grandchild)) {
			throw new Error(`grandchild ${grandchild} was not alive before the abort`);
		}
		abort.abort();
		const result = await within(run, 4_000, "the aborted run returning");
		expect(result.timedOut).toBe(false);
		expect(result.code).toBeNull();
		await goneWithin(grandchild, 4_000);
	} finally {
		// A runner that ignored the signal leaves the sleep behind: clean it up so the failure is the only effect.
		if (grandchild !== undefined && alive(grandchild)) process.kill(grandchild, "SIGKILL");
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("realProcessRunner signal", () => {
	test("an aborted signal kills the child's process group, grandchild included, and the run returns", async () => {
		await abortKillsSleeper("jabbu-abort-", "sleep 300");
	});

	test("an aborted signal kills a setsid grandchild too, not just the child's process group", async () => {
		await abortKillsSleeper(
			"jabbu-abort-setsid-",
			"setsid sh -c 'echo $$ > pid.tmp && mv pid.tmp pid && exec sleep 300'",
			true,
		);
	});

	test("a timeout signal marks the run 'deadline', a caller abort 'caller' (r46 F6)", async () => {
		const deadline = await within(
			realProcessRunner(["sleep", "30"], { timeoutMs: 600_000, signal: AbortSignal.timeout(50) }),
			4_000,
			"the deadline-aborted run returning",
		);
		expect(deadline.code).toBeNull();
		expect(deadline.timedOut).toBe(false);
		expect(deadline.aborted).toBe("deadline");

		const abort = new AbortController();
		const run = realProcessRunner(["sleep", "30"], { timeoutMs: 600_000, signal: abort.signal });
		abort.abort();
		const caller = await within(run, 4_000, "the caller-aborted run returning");
		expect(caller.code).toBeNull();
		expect(caller.timedOut).toBe(false);
		expect(caller.aborted).toBe("caller");
	});

	test("the runner's own timeout is still 'timed out', not an abort (r46 F6)", async () => {
		const result = await within(
			realProcessRunner(["sleep", "30"], { timeoutMs: 50 }),
			4_000,
			"the timed-out run returning",
		);
		expect(result.code).toBeNull();
		expect(result.timedOut).toBe(true);
		expect(result.aborted).toBeUndefined();
	});
});

describe("dispatchEnv", () => {
	test("drops Slack/bot/git prefixes, keeps the rest", () => {
		const env = dispatchEnv({
			PATH: "/usr/bin",
			SLACK_BOT_TOKEN: "x",
			JABBU_HOME: "/x",
			GIT_DIR: "/x",
			HOME: "/home/u",
		});
		expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/u", LC_ALL: "C.UTF-8", OMP_NONINTERACTIVE: "1" });
	});

	test("drops the loader injection keys", () => {
		const env = dispatchEnv({ PATH: "/usr/bin", LD_PRELOAD: "/x.so", DYLD_INSERT_LIBRARIES: "/y", LD_AUDIT: "/z" });
		expect(env).toEqual({ PATH: "/usr/bin", LC_ALL: "C.UTF-8", OMP_NONINTERACTIVE: "1" });
	});
});

describe("runOmpPrint (simple mode)", () => {
	test("runs omp -p with the floors appendix, hygiene env, and capped output", async () => {
		let seen: string[] = [];
		const output = "x".repeat(9_000);
		const result = await runOmpPrint({
			task: "빌드 상태 요약",
			cwd: "/ws",
			systemPromptAppendix: "FLOORS",
			ompBin: "/usr/local/bin/omp",
			maxChars: 8_000,
			inheritedEnv: { PATH: "/usr/bin", SLACK_BOT_TOKEN: "xoxb-x" },
			run: async (cmd) => {
				seen = inlinePromptFile(cmd);
				return { code: 0, stdout: output, timedOut: false };
			},
		});
		expect(seen[0]).toBe("/usr/local/bin/omp");
		expect(seen[1]).toBe("-p");
		expect(seen.slice(-2)).toEqual(["--", "빌드 상태 요약"]);
		expect(seen).toContain("FLOORS");
		expect(seen).toContain("--no-session");
		expect(result.ok).toBe(true);
		expect(result.output.length).toBeLessThanOrEqual(8_000);
	});

	test("the appendix reaches omp as an owner-only file path, not argv text, and the file is gone after the run", async () => {
		const appendix = `FLOORS\n${"규칙".repeat(50_000)}`;
		let raw: string[] = [];
		let during: { text: string; mode: number } | undefined;
		await runOmpPrint({
			task: "t",
			cwd: "/ws",
			systemPromptAppendix: appendix,
			ompBin: "/bin/omp",
			run: async (cmd) => {
				raw = cmd;
				const path = cmd[cmd.indexOf("--append-system-prompt") + 1] as string;
				during = { text: readFileSync(path, "utf8"), mode: statSync(path).mode & 0o777 };
				return { code: 0, stdout: "ok", timedOut: false };
			},
		});
		const path = raw[raw.indexOf("--append-system-prompt") + 1] as string;
		expect(raw.some((word) => word.includes("FLOORS"))).toBe(false);
		expect(during).toEqual({ text: appendix, mode: 0o600 });
		expect(existsSync(path)).toBe(false);
	});

	test("a task that starts with '-' goes after `--`, so omp reads it as the prompt, not a flag (B-3)", async () => {
		for (const task of ["- 빌드", "--version"]) {
			let seen: string[] = [];
			await runOmpPrint({
				task,
				cwd: "/ws",
				systemPromptAppendix: "FLOORS",
				ompBin: "/bin/omp",
				run: async (cmd) => {
					seen = inlinePromptFile(cmd);
					return { code: 0, stdout: "ok", timedOut: false };
				},
			});
			expect(seen).toEqual([...HOSTED_PRINT, "--append-system-prompt", "FLOORS", "--", task]);
		}
	});

	test("timeout and non-zero exit are reported, not thrown", async () => {
		const base = { task: "t", cwd: "/ws", systemPromptAppendix: "f", ompBin: "omp" };
		const timedOut = await runOmpPrint({
			...base,
			run: async () => ({ code: null, stdout: "partial", timedOut: true }),
		});
		expect(timedOut.ok).toBe(false);
		expect(timedOut.output).toContain("[시간 초과로 중단됨");
		const failed = await runOmpPrint({ ...base, run: async () => ({ code: 1, stdout: "boom", timedOut: false }) });
		expect(failed.ok).toBe(false);
		expect(failed.output).toBe("boom");
		expect(failed).toMatchObject({ code: 1, timedOut: false });
		expect(timedOut).toMatchObject({ code: null, timedOut: true });
	});

	test("lane review: model, tools and signal reach the runner; without them the argv is unchanged", async () => {
		const seen: { cmd: string[]; signal?: AbortSignal | undefined }[] = [];
		const run = async (cmd: string[], opts: { signal?: AbortSignal }) => {
			seen.push({ cmd: inlinePromptFile(cmd), signal: opts.signal });
			return { code: 0, stdout: "ok", timedOut: false };
		};
		const abort = new AbortController();
		await runOmpPrint({
			task: "t",
			cwd: "/ws",
			systemPromptAppendix: "F",
			ompBin: "/bin/omp",
			model: "anthropic/claude-sonnet-5-5:medium",
			tools: "read,grep,glob",
			signal: abort.signal,
			run,
		});
		await runOmpPrint({ task: "t", cwd: "/ws", systemPromptAppendix: "F", ompBin: "/bin/omp", run });
		expect(seen[0]?.cmd).toEqual([
			...HOSTED_PRINT,
			"--append-system-prompt",
			"F",
			"--model",
			"anthropic/claude-sonnet-5-5:medium",
			"--tools",
			"read,grep,glob",
			"--",
			"t",
		]);
		expect(seen[0]?.signal).toBe(abort.signal);
		expect(seen[1]?.cmd).toEqual([...HOSTED_PRINT, "--append-system-prompt", "F", "--", "t"]);
		expect(seen[1]?.signal).toBeUndefined();
	});

	test("lane review isolation AC-1: --config <overlay> and the four --no-* flags follow --no-session; absent, the argv is unchanged", async () => {
		const seen: string[][] = [];
		const run = async (cmd: string[]) => {
			seen.push(inlinePromptFile(cmd));
			return { code: 0, stdout: "ok", timedOut: false };
		};
		const base = { task: "-t", cwd: "/ws", systemPromptAppendix: "F", ompBin: "/bin/omp", run };
		await runOmpPrint({ ...base, tools: "read,grep,glob", isolation: { configPath: "/r/L-1.omp.yml" } });
		await runOmpPrint(base);
		expect(seen[0]).toEqual([
			"/bin/omp",
			"-p",
			"--no-session",
			"--config",
			"/r/L-1.omp.yml",
			"--no-extensions",
			"--no-skills",
			"--no-rules",
			"--no-context-files",
			"--append-system-prompt",
			"F",
			"--tools",
			"read,grep,glob",
			"--",
			"-t",
		]);
		expect(seen[0]?.at(-1)).toBe("-t");
		expect(seen[1]).toEqual([...HOSTED_PRINT, "--append-system-prompt", "F", "--", "-t"]);
	});

	test("hosted overlay AC-2: the hosted overlay comes ahead of the owner's overlay, and an isolated run gets neither", async () => {
		const seen: string[][] = [];
		const run = async (cmd: string[]) => {
			seen.push(inlinePromptFile(cmd));
			return { code: 0, stdout: "ok", timedOut: false };
		};
		const base = { task: "t", cwd: "/ws", systemPromptAppendix: "F", ompBin: "/bin/omp", run };
		expect(existsSync(hostedOmpOverlayPath())).toBe(true);
		await runOmpPrint({ ...base, overlayConfig: "/o/user.omp.yml" });
		expect(seen[0]?.slice(3, 7)).toEqual(["--config", hostedOmpOverlayPath(), "--config", "/o/user.omp.yml"]);
		await runOmpPrint({ ...base, isolation: { configPath: "/r/L-1.omp.yml" }, overlayConfig: "/o/user.omp.yml" });
		expect(seen[1]).not.toContain(hostedOmpOverlayPath());
		expect(seen[1]?.slice(2, 6)).toEqual(["--no-session", "--config", "/r/L-1.omp.yml", "--no-extensions"]);
	});
});

describe("simple mode risk gate", () => {
	const HIGH = "git push --force origin main 로 맞춰";
	function simpleTool(approval?: ApprovalResult) {
		const runs: string[][] = [];
		const approvals: string[] = [];
		const built = buildTool({
			run: async (cmd) => {
				runs.push(inlinePromptFile(cmd));
				return exit0("결과 요약\n");
			},
			...(approval === undefined
				? {}
				: {
						approve: async (summary: string) => {
							approvals.push(summary);
							return approval;
						},
					}),
		});
		return { built, runs, approvals };
	}

	const REFUSALS: Array<[string, ApprovalResult | undefined, string]> = [
		["denied", "denied", "denied"],
		["timeout", "timeout", "timeout"],
		["a thread reply", { replied: "응" }, "replied"],
		["no approver", undefined, "no_approver"],
	];
	for (const [label, approval, outcome] of REFUSALS) {
		test(`high_risk + ${label} is refused and omp -p never runs`, async () => {
			const { built, runs, approvals } = simpleTool(approval);
			await expect(built.execute({ task: HIGH }, { signal })).rejects.toThrow(
				`위험 검사에서 막혔습니다(${outcome}): git_push_force, git_push_protected.`,
			);
			expect(runs).toEqual([]);
			expect(approvals).toHaveLength(approval === undefined ? 0 : 1);
		});
	}

	test("high_risk + approved runs omp -p and ends with the approval line", async () => {
		const { built, runs, approvals } = simpleTool("approved");
		const out = await built.execute({ task: HIGH }, { signal });
		expect(runs.map((cmd) => [...cmd.slice(0, 2), ...cmd.slice(-2)])).toEqual([["omp", "-p", "--", HIGH]]);
		expect(approvals).toEqual(["워커 위임 지시문에 고위험 명령이 있습니다"]);
		expect(out).toBe("결과 요약\n위험 검사: high_risk 승인됨 (git_push_force, git_push_protected)");
	});

	test("a clear task never asks and returns the unchanged output", async () => {
		const { built, runs, approvals } = simpleTool("denied");
		expect(await built.execute({ task: "빌드 상태 요약" }, { signal })).toBe("결과 요약");
		expect(runs).toHaveLength(1);
		expect(approvals).toEqual([]);
	});

	test("a brief past the scan window asks the owner instead of passing silently", async () => {
		const long = `${"빌드 로그 정리해줘\n".repeat(2600)}git reset --hard HEAD`;
		const bytes = new TextEncoder().encode(long).length;
		// The gap the old code passed silently: past the scan window, still inside the task-size cap.
		expect(bytes).toBeGreaterThan(HANDOFF_SCAN_BYTES);
		expect(bytes).toBeLessThan(100_000);
		const refused = simpleTool("denied");
		await expect(refused.built.execute({ task: long }, { signal })).rejects.toThrow(
			"위험 검사에서 막혔습니다(denied): truncated.",
		);
		expect(refused.runs).toEqual([]);
		const approved = simpleTool("approved");
		const out = await approved.built.execute({ task: long }, { signal });
		expect(approved.approvals).toEqual(["워커 위임 지시문이 64KiB를 넘어 끝까지 검사하지 못했습니다"]);
		expect(out).toEndWith("위험 검사: high_risk 승인됨 (truncated)");
	});

	test("omp -p has nobody to answer a dialog: its floors forbid `ask` even for a chat origin", async () => {
		const { built, runs } = simpleTool();
		await built.execute({ task: "빌드 상태 요약" }, { signal });
		const appendix = runs[0]?.[runs[0].indexOf("--append-system-prompt") + 1] ?? "";
		expect(appendix).toContain("never use the `ask` tool");
		expect(appendix).not.toContain("may use the `ask` tool");
	});
});

describe("round 35 F3: dispatch scalar types", () => {
	test("a wrong-typed task is a type error, not 'task is required'", async () => {
		await expect(buildTool().execute({ task: 123 }, { signal })).rejects.toThrow("task must be a string");
	});

	test("a wrong-typed name is a type error, not 'name이 필요합니다'", async () => {
		await expect(
			buildTool({ tasks: headless().tasks }).execute({ mode: "worker", name: 123, task: "x" }, { signal }),
		).rejects.toThrow("name must be a string");
	});

	test("a wrong-typed host is refused instead of falling through to the local branch", async () => {
		const { row, tasks } = headless();
		const tool = buildTool({ tasks });
		// Without the refusal this follows up the local task of that name instead of the remote agent meant.
		await expect(tool.execute({ mode: "worker", name: row.agent, host: 123, task: "x" }, { signal })).rejects.toThrow(
			"host must be a string",
		);
	});

	test("a wrong-typed cwd is refused instead of starting in the host default directory", async () => {
		const tool = buildTool({ dispatchHosts: () => ({ wsl: { ssh: "wsl-ssh", workDir: "/r" } }) });
		await expect(tool.execute({ host: "wsl", name: "w", task: "x", cwd: 123 }, { signal })).rejects.toThrow(
			"cwd must be a string",
		);
	});
});

describe("remote dispatch (host qualifier)", () => {
	const hosts = () => ({ wsl: { ssh: "wsl-ssh", workDir: "/home/dev/work" } });
	const remoteTool = (host: FakeSshHost) => buildTool({ dispatchHosts: hosts, run: host.run });

	test("host=wsl starts the agent over ssh in the host workDir and hands the task over stdin", async () => {
		const host = new FakeSshHost();
		const text = String(
			await remoteTool(host).execute({ host: "wsl", name: "jabbu-refactor-1", task: "복잡한 리팩터링" }, { signal }),
		);
		expect(text).toContain("wsl에서 jabbu-refactor-1 에이전트를 시작했습니다 (cwd /home/dev/work, ssh-omp)");
		expect(host.starts().map((call) => [call.agent, call.stdin])).toEqual([["jabbu-refactor-1", "복잡한 리팩터링"]]);
		expect(host.starts()[0]?.script).toContain("RAW='/home/dev/work'");
		expect(host.argv.every((cmd) => cmd[cmd.indexOf("--") + 1] === "wsl-ssh")).toBe(true);
	});

	test("a task to a name the host already runs is a follow-up prompt, not a second start", async () => {
		const host = new FakeSshHost();
		host.live.add("worker-1");
		const text = String(
			await remoteTool(host).execute({ host: "wsl", name: "worker-1", task: "다음 단계 진행" }, { signal }),
		);
		expect(text).toContain("후속 지시를 wsl/worker-1에 전달했습니다");
		expect(host.prompts().map((call) => [call.agent, call.stdin])).toEqual([["worker-1", "다음 단계 진행"]]);
		expect(host.starts()).toEqual([]);
	});

	test("a host that cannot tell whether the agent exists fails the start, and nothing is started", async () => {
		const host = new FakeSshHost();
		host.failExists = true;
		const text = String(await remoteTool(host).execute({ host: "wsl", name: "w-1", task: "작업" }, { signal }));
		expect(text).toContain("시작 실패");
		expect(host.starts()).toEqual([]);
	});

	test("a failed start is reported as a failed start", async () => {
		const host = new FakeSshHost();
		host.failStart = true;
		const text = String(await remoteTool(host).execute({ host: "wsl", name: "w-1", task: "작업" }, { signal }));
		expect(text).toContain("시작 실패");
		expect(text).toContain("boom");
	});

	test("a failed follow-up is reported and records nothing as delivered", async () => {
		const host = new FakeSshHost();
		host.live.add("w-1");
		host.failPrompt = true;
		const text = String(await remoteTool(host).execute({ host: "wsl", name: "w-1", task: "작업" }, { signal }));
		expect(text).toContain("전달 실패");
		expect(host.starts()).toEqual([]);
	});

	test("round trip: a POSIX shell given the ssh-joined words recovers the original argv", () => {
		const args = [
			"a b",
			"it's",
			"$(x)",
			"`y`",
			"; z",
			"line1\nline2",
			"한글 (괄호)",
			"back\\slash",
			"--cwd",
			"~",
			"~/x",
		];
		const argv = remoteSshArgv("host", "worker-bin", args);
		const remoteWords = argv.slice(argv.indexOf("--") + 2);
		// ssh joins the remote argv with spaces and hands the line to the login shell.
		const proc = Bun.spawnSync(["sh", "-c", `printf '%s\\0' ${remoteWords.join(" ")}`], {
			env: { ...process.env, HOME: "/tmp/round-trip-home" },
		});
		expect(proc.exitCode).toBe(0);
		const got = proc.stdout.toString().split("\0");
		expect(got.pop()).toBe("");
		// The bare `~` after `--cwd` is the one value the remote shell expands.
		const want = ["worker-bin", ...args].map((word, i, all) =>
			word === "~" && all[i - 1] === "--cwd" ? "/tmp/round-trip-home" : word,
		);
		expect(got).toEqual(want);
	});

	test("remoteShellQuote escapes single quotes; remoteSshArgv leaves only a bare --cwd ~ unquoted", () => {
		expect(remoteShellQuote("it's")).toBe("'it'\\''s'");
		expect(remoteSshArgv("wsl", "worker-bin", ["x", "--cwd", "~", "--cwd", "~/x"]).slice(7)).toEqual([
			"'worker-bin'",
			"'x'",
			"'--cwd'",
			"~",
			"'--cwd'",
			"'~/x'",
		]);
		expect(remoteSshArgv("wsl", "worker-bin", ["~"]).slice(7)).toEqual(["'worker-bin'", "'~'"]);
	});
});

describe("worker runtime gating (headless port or dispatchHosts)", () => {
	/** `buildTool` whose runner records every argv. */
	function dispatchTool(over: Partial<DispatchToolDeps> = {}) {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			return exit0("{}");
		};
		return { built: buildTool({ run, ...over }), calls };
	}

	test("no worker runtime: the schema never mentions taskSpec, name or host", () => {
		const { built } = dispatchTool();
		const parameters = JSON.stringify(built.parameters);
		for (const word of ["taskSpec", '"name"', '"host"']) expect(parameters).not.toContain(word);
		expect(built.name).toBe("jabbu_dispatch");
	});

	test("a headless port or a configured host turns the worker arguments on", () => {
		for (const over of [{ tasks: headless().tasks }, { dispatchHosts: () => ({ wsl: { ssh: "wsl" } }) }]) {
			const { built } = dispatchTool(over);
			const parameters = JSON.stringify(built.parameters);
			for (const word of ["taskSpec", '"name"', '"host"']) expect(parameters).toContain(word);
			expect(built.name).toBe("jabbu_dispatch");
		}
	});

	test("no worker runtime: taskSpec, name and host arguments are refused before any process runs", async () => {
		const { built, calls } = dispatchTool({ tasks: {} as NonNullable<DispatchToolDeps["tasks"]> });
		for (const params of [
			{ mode: "worker", name: "x", task: "t" },
			{ taskSpec: { id: "T-1" } },
			{ host: "wsl", task: "t" },
		]) {
			await expect(built.execute(params, { signal })).rejects.toThrow("워커 런타임이 없어 simple만 쓸 수 있습니다");
		}
		expect(calls).toEqual([]);
	});

	test("no worker runtime: simple mode still runs omp -p", async () => {
		const { built, calls } = dispatchTool();
		await built.execute({ task: "빌드 상태 요약" }, { signal });
		expect(calls).toHaveLength(1);
		expect(calls[0]?.[0]).toBe("omp");
	});

	test("dispatchHosts is read at every call: a host added after the tool was built is reachable, a removed one is not", async () => {
		let hosts: Record<string, { ssh: string }> = { wsl: { ssh: "wsl" } };
		const host = new FakeSshHost();
		const built = buildTool({ run: host.run, dispatchHosts: () => hosts });
		await expect(built.execute({ host: "oci", name: "x", task: "t" }, { signal })).rejects.toThrow(
			"알 수 없는 호스트: oci (등록된 호스트: wsl)",
		);
		expect(host.argv).toEqual([]);
		hosts = { wsl: { ssh: "wsl" }, oci: { ssh: "oci-alias" } };
		await built.execute({ host: "oci", name: "x", task: "t" }, { signal });
		expect(host.argv.some((cmd) => cmd.includes("oci-alias"))).toBe(true);
		hosts = { wsl: { ssh: "wsl" } };
		await expect(built.execute({ host: "oci", name: "x", task: "t" }, { signal })).rejects.toThrow(
			"알 수 없는 호스트: oci (등록된 호스트: wsl)",
		);
	});

	test("L-12 a host named like an Object.prototype member is unknown, and nothing runs", async () => {
		const { built, calls } = dispatchTool({ dispatchHosts: () => ({ wsl: { ssh: "wsl" } }) });
		for (const host of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
			await expect(built.execute({ host, name: "x", task: "t" }, { signal })).rejects.toThrow(
				`알 수 없는 호스트: ${host} (등록된 호스트: wsl)`,
			);
		}
		expect(calls).toEqual([]);
	});
});

describe("runOmpPrint argv", () => {
	test("without agentArgs the argv is the hosted print line and the task after `--`", async () => {
		const seen: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			seen.push(inlinePromptFile(cmd));
			return exit0("{}");
		};
		await runOmpPrint({ task: "t", cwd: "/ws", systemPromptAppendix: "F", ompBin: "/bin/omp", run });
		expect(seen).toEqual([[...HOSTED_PRINT, "--append-system-prompt", "F", "--", "t"]]);
	});
});

describe("qa50b lane H: local worker follow-up and pipe-holding children", () => {
	const signal = new AbortController().signal;
	/** A tool over one registered local [TASK] on a fake Mailbox; `live` gives it a headless worker (an origin). */
	function headlessWorker(live: boolean) {
		const mailbox = fakeMailbox();
		const { row, tasks } = localTask("headless", mailbox.port);
		if (live) mailbox.origins.add(taskOriginKey(row.agent));
		const runs: string[][] = [];
		const built = buildTool({
			tasks,
			run: async (cmd) => {
				runs.push(cmd);
				return exit0("{}");
			},
		});
		return { built, mailbox, row, runs };
	}

	test("H-3 a name the headless worker already runs gets the task as a follow-up", async () => {
		const { built, mailbox, row, runs } = headlessWorker(true);
		const text = String(await built.execute({ mode: "worker", name: row.agent, task: "다음 단계 진행" }, { signal }));
		expect(text).toContain(`후속 지시를 ${row.agent}에 전달했습니다`);
		expect(mailbox.calls.routed.map((record) => [record.originKey, record.text])).toEqual([
			[taskOriginKey(row.agent), "다음 단계 진행"],
		]);
		expect(runs).toEqual([]);
	});

	test("H-3 a registered name whose worker is gone is refused with the resume hint, nothing is routed", async () => {
		const { built, mailbox, row } = headlessWorker(false);
		await expect(built.execute({ mode: "worker", name: row.agent, task: "진행" }, { signal })).rejects.toThrow(
			"워커가 없습니다",
		);
		expect(mailbox.calls.routed).toEqual([]);
	});

	test("H-3 a local name with no [TASK] row (any shape) or a malformed one is refused before anything runs", async () => {
		for (const [name, message] of [
			["worker-1", "등록된 로컬 작업이 아닙니다"],
			["t-20261112-01", "등록된 로컬 작업이 아닙니다"],
			["Bad Name", "name은 소문자"],
		] as const) {
			const { built, mailbox, runs } = headlessWorker(true);
			await expect(
				built.execute(
					{ mode: "worker", name: name === "t-20261112-01" ? "t-20261112-09" : name, task: "시작" },
					{ signal },
				),
			).rejects.toThrow(message);
			expect(mailbox.calls.routed).toEqual([]);
			expect(runs).toEqual([]);
		}
	});

	test("H-4 a child that leaves a setsid grandchild holding stdout still ends at the timeout", async () => {
		// The limit runs from the spawn, so a round whose limit passed before the grandchild started proves nothing:
		// a round counts once the grandchild had recorded its pid and still held stdout when the run returned, and a
		// round that does not count is run again with twice the limit.
		for (let timeoutMs = 50; timeoutMs <= 1_600; timeoutMs *= 2) {
			const dir = mkdtempSync(join(tmpdir(), "jabbu-setsid-"));
			let grandchild: number | undefined;
			try {
				const startedAt = Date.now();
				const result = await within(
					realProcessRunner(["sh", "-c", "setsid sleep 30 & echo $! > pid.tmp && mv pid.tmp pid"], {
						cwd: dir,
						timeoutMs,
					}),
					timeoutMs + 2_000,
					"the timed-out run returning",
				);
				expect(result.timedOut).toBe(true);
				expect(Date.now() - startedAt).toBeLessThan(timeoutMs + 2_000);
				if (existsSync(join(dir, "pid"))) grandchild = Number(readFileSync(join(dir, "pid"), "utf8").trim());
				if (grandchild !== undefined && alive(grandchild)) return;
			} finally {
				// The setsid grandchild is in its own session: the runner cannot kill it, so the test does (its own pid).
				if (grandchild !== undefined && grandchild > 0 && alive(grandchild)) process.kill(grandchild, "SIGKILL");
				rmSync(dir, { recursive: true, force: true });
			}
		}
		throw new Error("the setsid grandchild never started before the limit");
	});
});

describe("worker prompts kept for the dashboard (table herdr_prompts)", () => {
	const signal = new AbortController().signal;
	const TOKEN = ["xox" + "b", "TEST", "0", "fakefake"].join("-");
	/**
	 * A tool whose prompts go into a real store: the local task has a live headless worker (`localLive`), host `wsl` is
	 * a fake ssh-omp host running the agents in `remoteLive`; `promptFails` makes both refuse prompts.
	 */
	function recorded(options: { localLive?: boolean; remoteLive?: string[]; promptFails?: boolean } = {}) {
		const mailbox = fakeMailbox();
		const { row: task, tasks } = localTask("headless", mailbox.port);
		if (options.localLive !== false) mailbox.origins.add(taskOriginKey(task.agent));
		if (options.promptFails === true) mailbox.calls.failRoute = new Error("waiting on approval");
		const wsl = new FakeSshHost();
		for (const name of options.remoteLive ?? []) wsl.live.add(name);
		wsl.failPrompt = options.promptFails === true;
		const dir = mkdtempSync(join(tmpdir(), "jabbu-worker-prompts-"));
		const path = join(dir, "jabbu.db");
		const store = openStore({ timezone: "Asia/Seoul", path, clock: { now: () => 1_000 }, redact: (text) => text });
		const built = buildDispatchTool({
			originKey: "discord/dm/200000000000000001",
			ompExecutable: "omp",
			homeDir: dir,
			workspaceDir: dir,
			dispatchHosts: () => ({ wsl: { ssh: "wsl" } }),
			tasks,
			log: { info() {}, warn() {} },
			run: wsl.run,
			recordPrompt: (input) => store.recordWorkerPrompt(input),
		});
		const rows = () => {
			const db = new Database(path, { readonly: true });
			try {
				return db
					.query("SELECT host, agent, kind, preview, origin_key AS originKey FROM herdr_prompts ORDER BY id")
					.all();
			} finally {
				db.close();
			}
		};
		const done = (): void => {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		};
		return { built, rows, done, agent: task.agent };
	}

	test("AC-4: a local follow-up keeps a masked followup row; a failed one keeps none", async () => {
		const ok = recorded();
		await ok.built.execute({ mode: "worker", name: ok.agent, task: `토큰 ${TOKEN} 로 다음 단계 진행` }, { signal });
		const [row] = ok.rows() as Array<{ preview: string }>;
		expect(ok.rows()).toEqual([
			{
				host: "",
				agent: ok.agent,
				kind: "followup",
				preview: row?.preview ?? "",
				originKey: "discord/dm/200000000000000001",
			},
		]);
		expect(row?.preview).toContain("다음 단계 진행");
		expect(row?.preview).not.toContain(TOKEN);
		ok.done();

		const failed = recorded({ promptFails: true });
		expect(
			String(await failed.built.execute({ mode: "worker", name: failed.agent, task: "진행" }, { signal })),
		).toContain("전달 실패");
		expect(failed.rows()).toEqual([]);
		failed.done();
	});

	test("AC-5: a remote new start and a remote follow-up are kept under the host", async () => {
		const start = recorded();
		expect(
			String(await start.built.execute({ host: "wsl", name: "remote-1", task: "원격 시작" }, { signal })),
		).toContain("에이전트를 시작했습니다");
		expect(start.rows()).toEqual([
			{
				host: "wsl",
				agent: "remote-1",
				kind: "start",
				preview: "원격 시작",
				originKey: "discord/dm/200000000000000001",
			},
		]);
		start.done();

		const follow = recorded({ remoteLive: ["remote-1"] });
		await follow.built.execute({ host: "wsl", name: "remote-1", task: "원격 후속" }, { signal });
		expect(follow.rows()).toEqual([
			{
				host: "wsl",
				agent: "remote-1",
				kind: "followup",
				preview: "원격 후속",
				originKey: "discord/dm/200000000000000001",
			},
		]);
		follow.done();
	});
	test("AC-6: past 20 rows an agent keeps its newest 20; rows past 30 days go; a throwing recorder changes nothing", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-worker-prompts-"));
		let now = 1_000;
		const store = openStore({
			timezone: "Asia/Seoul",
			path: join(dir, "jabbu.db"),
			clock: { now: () => now },
			redact: (text) => text,
		});
		for (let index = 1; index <= 21; index += 1) {
			store.recordWorkerPrompt({ host: null, agent: "a", kind: "followup", text: `지시 ${index}`, originKey: null });
		}
		store.recordWorkerPrompt({ host: null, agent: "b", kind: "start", text: "b 시작", originKey: null });
		const db = new Database(join(dir, "jabbu.db"), { readonly: true });
		const previews = (agent: string) =>
			(
				db.query("SELECT preview FROM herdr_prompts WHERE agent = ? ORDER BY id").all(agent) as Array<{
					preview: string;
				}>
			).map((row) => row.preview);
		expect(previews("a")).toHaveLength(20);
		expect(previews("a")[0]).toBe("지시 2");
		expect(previews("b")).toEqual(["b 시작"]);
		now += 31 * 24 * 60 * 60_000;
		store.recordWorkerPrompt({ host: null, agent: "c", kind: "start", text: "c 시작", originKey: null });
		expect([previews("a"), previews("b"), previews("c")]).toEqual([[], [], ["c 시작"]]);
		db.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });

		const warned: string[] = [];
		const mailbox = fakeMailbox();
		const held = localTask("headless", mailbox.port);
		mailbox.origins.add(taskOriginKey(held.row.agent));
		const built = buildDispatchTool({
			originKey: "discord/dm/200000000000000001",
			ompExecutable: "omp",
			homeDir: "/h",
			workspaceDir: "/h/workspace",
			tasks: held.tasks,
			log: { info() {}, warn: (event) => warned.push(event) },
			recordPrompt: () => {
				throw new Error("disk full");
			},
		});
		expect(String(await built.execute({ mode: "worker", name: held.row.agent, task: "진행" }, { signal }))).toContain(
			`후속 지시를 ${held.row.agent}에 전달했습니다`,
		);
		expect(warned).toEqual(["worker_prompt_record_failed"]);
	});
});

describe("long-work route sentence lives in one tool description", () => {
	test("jabbu_dispatch carries LONG_WORK_ROUTE and jabbu_work_start does not", () => {
		const dispatch = buildDispatchTool({
			originKey: "discord/dm/200000000000000001",
			ompExecutable: "omp",
			homeDir: "/h",
			workspaceDir: "/h/workspace",
			tasks: headless().tasks,
			log: { info() {}, warn() {} },
			run: async () => ({ code: 0, stdout: "{}", timedOut: false }),
		});
		const lane = buildWorkStartTool({} as Parameters<typeof buildWorkStartTool>[0], "1", "discord/dm/1");
		expect(dispatch.description).toContain(LONG_WORK_ROUTE);
		expect(lane.description).not.toContain(LONG_WORK_ROUTE);
	});
});

describe("dispatch-qa-j", () => {
	const AKIA = `AKIA${"QWERTYUIOPASDFGH"}`;
	const SIGNAL = { signal: new AbortController().signal };

	function toolWith(run: ProcessRunner, extra: Partial<DispatchToolDeps> = {}) {
		return buildDispatchTool({
			originKey: "discord/dm/200000000000000001",
			ompExecutable: "omp",
			homeDir: "/h",
			workspaceDir: "/h/workspace",
			log: { info() {}, warn() {} },
			run,
			...extra,
		});
	}

	describe("dispatch tool (qa-j)", () => {
		// qa-j n48/n108: a task node or the kernel cannot take as one argument is refused before any spawn.
		test("a task with a NUL byte or over the argv limit is refused before a process starts", async () => {
			const runs: string[][] = [];
			const tool = toolWith(async (cmd) => {
				runs.push(cmd);
				return { code: 0, stdout: "ok", timedOut: false };
			});
			await expect(tool.execute({ task: "a\0b" }, SIGNAL)).rejects.toThrow("제어문자");
			await expect(tool.execute({ task: "한".repeat(40_000) }, SIGNAL)).rejects.toThrow("너무 깁니다");
			expect(runs).toEqual([]);
		});

		// qa-j n48/n108: whatever still reaches the spawn boundary comes back as a failed run, not a thrown error.
		test("the real runner reports a spawn that throws synchronously as a failed run", async () => {
			const nul = await realProcessRunner(["/bin/echo", "a\0b"], { cwd: "/tmp" });
			expect(nul.code).toBeNull();
			expect(nul.stdout.startsWith("spawn failed:")).toBe(true);
			const huge = await realProcessRunner(["/bin/echo", "x".repeat(140_000)], { cwd: "/tmp" });
			expect(huge.code).toBeNull();
			expect(huge.stdout.startsWith("spawn failed:")).toBe(true);
		});

		test("the real runner flags output past the cap as truncated, and only that output", async () => {
			const big = await realProcessRunner(["sh", "-c", "head -c 200000 /dev/zero | tr '\\0' 'x'"], {
				cwd: "/tmp",
				stdoutCap: 1_000,
			});
			expect(big.code).toBe(0);
			expect(big.truncated).toBe(true);
			const small = await realProcessRunner(["/bin/echo", "ok"], { cwd: "/tmp", stdoutCap: 1_000 });
			expect(small.code).toBe(0);
			expect(small.truncated).toBeUndefined();
		});

		// One read larger than the cap (a pipe can hand it over whole) is still past the cap: flagged and cut to the cap.
		test("output past the cap in a single read is flagged as truncated and cut to the cap", async () => {
			const one = await realProcessRunner(["sh", "-c", "printf %s xxxxxxxxxxxxxxxxxxxx"], {
				cwd: "/tmp",
				stdoutCap: 5,
			});
			expect(one.code).toBe(0);
			expect(one.truncated).toBe(true);
			expect(one.stdout).toBe("xxxxx");
		});

		// qa-j n49/n109: a worker failure string is masked like a success.
		test("a worker read failure message is redacted", async () => {
			const host = new FakeSshHost();
			host.failRead = `boom ${AKIA}`;
			const tool = toolWith(host.run, { dispatchHosts: () => ({ wsl: { ssh: "wsl" } }) });
			const text = String(await tool.execute({ host: "wsl", name: "w" }, SIGNAL));
			expect(text).toContain("읽기 실패");
			expect(text).not.toContain(AKIA);
		});

		// qa-j n110: name without mode must not fall into `omp -p` and lose the name.
		test("with a worker runtime, a name without mode goes to the worker; mode simple with a name is refused", async () => {
			const runs: string[][] = [];
			const mailbox = fakeMailbox();
			const { row, tasks } = localTask("headless", mailbox.port);
			mailbox.origins.add(taskOriginKey(row.agent));
			const tool = toolWith(
				async (cmd) => {
					runs.push(cmd);
					return exit0("{}");
				},
				{ tasks },
			);
			await tool.execute({ name: row.agent, task: "빌드 상태 요약" }, SIGNAL);
			expect(mailbox.calls.routed.map((record) => record.text)).toEqual(["빌드 상태 요약"]);
			expect(runs).toEqual([]);
			await expect(tool.execute({ mode: "simple", name: "w", task: "x" }, SIGNAL)).rejects.toThrow("simple 모드");
		});

		// round 16 (dispatch F2): taskSpec is a worker argument, so mode=simple with one is refused instead of
		// silently starting/resuming a worker while claiming a one-shot print; nothing runs.
		test("mode simple with a taskSpec is refused", async () => {
			const runs: string[][] = [];
			const { tasks } = headless();
			const tool = toolWith(
				async (cmd) => {
					runs.push(cmd);
					return { code: 0, stdout: "{}", timedOut: false };
				},
				{ tasks },
			);
			await expect(
				tool.execute({ mode: "simple", taskSpec: { id: "T-20261112-99" }, task: "hi" }, SIGNAL),
			).rejects.toThrow("simple 모드");
			expect(runs).toEqual([]);
		});

		// round 35 F2: host is a worker argument too, so mode=simple with one is refused instead of silently
		// running a remote worker dispatch (or, with no task, a remote read) while claiming a one-shot print.
		test("mode simple with a host is refused", async () => {
			const runs: string[][] = [];
			const { tasks } = headless();
			const tool = toolWith(
				async (cmd) => {
					runs.push(cmd);
					return { code: 0, stdout: "{}", timedOut: false };
				},
				{ tasks },
			);
			await expect(tool.execute({ mode: "simple", host: "wsl", name: "w", task: "x" }, SIGNAL)).rejects.toThrow(
				"simple 모드",
			);
			// Host alone, no task: without the refusal this became a remote read instead of a one-shot run.
			await expect(tool.execute({ mode: "simple", host: "wsl" }, SIGNAL)).rejects.toThrow("simple 모드");
			expect(runs).toEqual([]);
		});

		// round 16 (dispatch F3): a cwd on a taskSpec resume was silently ignored (the local worker dir comes from
		// the registered row), so it is refused like name; nothing runs.
		test("a taskSpec resume with a cwd is refused", async () => {
			const runs: string[][] = [];
			const { row, tasks } = headless();
			const tool = toolWith(
				async (cmd) => {
					runs.push(cmd);
					return { code: 0, stdout: "{}", timedOut: false };
				},
				{ tasks },
			);
			await expect(
				tool.execute({ taskSpec: { id: row.taskId }, cwd: "/tmp/elsewhere", task: "hi" }, SIGNAL),
			).rejects.toThrow("taskSpec에는");
			expect(runs).toEqual([]);
		});

		// round 16 (dispatch F4): the TASKID check is case-insensitive but the ledger lookup is not, so an
		// uppercase TASKID name passed validation and then missed the row.
		test("an uppercase TASKID name reads the registered row", async () => {
			const { row, tasks } = headless();
			const tool = toolWith(async () => ({ code: 0, stdout: "out", timedOut: false }), { tasks });
			const text = await tool.execute({ mode: "worker", name: row.agent.toUpperCase() }, SIGNAL);
			expect(text).toContain(`▸ ${row.agent} 최근 출력:`);
		});

		// qa-j n111: a failed `omp -p` does not read as a finished run.
		test("simple mode marks a non-zero exit in the result", async () => {
			const tool = toolWith(async () => ({ code: 2, stdout: "partial answer", timedOut: false }));
			const text = await tool.execute({ task: "빌드 상태 요약" }, SIGNAL);
			expect(text).toContain("partial answer");
			expect(text).toContain("[실패: omp -p exit 2");
			const ok = await toolWith(async () => ({ code: 0, stdout: "fine", timedOut: false })).execute(
				{ task: "x" },
				SIGNAL,
			);
			expect(ok).toBe("fine");
		});

		// round 16 (dispatch F5): a failed `omp -p` run dropped the stderr reason (quota 429 reads as a bare exit
		// code); the failure line carries it now, while a bare failure or a timeout gains no reason line.
		test("simple mode keeps the stderr reason on a failed run", async () => {
			const tool = toolWith(async () => ({
				code: 2,
				stdout: "partial answer",
				stderr: `{"error":{"code":"provider_quota","message":"429"}}`,
				timedOut: false,
			}));
			const text = await tool.execute({ task: "빌드 상태 요약" }, SIGNAL);
			expect(text).toContain("[실패: omp -p exit 2");
			expect(text).toContain("provider_quota");
			expect(text).toContain("429");
			const bare = await toolWith(async () => ({ code: 2, stdout: "partial answer", timedOut: false })).execute(
				{ task: "x" },
				SIGNAL,
			);
			expect(bare).toContain("[실패: omp -p exit 2");
			expect(bare).not.toContain("사유:");
			const timedOut = await toolWith(async () => ({
				code: null,
				stdout: "partial",
				stderr: "boom",
				timedOut: true,
			})).execute({ task: "x" }, SIGNAL);
			expect(timedOut).toContain("시간 초과로 중단됨");
			expect(timedOut).not.toContain("사유:");
		});
	});
});

describe("dispatch-qa-i-low", () => {
	const HIGH = "git push --force origin main 로 맞춰";
	const AKIA = `AKIA${"QWERTYUIOPASDFGH"}`;

	describe("dispatch tool (qa-i low)", () => {
		// qa n51: a freeze that starts while the owner card waits must refuse the approved handoff.
		test("a freeze that starts during the approval card refuses the delegation", async () => {
			const runs: string[][] = [];
			let frozen: { reason: string } | undefined;
			const tool = buildDispatchTool({
				originKey: "discord/dm/200000000000000001",
				ompExecutable: "omp",
				homeDir: "/h",
				workspaceDir: "/h/workspace",
				log: { info() {}, warn() {} },
				frozen: () => frozen as never,
				run: async (cmd) => {
					runs.push(cmd);
					return { code: 0, stdout: "ok", timedOut: false };
				},
				approve: async () => {
					frozen = { reason: "test" };
					return "approved";
				},
			});
			await expect(tool.execute({ task: HIGH }, { signal: new AbortController().signal })).rejects.toThrow();
			expect(runs).toEqual([]);
		});

		// qa n115 and n111: the `omp -p` child gets the caller's signal and floors without tools it does not have.
		test("simple mode passes the abort signal and a prompt without host tools", async () => {
			let seenSignal: AbortSignal | undefined;
			let cmdSeen: string[] = [];
			const tool = buildDispatchTool({
				originKey: "discord/dm/200000000000000001",
				ompExecutable: "omp",
				homeDir: "/h",
				workspaceDir: "/h/workspace",
				log: { info() {}, warn() {} },
				run: async (cmd, opts) => {
					cmdSeen = inlinePromptFile(cmd);
					seenSignal = opts.signal;
					return { code: 0, stdout: "ok", timedOut: false };
				},
			});
			const controller = new AbortController();
			await tool.execute({ task: "빌드 상태 요약" }, { signal: controller.signal });
			expect(seenSignal).toBe(controller.signal);
			const appendix = cmdSeen[cmdSeen.indexOf("--append-system-prompt") + 1] ?? "";
			expect(appendix).toContain("never use the `ask` tool");
			expect(appendix).not.toContain("discord_send_file");
			expect(appendix).not.toContain("jabbu_request_approval(");
		});

		test("buildFloorsPrompt with hostTools false has no tool lines", () => {
			const text = buildFloorsPrompt("/tmp/h/secrets", undefined, false, false, {}, false);
			expect(text).not.toContain("discord_send_file");
			expect(text).not.toContain("jabbu_request_approval(");
			expect(buildFloorsPrompt("/tmp/h/secrets")).toContain("discord_send_file");
		});

		test("a Discord lane session gets Discord ask wording and its upload tool", () => {
			const text = buildFloorsPrompt("/tmp/h/secrets", "jabbu/work/my-lane", true, false, {
				lanePlatform: "discord",
				laneCwd: "/repo",
			});
			expect(text).toContain("디스코드 세션이다");
			expect(text).toContain("discord_send_file");
		});
	});

	describe("omp child output and env (qa-i low)", () => {
		// qa n117: a key straddling the cap must be masked before the cut.
		test("runOmpPrint masks a secret that straddles the output cap", async () => {
			const stdout = `${"x".repeat(7_984)} ${AKIA} ${"y".repeat(100)}`;
			const run: ProcessRunner = async () => ({ code: 0, stdout, timedOut: false });
			const result = await runOmpPrint({ task: "t", cwd: "/", systemPromptAppendix: "", ompBin: "omp", run });
			expect(result.output).not.toContain("AKIAQ");
		});

		// qa n114: a worker host call gets the cleaned child env like every other child.
		test("a worker host call runs without SLACK_*, JABBU_* and GIT_* from the daemon env", async () => {
			const keys = ["SLACK_BOT_TOKEN", "JABBU_HOME", "GIT_DIR"];
			for (const key of keys) process.env[key] = "xoxb-TEST-0";
			const host = new FakeSshHost();
			try {
				await buildTool({ dispatchHosts: () => ({ wsl: { ssh: "wsl" } }), run: host.run }).execute(
					{ host: "wsl", name: "a" },
					{ signal },
				);
			} finally {
				for (const key of keys) delete process.env[key];
			}
			expect(host.envs.length).toBeGreaterThan(0);
			for (const env of host.envs) for (const key of keys) expect(env?.[key]).toBeUndefined();
		});
	});

	describe("injected owner doc with leading blanks (qa-i low)", () => {
		let dir: string;
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "qa-i-low-"));
		});
		afterEach(() => rmSync(dir, { recursive: true, force: true }));

		// qa n50: blanks before the text must not eat the read window.
		test("a persona.md with 8000 leading blanks still injects its capped text", () => {
			const body = "가".repeat(3_000);
			const plain = join(dir, "plain.md");
			const blanks = join(dir, "blanks.md");
			writeFileSync(plain, body);
			writeFileSync(blanks, `${" ".repeat(8_000)}${body}`);
			const a = floorsSystemPrompt("/s/secrets", "discord/dm/200000000000000001", { persona: plain });
			const b = floorsSystemPrompt("/s/secrets", "discord/dm/200000000000000001", { persona: blanks });
			expect(b).toBe(a);
		});
	});
});
