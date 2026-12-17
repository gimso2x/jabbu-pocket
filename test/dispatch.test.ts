import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { remoteSshArgv } from "../src/core/remote-shell";
import { herdrFailure } from "../src/dispatch/herdr-output";
import {
	dispatchEnv,
	HERDR_LIST_STDOUT_CAP,
	herdrAgentExists,
	herdrAgentStatus,
	herdrCloseTaskAgent,
	herdrInterruptAgent,
	herdrPromptExisting,
	herdrReadAgent,
	herdrRemoteStart,
	herdrStartAgent,
	realProcessRunner,
	remoteShellQuote,
	runOmpPrint,
	setLocalHerdrBin,
} from "../src/dispatch/omp";
import { buildDispatchTool, type DispatchToolDeps, LONG_WORK_ROUTE } from "../src/dispatch/tool";
import { buildWorkStartTool } from "../src/lanes/tools";
import { hostedOmpOverlayPath } from "../src/omp/hosted-overlay";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import type { ApprovalResult } from "../src/safety/approval";
import { HANDOFF_SCAN_BYTES } from "../src/safety/handoff-risk";
import { buildFloorsPrompt, floorsSystemPrompt } from "../src/safety/prompt";
import { openStore } from "../src/store/db";
import { localTask } from "./helpers/local-task";
import { aliveNotZombie as alive } from "./helpers/process-wait";
import { inlinePromptFile } from "./helpers/prompt-file";
import { within } from "./helpers/within";

/** What every non-isolated `omp -p` now starts with: the binary, then the hosted overlay ahead of the owner's. */
const HOSTED_PRINT = ["/bin/omp", "-p", "--no-session", "--config", hostedOmpOverlayPath()];

function runner(routes: Array<{ match: (cmd: string[]) => boolean; respond: (cmd: string[]) => RunProcessResult }>) {
	return async (cmd: string[]): Promise<RunProcessResult> => {
		const hit = routes.find((route) => route.match(cmd));
		if (hit === undefined) throw new Error(`unexpected command: ${cmd.join(" ")}`);
		return hit.respond(cmd);
	};
}

/** A herdr (or omp) call that exits 0 printing `stdout`. */
const exit0 = (stdout: string): RunProcessResult => ({ code: 0, stdout, timedOut: false });
/** A herdr call that exits 0 printing `{ result }` as JSON. */
const resultJson = (result: unknown): RunProcessResult => exit0(JSON.stringify({ result }));
/** A herdr call that exits 1 with herdr's structured error `code` (its message is the code too). */
const herdrError = (code: string): RunProcessResult => ({
	code: 1,
	stdout: "",
	stderr: JSON.stringify({ error: { code, message: code } }),
	timedOut: false,
});
const BOOM: RunProcessResult = { code: 1, stdout: "", stderr: "boom", timedOut: false };
const CLOSE_BOOM: RunProcessResult = { code: 1, stdout: "", stderr: "close-boom", timedOut: false };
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

type RemoteStartInput = Parameters<typeof herdrRemoteStart>[0];
/** `herdrRemoteStart` on `wsl` through `options`; `input` overrides the start of `jabbu-x-1` (task `t`) in `/home/dev/work`. */
const remoteStart = (options: RemoteStartInput["options"], input: Partial<RemoteStartInput> = {}) =>
	herdrRemoteStart({ sshTarget: "wsl", name: "jabbu-x-1", task: "t", cwd: "/home/dev/work", ...input, options });

/** Answers to herdr calls keyed by their `<group> <verb>` words, e.g. `agent prompt`. */
type HerdrSteps = Record<string, RunProcessResult>;
const OWNERS = { workspace_id: "WS-OWNERS", label: "jabbu-owners" };
const NEW_WORKSPACE = { workspace: { workspace_id: "WS-NEW" }, tab: { tab_id: "T-NEW" }, root_pane: { pane_id: "P1" } };
const MINE_TAB = { tab: { tab_id: "T-MINE" }, root_pane: { pane_id: "P2" } };

/**
 * `t-2` (task `지시`) started in `/r` on `wsl`, each herdr call answered from `steps` by its words with the ssh quoting
 * removed: an empty agent list and `{ result: {} }` by default. Returns the result and the close calls.
 */
async function remoteSteps(steps: HerdrSteps, input: Partial<RemoteStartInput> = {}) {
	const words: string[][] = [];
	const answers: HerdrSteps = { "agent list": resultJson({ agents: [] }), ...steps };
	const run: ProcessRunner = async (cmd) => {
		const args = cmd.slice(cmd.indexOf("--") + 3).map((word) => word.slice(1, -1));
		words.push(args);
		return answers[`${args[0]} ${args[1]}`] ?? resultJson({});
	};
	const result = await remoteStart({ run }, { name: "t-2", task: "지시", cwd: "/r", ...input });
	return { result, closes: words.filter((args) => args[1] === "close") };
}

/**
 * `t-1` (task `지시`) started locally in `/ws`, each herdr call answered from `steps` by its `<group> <verb>`: a
 * W7/T7/P7 workspace create and `{}` by default. Returns the result, every argv and the close calls.
 */
async function localSteps(steps: HerdrSteps, closeOnPromptFailure?: boolean) {
	const calls: string[][] = [];
	const created = { workspace: { workspace_id: "W7" }, tab: { tab_id: "T7" }, root_pane: { pane_id: "P7" } };
	const answers: HerdrSteps = { "workspace create": resultJson(created), ...steps };
	const run: ProcessRunner = async (cmd) => {
		calls.push(cmd);
		return answers[`${cmd[1]} ${cmd[2]}`] ?? exit0("{}");
	};
	const extra = closeOnPromptFailure === undefined ? {} : { closeOnPromptFailure };
	const result = await herdrStartAgent({ name: "t-1", task: "지시", cwd: "/ws", ...extra, options: { run } });
	return { result, calls, closes: calls.filter((cmd) => cmd[2] === "close") };
}

/** Resolves once `dir/name` exists (watched, not polled). */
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
		expect(approvals).toEqual(["herdr 위임 지시문에 고위험 명령이 있습니다"]);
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
		expect(approved.approvals).toEqual(["herdr 위임 지시문이 64KiB를 넘어 끝까지 검사하지 못했습니다"]);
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
			buildTool({ herdr: {} }).execute({ mode: "worker", name: 123, task: "x" }, { signal }),
		).rejects.toThrow("name must be a string");
	});

	test("a wrong-typed host is refused instead of falling through to the local branch", async () => {
		const { row, tasks } = localTask();
		const run: ProcessRunner = async (cmd) =>
			cmd[1] === "agent" && cmd[2] === "list" ? resultJson({ agents: [{ name: row.agent }] }) : exit0("{}");
		const tool = buildTool({ herdr: {}, tasks, run });
		// Without the refusal this follows up the local task of that name instead of the remote agent meant.
		await expect(tool.execute({ mode: "worker", name: row.agent, host: 123, task: "x" }, { signal })).rejects.toThrow(
			"host must be a string",
		);
	});

	test("a wrong-typed cwd is refused instead of starting in the host default directory", async () => {
		const tool = buildTool({ herdr: {}, dispatchHosts: () => ({ wsl: { ssh: "wsl-ssh", workDir: "/r" } }) });
		await expect(tool.execute({ host: "wsl", name: "w", task: "x", cwd: 123 }, { signal })).rejects.toThrow(
			"cwd must be a string",
		);
	});
});

describe("remote dispatch (host qualifier)", () => {
	const log: string[] = [];
	const remoteRun: ProcessRunner = async (cmd) => {
		log.push(cmd.join(" "));
		// workspace create / tab create / agent start / agent prompt all answer with ok JSON.
		return resultJson({ workspace: { workspace_id: "WS1" }, tab: { tab_id: "T1" }, root_pane: { pane_id: "PN1" } });
	};

	test("host=wsl runs the whole herdr chain over ssh with the host workDir", async () => {
		const result = await remoteStart({ run: remoteRun }, { name: "jabbu-refactor-1", task: "복잡한 리팩터링" });
		expect(result.ok).toBe(true);
		const ssh = "ssh -o BatchMode=yes -o ConnectTimeout=8 -- wsl";
		expect(log.some((line) => line.startsWith(`${ssh} 'herdr' 'agent' 'list'`))).toBe(true);
		expect(log.some((line) => line.includes("'workspace' 'create'") && line.includes("'--cwd' '/home/dev/work'"))).toBe(
			true,
		);
		expect(log.some((line) => line.startsWith(`${ssh} 'herdr' 'agent' 'start'`))).toBe(true);
		expect(log.some((line) => line.includes("'agent' 'prompt'") && line.includes("'복잡한 리팩터링'"))).toBe(true);
	});

	test("an agent list that is not JSON is an error, not an empty list (no name-check bypass)", async () => {
		const run: ProcessRunner = async (cmd) =>
			cmd.includes("'agent'") && cmd.includes("'list'")
				? exit0("herdr 0.9.5 (warning: update available)\n")
				: remoteRun(cmd, {});
		expect(await remoteStart({ run })).toEqual({ ok: false, error: "agent list output is not JSON" });
	});

	test("an agent list whose agents is not an array is an error, and nothing is started (r46 F1)", async () => {
		const seen: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			seen.push(cmd);
			if (cmd.includes("'agent'") && cmd.includes("'list'")) return resultJson({ agents: "degraded" });
			return remoteRun(cmd, {});
		};
		expect(await remoteStart({ run })).toEqual({ ok: false, error: "agent list output has no agents" });
		expect(seen.some((cmd) => cmd.includes("'start'") || cmd.includes("'create'"))).toBe(false);
	});

	test("a workspace list that is not JSON is an error, not a fresh owners workspace", async () => {
		const run: ProcessRunner = async (cmd) =>
			cmd.includes("'workspace'") && cmd.includes("'list'")
				? exit0("herdr 0.9.5 (warning: update available)\n")
				: remoteRun(cmd, {});
		expect(await remoteStart({ run })).toEqual({ ok: false, error: "workspace list output is not JSON" });
	});

	test("every remote herdr word is single-quoted so ssh delivers it verbatim", async () => {
		const seen: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			seen.push(cmd);
			return remoteRun(cmd, {});
		};
		const task = "a b it's $(x) (괄호) `y`; z\nw";
		await herdrRemoteStart({ sshTarget: "wsl", name: "jabbu-q-1", task, cwd: "~/x", options: { run } });
		const prompt = seen.find((cmd) => cmd.includes("'prompt'"));
		expect(prompt).toEqual([
			"ssh",
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=8",
			"--",
			"wsl",
			"'herdr'",
			"'agent'",
			"'prompt'",
			"'jabbu-q-1'",
			`'a b it'\\''s $(x) (괄호) \`y\`; z\nw'`,
			"'--wait'",
			"'--until'",
			"'working'",
			"'--until'",
			"'blocked'",
			"'--timeout'",
			"'15000'",
		]);
		const create = seen.find((cmd) => cmd.includes("'create'"));
		expect(create?.slice(create.indexOf("'--cwd'"), create.indexOf("'--cwd'") + 2)).toEqual(["'--cwd'", "'~/x'"]);
	});

	test("the host herdrBin is used for every remote herdr call (non-login ssh PATH lacks ~/.local/bin)", async () => {
		const seen: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			seen.push(cmd);
			return remoteRun(cmd, {});
		};
		const herdrBin = "/home/dev/.local/bin/herdr";
		const result = await remoteStart({ run, herdrBin }, { name: "jabbu-b-1", cwd: "~" });
		expect(result.ok).toBe(true);
		expect(seen.length).toBeGreaterThan(0);
		expect(seen.every((cmd) => cmd[cmd.indexOf("--") + 2] === `'${herdrBin}'`)).toBe(true);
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
		const argv = remoteSshArgv("host", "herdr", args);
		const remoteWords = argv.slice(argv.indexOf("--") + 2);
		// ssh joins the remote argv with spaces and hands the line to the login shell.
		const proc = Bun.spawnSync(["sh", "-c", `printf '%s\\0' ${remoteWords.join(" ")}`], {
			env: { ...process.env, HOME: "/tmp/round-trip-home" },
		});
		expect(proc.exitCode).toBe(0);
		const got = proc.stdout.toString().split("\0");
		expect(got.pop()).toBe("");
		// The bare `~` after `--cwd` is the one value the remote shell expands.
		const want = ["herdr", ...args].map((word, i, all) =>
			word === "~" && all[i - 1] === "--cwd" ? "/tmp/round-trip-home" : word,
		);
		expect(got).toEqual(want);
	});

	test("remoteShellQuote escapes single quotes; remoteSshArgv leaves only a bare --cwd ~ unquoted", () => {
		expect(remoteShellQuote("it's")).toBe("'it'\\''s'");
		expect(remoteSshArgv("wsl", "herdr", ["x", "--cwd", "~", "--cwd", "~/x"]).slice(7)).toEqual([
			"'herdr'",
			"'x'",
			"'--cwd'",
			"~",
			"'--cwd'",
			"'~/x'",
		]);
		expect(remoteSshArgv("wsl", "herdr", ["~"]).slice(7)).toEqual(["'herdr'", "'~'"]);
	});
});

describe("herdr dispatch", () => {
	test("start creates a workspace, starts kind=omp, and delivers the prompt", async () => {
		const commands: string[] = [];
		const run = runner([
			{
				match: (cmd) => cmd[1] === "workspace" && cmd[2] === "create",
				respond: () => resultJson({ root_pane: { pane_id: "P1" } }),
			},
			{
				match: (cmd) => cmd[1] === "agent" && cmd[2] === "start",
				respond: (cmd) => {
					commands.push(`start:${cmd[3]}:${cmd[5]}:${cmd[7]}`);
					return exit0("ok");
				},
			},
			{
				match: (cmd) => cmd[1] === "agent" && cmd[2] === "prompt",
				respond: (cmd) => {
					commands.push(`prompt:${cmd[3]}:${cmd[4]}`);
					return exit0("ok");
				},
			},
		]);
		const result = await herdrStartAgent({
			name: "jabbu-refactor-12345",
			task: "리팩터링 지시",
			cwd: "/ws",
			options: { run },
		});
		expect(result).toMatchObject({ ok: true, agentName: "jabbu-refactor-12345", paneId: "P1" });
		expect(commands).toEqual(["start:jabbu-refactor-12345:omp:P1", "prompt:jabbu-refactor-12345:리팩터링 지시"]);
	});

	test("workspace create failure is a clean error", async () => {
		const result = await herdrStartAgent({
			name: "x",
			task: "t",
			cwd: "/ws",
			options: { run: runner([{ match: () => true, respond: () => ({ code: 1, stdout: "", timedOut: false }) }]) },
		});
		expect(result.ok).toBe(false);
	});
});

describe("herdr local start cleanup", () => {
	test("workspace create passes --no-focus; a failed agent start closes that workspace exactly once", async () => {
		const { result, calls, closes } = await localSteps({ "agent start": BOOM });
		expect(calls[0]).toEqual(["herdr", "workspace", "create", "--cwd", "/ws", "--label", "jabbu · t-1", "--no-focus"]);
		expect(result).toEqual({ ok: false, error: "agent start failed: boom" });
		expect(closes).toEqual([["herdr", "workspace", "close", "W7"]]);
		expect(calls.some((cmd) => cmd[2] === "prompt")).toBe(false);
	});

	test("a failed first prompt leaves the started agent and its workspace alone", async () => {
		for (const flag of [undefined, false]) {
			const { result, closes } = await localSteps({ "agent prompt": BOOM }, flag);
			expect(result).toEqual({ ok: false, error: "agent prompt failed: boom" });
			expect(closes).toEqual([]);
		}
	});

	test("closeOnPromptFailure: a failed first prompt closes the workspace this call created (B-4)", async () => {
		const { result, closes } = await localSteps({ "agent prompt": BOOM }, true);
		expect(result).toEqual({ ok: false, error: "agent prompt failed: boom" });
		expect(closes).toEqual([["herdr", "workspace", "close", "W7"]]);
	});
});

describe("herdrFailure abort and cut-tail rendering (r46 F6+F8)", () => {
	test("a deadline-aborted run is 'deadline exceeded', a caller-aborted one 'aborted' — never 'exit null'", () => {
		const base = { code: null, stdout: "", stderr: "", timedOut: false } as const;
		expect(herdrFailure({ ...base, aborted: "deadline" })).toBe("deadline exceeded");
		expect(herdrFailure({ ...base, aborted: "caller" })).toBe("aborted");
		expect(herdrFailure(base)).toBe("exit null");
		expect(herdrFailure({ ...base, timedOut: true })).toBe("timed out");
	});

	test("a structured error JSON at the end of a warning-filled stderr tail still renders as code: message", () => {
		const stderr = `${"deprecation warning\n".repeat(300)}${JSON.stringify({ error: { code: "agent_prompt_stalled", message: "stalled" } })}`;
		expect(herdrFailure({ code: 1, stdout: "", stderr, timedOut: false })).toBe("agent_prompt_stalled: stalled");
	});

	test("a JSON cut mid-object (unbalanced tail) falls back to the raw tail", () => {
		const stderr = `${"w".repeat(3900)}{"error":{"code":"agent_prompt_stalled","message":"stalled`;
		const rendered = herdrFailure({ code: 1, stdout: "", stderr, timedOut: false });
		// No code to classify on: the raw tail, clipped to the 160-char failure budget — not a parsed code.
		expect(rendered).toBe("w".repeat(160));
	});
});

describe("herdr local start cleanup failure is surfaced (r46 F2)", () => {
	test("a failed agent start whose cleanup close fails names both failures", async () => {
		const { result, closes } = await localSteps({ "agent start": BOOM, "workspace close": CLOSE_BOOM });
		expect(result).toEqual({ ok: false, error: "agent start failed: boom; cleanup failed: close-boom" });
		expect(closes).toEqual([["herdr", "workspace", "close", "W7"]]);
	});

	test("a failed first prompt with closeOnPromptFailure names both failures", async () => {
		const { result, closes } = await localSteps({ "agent prompt": BOOM, "workspace close": CLOSE_BOOM }, true);
		expect(result).toEqual({ ok: false, error: "agent prompt failed: boom; cleanup failed: close-boom" });
		expect(closes).toEqual([["herdr", "workspace", "close", "W7"]]);
	});

	test("a workspace create with no root pane whose cleanup close fails names both failures", async () => {
		const { result, closes } = await localSteps({
			"workspace create": resultJson({ workspace: { workspace_id: "W7" } }),
			"workspace close": CLOSE_BOOM,
		});
		expect(result).toEqual({
			ok: false,
			error: "workspace create returned no root pane; cleanup failed: close-boom",
		});
		expect(closes).toEqual([["herdr", "workspace", "close", "W7"]]);
	});
});

describe("herdr remote start cleanup on a failed first prompt (B-4)", () => {
	/** A remote start whose first prompt exits 1; `shared` = the owners workspace already exists on the host. */
	const remoteWith = (shared: boolean, closeOnPromptFailure?: boolean) =>
		remoteSteps(
			{
				"workspace list": resultJson({ workspaces: shared ? [OWNERS] : [] }),
				"workspace create": resultJson(NEW_WORKSPACE),
				"tab create": resultJson(MINE_TAB),
				"agent prompt": BOOM,
			},
			closeOnPromptFailure === undefined ? {} : { closeOnPromptFailure },
		);

	test("shared owners workspace: only this call's tab is closed, the workspace never", async () => {
		const { result, closes } = await remoteWith(true, true);
		expect(result).toEqual({ ok: false, error: "agent prompt failed: boom" });
		expect(closes).toEqual([["tab", "close", "T-MINE"]]);
	});

	test("a workspace this call created is closed whole", async () => {
		const { closes } = await remoteWith(false, true);
		expect(closes).toEqual([["workspace", "close", "WS-NEW"]]);
	});

	test("without the flag (default) nothing is closed", async () => {
		for (const shared of [true, false]) {
			for (const flag of [undefined, false]) {
				const { result, closes } = await remoteWith(shared, flag);
				expect(result).toEqual({ ok: false, error: "agent prompt failed: boom" });
				expect(closes).toEqual([]);
			}
		}
	});
});

describe("herdr remote start cleanup failure is surfaced (r46 F2)", () => {
	/** A remote start whose cleanup close fails with `close-boom`; `fail` names the step that exits 1. */
	const remoteWithFailingClose = (fail: "start" | "prompt" | "workspace-ids" | "tab-ids") =>
		remoteSteps(
			{
				"workspace list": resultJson({ workspaces: fail === "workspace-ids" ? [] : [OWNERS] }),
				"workspace create": resultJson(
					fail === "workspace-ids" ? { workspace: NEW_WORKSPACE.workspace } : NEW_WORKSPACE,
				),
				"tab create": resultJson(fail === "tab-ids" ? { tab: MINE_TAB.tab } : MINE_TAB),
				"workspace close": CLOSE_BOOM,
				"tab close": CLOSE_BOOM,
				"agent start": fail === "start" ? BOOM : resultJson({}),
				"agent prompt": BOOM,
			},
			{ closeOnPromptFailure: true },
		);

	test("a failed agent start whose tab close fails names both failures", async () => {
		const { result, closes } = await remoteWithFailingClose("start");
		expect(result).toEqual({ ok: false, error: "agent start failed: boom; cleanup failed: close-boom" });
		expect(closes).toEqual([["tab", "close", "T-MINE"]]);
	});

	test("a failed first prompt whose tab close fails names both failures", async () => {
		const { result, closes } = await remoteWithFailingClose("prompt");
		expect(result).toEqual({ ok: false, error: "agent prompt failed: boom; cleanup failed: close-boom" });
		expect(closes).toEqual([["tab", "close", "T-MINE"]]);
	});

	test("a workspace create with no ids whose cleanup close fails names both failures", async () => {
		const { result, closes } = await remoteWithFailingClose("workspace-ids");
		expect(result).toEqual({
			ok: false,
			error: "workspace create returned no ids; cleanup failed: close-boom",
		});
		expect(closes).toEqual([["workspace", "close", "WS-NEW"]]);
	});

	test("a tab create with no pane whose cleanup close fails names both failures", async () => {
		const { result, closes } = await remoteWithFailingClose("tab-ids");
		expect(result).toEqual({
			ok: false,
			error: "tab create returned no ids; cleanup failed: close-boom",
		});
		expect(closes).toEqual([["tab", "close", "T-MINE"]]);
	});
});

describe("herdr start prompt confirmation (r46 F3)", () => {
	test("the first prompt waits for working/blocked like a follow-up", async () => {
		const { calls } = await localSteps({ "agent prompt": exit0("") }, true);
		expect(calls).toContainEqual([
			"herdr",
			"agent",
			"prompt",
			"t-1",
			"지시",
			"--wait",
			"--until",
			"working",
			"--until",
			"blocked",
			"--timeout",
			"15000",
		]);
	});

	test("a stalled first prompt is unconfirmed — and the workspace is NOT closed, even with the flag", async () => {
		const { result, closes } = await localSteps({ "agent prompt": herdrError("agent_prompt_stalled") }, true);
		expect(result).toEqual({
			ok: false,
			unconfirmed: true,
			error: "agent prompt unconfirmed: agent_prompt_stalled",
		});
		expect(closes).toEqual([]);
	});

	test("a herdr-timeout first prompt is unconfirmed — and the workspace is NOT closed", async () => {
		const { result, closes } = await localSteps({ "agent prompt": herdrError("timeout") }, true);
		expect(result).toEqual({ ok: false, unconfirmed: true, error: "agent prompt unconfirmed: timeout" });
		expect(closes).toEqual([]);
	});

	test("a remote stalled first prompt is unconfirmed — and the tab is NOT closed", async () => {
		const { result, closes } = await remoteSteps(
			{
				"workspace list": resultJson({ workspaces: [OWNERS] }),
				"tab create": resultJson(MINE_TAB),
				"agent prompt": herdrError("agent_prompt_stalled"),
			},
			{ closeOnPromptFailure: true },
		);
		expect(result).toEqual({
			ok: false,
			unconfirmed: true,
			error: "agent prompt unconfirmed: agent_prompt_stalled",
		});
		expect(closes).toEqual([]);
	});
});

/** A runner that never answers until its abort signal fires. */
const hanging: ProcessRunner = (_cmd, opts) => {
	const { promise, resolve } = Promise.withResolvers<RunProcessResult>();
	opts.signal?.addEventListener("abort", () => resolve({ code: null, stdout: "", timedOut: false }), { once: true });
	return promise;
};

describe("herdr interrupt total budget (r46 F4)", () => {
	/** A runner whose non-Esc calls hang until the signal fires (an already-aborted signal answers at once). */
	function hangingRunner() {
		const calls: string[][] = [];
		const timeouts: Array<number | undefined> = [];
		const run: ProcessRunner = (cmd, opts) => {
			calls.push(cmd);
			timeouts.push(opts?.timeoutMs);
			if (cmd[1] === "agent" && cmd[2] === "send-keys") return Promise.resolve(exit0(""));
			if (opts.signal?.aborted) return Promise.resolve({ code: null, stdout: "", timedOut: false });
			return hanging(cmd, opts);
		};
		return { run, calls, timeouts };
	}

	test("three wedged calls share one deadline instead of stacking three timeouts", async () => {
		const { run, calls, timeouts } = hangingRunner();
		const startedAt = Date.now();
		const result = await within(
			herdrInterruptAgent("t-1", { run, timeoutMs: 200 }),
			5_000,
			"the wedged interrupt returning",
		);
		expect(result.confirmed).toBe(false);
		expect(result.status).toBeUndefined();
		expect(calls).toHaveLength(3);
		expect(timeouts).toEqual([200, 200, 200]);
		expect(Date.now() - startedAt).toBeLessThan(450);
	});

	test("a stopped agent after Esc still confirms", async () => {
		const run: ProcessRunner = async (cmd) => {
			if (cmd[1] === "agent" && cmd[2] === "send-keys") return exit0("");
			if (cmd[1] === "agent" && cmd[2] === "wait") return exit0("");
			if (cmd[1] === "agent" && cmd[2] === "list")
				return resultJson({ agents: [{ name: "t-1", agent_status: "idle" }] });
			throw new Error(`unexpected command: ${cmd.join(" ")}`);
		};
		await expect(herdrInterruptAgent("t-1", { run, timeoutMs: 20_000 })).resolves.toEqual({
			confirmed: true,
			status: "idle",
			text: "Esc를 보냈고 멈춤을 확인했습니다(herdr 상태: idle)",
		});
	});
});

describe("herdr start deadline", () => {
	test("a wedged remote herdr fails the start at the deadline instead of hanging", async () => {
		const result = await within(
			remoteStart({ run: hanging }, { startTimeoutMs: 50 }),
			5_000,
			"the wedged remote start failing",
		);
		expect(result.ok).toBe(false);
	});

	test("a wedged local herdr fails the start at the deadline instead of hanging", async () => {
		const result = await within(
			herdrStartAgent({ name: "t-1", task: "t", cwd: "/ws", startTimeoutMs: 50, options: { run: hanging } }),
			5_000,
			"the wedged local start failing",
		);
		expect(result.ok).toBe(false);
	});

	test("a caller's abort still refuses the start before the deadline", async () => {
		const controller = new AbortController();
		controller.abort();
		const result = await remoteStart({ run: hanging, signal: controller.signal });
		expect(result).toEqual({ ok: false, error: "aborted before the agent started" });
	});
});

describe("herdr list stdout cap", () => {
	test("agent list is collected with the 1 MB cap", async () => {
		const caps: Array<number | undefined> = [];
		const run: ProcessRunner = async (_cmd, opts) => {
			caps.push(opts?.stdoutCap);
			return resultJson({ agents: [{ name: "t-1", agent_status: "idle" }] });
		};
		await expect(herdrAgentStatus("t-1", { run })).resolves.toEqual({ ok: true, status: "idle" });
		expect(caps).toEqual([HERDR_LIST_STDOUT_CAP]);
	});

	test("a remote start collects its two lists with the 1 MB cap and nothing else", async () => {
		const calls: Array<{ cmd: string[]; cap: number | undefined }> = [];
		const run: ProcessRunner = async (cmd, opts) => {
			calls.push({ cmd, cap: opts?.stdoutCap });
			return resultJson({ workspace: { workspace_id: "WS1" }, tab: { tab_id: "T1" }, root_pane: { pane_id: "PN1" } });
		};
		const result = await remoteStart({ run });
		expect(result.ok).toBe(true);
		const lists = calls.filter(({ cmd }) => cmd.some((word) => word.includes("list")));
		expect(lists).toHaveLength(2); // agent list + workspace list
		expect(lists.every(({ cap }) => cap === HERDR_LIST_STDOUT_CAP)).toBe(true);
		const rest = calls.filter(({ cmd }) => !cmd.some((word) => word.includes("list")));
		expect(rest.length).toBeGreaterThan(0);
		expect(rest.every(({ cap }) => cap === undefined)).toBe(true);
	});
});

describe("herdr partial-id cleanup", () => {
	test("a local start whose workspace create returns an id without a root pane closes that workspace", async () => {
		const { result, closes } = await localSteps({
			"workspace create": resultJson({ workspace: { workspace_id: "WS9" } }),
		});
		expect(result).toEqual({ ok: false, error: "workspace create returned no root pane" });
		expect(closes).toEqual([["herdr", "workspace", "close", "WS9"]]);
	});

	/** A remote start whose create step returns `createResult`; `shared` = the owners workspace already exists. */
	const remoteWithCreate = (createResult: unknown, shared = false) =>
		remoteSteps({
			"workspace list": resultJson({ workspaces: shared ? [OWNERS] : [] }),
			"workspace create": resultJson(createResult),
			"tab create": resultJson(createResult),
		});

	test("a remote workspace create returning an id without a root pane closes that workspace", async () => {
		const { result, closes } = await remoteWithCreate({ workspace: { workspace_id: "WS9" } });
		expect(result).toEqual({ ok: false, error: "workspace create returned no ids" });
		expect(closes).toEqual([["workspace", "close", "WS9"]]);
	});

	test("a remote workspace create returning an id and a pane but no tab closes that workspace", async () => {
		const { result, closes } = await remoteWithCreate({
			workspace: { workspace_id: "WS9" },
			root_pane: { pane_id: "PN1" },
		});
		expect(result).toEqual({ ok: false, error: "workspace create returned no ids" });
		expect(closes).toEqual([["workspace", "close", "WS9"]]);
	});

	test("a remote tab create returning an id without a root pane closes that tab", async () => {
		const { result, closes } = await remoteWithCreate({ tab: { tab_id: "T9" } }, true);
		expect(result).toEqual({ ok: false, error: "tab create returned no ids" });
		expect(closes).toEqual([["tab", "close", "T9"]]);
	});
});

describe("herdr workspace list shape", () => {
	/** A remote start whose `workspace list` answers `listAnswer`; every other step answers ok. */
	async function remoteWithList(listAnswer: unknown) {
		const steps = {
			"workspace list": resultJson({ workspaces: listAnswer }),
			"tab create": resultJson({ tab: { tab_id: "T1" }, root_pane: { pane_id: "P1" } }),
			"workspace create": resultJson({
				workspace: { workspace_id: "W1" },
				tab: { tab_id: "T1" },
				root_pane: { pane_id: "P1" },
			}),
		};
		return (await remoteSteps(steps, { name: "w-1", task: "작업" })).result;
	}

	test("a workspace list that is not an array is a clean JSON error, not a throw", async () => {
		await expect(remoteWithList({})).resolves.toEqual({
			ok: false,
			error: "workspace list output is not JSON",
		});
	});

	test("null entries in the workspace list are skipped and the owners workspace is found", async () => {
		await expect(remoteWithList([null, { label: "jabbu-owners", workspace_id: "WS1" }])).resolves.toEqual({
			ok: true,
			agentName: "w-1",
			paneId: "P1",
			tabId: "T1",
			workspaceId: "WS1",
			createdWorkspace: false,
		});
	});

	test("a workspace list without a workspaces field is an empty list, not an error", async () => {
		await expect(remoteWithList(undefined)).resolves.toEqual({
			ok: true,
			agentName: "w-1",
			paneId: "P1",
			tabId: "T1",
			workspaceId: "W1",
			createdWorkspace: true,
		});
	});

	test("an owners entry without a usable workspace_id is an error, not a fresh owners workspace (r46 F7)", async () => {
		for (const entry of [
			{ label: "jabbu-owners" },
			{ label: "jabbu-owners", workspace_id: "" },
			{ label: "jabbu-owners", workspace_id: 7 },
		]) {
			await expect(remoteWithList([entry])).resolves.toEqual({
				ok: false,
				error: "workspace list entry has no workspace_id",
			});
		}
	});

	test("the first owners entry decides: a bad id is an error even when a later entry has one (r46 F7)", async () => {
		await expect(
			remoteWithList([{ label: "jabbu-owners" }, { label: "jabbu-owners", workspace_id: "WS1" }]),
		).resolves.toEqual({ ok: false, error: "workspace list entry has no workspace_id" });
	});
});

describe("herdr follow-up delivery check", () => {
	async function follow(...answers: RunProcessResult[]) {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			return answers[calls.length - 1] ?? exit0("");
		};
		return { result: await herdrPromptExisting("t-1", "재개", { run }), calls };
	}

	test("waits for working or blocked for 15 s; a seen start is ok", async () => {
		const { result, calls } = await follow(exit0(""));
		expect(calls).toEqual([
			[
				"herdr",
				"agent",
				"prompt",
				"t-1",
				"재개",
				"--wait",
				"--until",
				"working",
				"--until",
				"blocked",
				"--timeout",
				"15000",
			],
		]);
		expect(result).toEqual({ ok: true });
	});

	test("a stall or herdr's own timeout is unconfirmed; agent_blocked stays a plain failure", async () => {
		expect((await follow(herdrError("agent_prompt_stalled"))).result).toEqual({
			ok: false,
			unconfirmed: true,
			error: "agent prompt unconfirmed: agent_prompt_stalled",
		});
		expect((await follow(herdrError("timeout"))).result).toEqual({
			ok: false,
			unconfirmed: true,
			error: "agent prompt unconfirmed: timeout",
		});
		const blocked = await follow(herdrError("agent_blocked"));
		expect(blocked.result).toEqual({ ok: false, error: "agent prompt failed: agent_blocked: agent_blocked" });
		expect(blocked.calls).toHaveLength(1);
	});

	test("a herdr that does not know --wait gets the plain prompt exactly once more", async () => {
		const usage: RunProcessResult = {
			code: 2,
			stdout: "",
			stderr: "error: unexpected argument '--wait' found\n\nUsage: herdr agent prompt <NAME> <TEXT>\n",
			timedOut: false,
		};
		const retried = await follow(usage, exit0(""));
		expect(retried.calls).toHaveLength(2);
		expect(retried.calls[1]).toEqual(["herdr", "agent", "prompt", "t-1", "재개"]);
		expect(retried.result).toEqual({ ok: true });
		const stillFailing = await follow(usage, herdrError("agent_not_found"));
		expect(stillFailing.calls).toHaveLength(2);
		expect(stillFailing.result).toEqual({ ok: false, error: "agent prompt failed: agent_not_found: agent_not_found" });
	});
});

describe("herdr follow-up with a cut stderr tail (r46 F8)", () => {
	/** A follow-up whose `--wait` answer is a warning-filled tail ending in the structured error JSON. */
	async function followTail(stderr: string) {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			return { code: 1, stdout: "", stderr, timedOut: false };
		};
		return { result: await herdrPromptExisting("t-1", "재개", { run }), calls };
	}

	test("a stall code at the end of a warning-filled tail is still unconfirmed, not a plain failure", async () => {
		const stderr = `${"deprecation warning\n".repeat(300)}${JSON.stringify({ error: { code: "agent_prompt_stalled", message: "stalled" } })}`;
		const { result, calls } = await followTail(stderr);
		expect(result).toEqual({
			ok: false,
			unconfirmed: true,
			error: "agent prompt unconfirmed: agent_prompt_stalled",
		});
		expect(calls).toHaveLength(1);
	});

	test("a tail whose JSON is cut mid-object is a plain failure (no code to classify on)", async () => {
		const stderr = `${"w".repeat(3900)}{"error":{"code":"agent_prompt_stalled","message":"stalled`;
		const { result, calls } = await followTail(stderr);
		if (result.ok) throw new Error("expected a failed prompt");
		expect(result.unconfirmed).toBeUndefined();
		expect(result.error).toContain("agent prompt failed:");
		expect(calls).toHaveLength(1);
	});
});

describe("herdr failure reasons", () => {
	const prompt = (answer: RunProcessResult) =>
		herdrPromptExisting("t-1", "재개", { run: runner([{ match: () => true, respond: () => answer }]) });

	test("a follow-up herdr refuses because the agent waits on an approval names agent_blocked", async () => {
		const stderr = JSON.stringify({
			error: { code: "agent_blocked", message: "agent t-1 is blocked" },
			id: "cli:agent:prompt",
		});
		expect(await prompt({ code: 1, stdout: "", stderr, timedOut: false })).toEqual({
			ok: false,
			error: "agent prompt failed: agent_blocked: agent t-1 is blocked",
		});
	});

	test("non-JSON stderr is shown as is; with nothing to show the exit code remains", async () => {
		expect(
			await prompt({ code: 255, stdout: "", stderr: "ssh: connect to host wsl: timed out\n", timedOut: false }),
		).toEqual({
			ok: false,
			error: "agent prompt failed: ssh: connect to host wsl: timed out",
		});
		expect(await prompt({ code: 1, stdout: "", timedOut: false })).toEqual({
			ok: false,
			error: "agent prompt failed: exit 1",
		});
	});

	test("a start whose agent start fails carries herdr's error code", async () => {
		const result = await herdrStartAgent({
			name: "x",
			task: "t",
			cwd: "/ws",
			options: {
				run: runner([
					{
						match: (cmd) => cmd[1] === "workspace",
						respond: () => resultJson({ root_pane: { pane_id: "P1" } }),
					},
					{
						match: (cmd) => cmd[1] === "agent" && cmd[2] === "start",
						respond: () => ({
							code: 1,
							stdout: "",
							stderr: JSON.stringify({ error: { code: "agent_exists", message: "agent x already exists" } }),
							timedOut: false,
						}),
					},
				]),
			},
		});
		expect(result).toEqual({ ok: false, error: "agent start failed: agent_exists: agent x already exists" });
	});

	test("a remote start whose workspace list, workspace create or tab create fails carries ssh's stderr", async () => {
		const refused: RunProcessResult = {
			code: 255,
			stdout: "",
			stderr: "ssh: connect to host x port 22: Connection refused\n",
			timedOut: false,
		};
		const has = (cmd: string[], ...words: string[]) => words.every((word) => cmd.includes(`'${word}'`));
		const listing = { match: (cmd: string[]) => has(cmd, "agent", "list"), respond: () => resultJson({ agents: [] }) };
		const start = (routes: Parameters<typeof runner>[0]) =>
			remoteStart({ run: runner([listing, ...routes]) }, { sshTarget: "x", name: "t-1", cwd: "~/w" });
		const listed = resultJson({ workspaces: [{ workspace_id: "W1", label: "jabbu-owners" }] });
		const cases = [
			[{ match: (cmd: string[]) => has(cmd, "workspace", "list"), respond: () => refused }],
			[
				{ match: (cmd: string[]) => has(cmd, "workspace", "list"), respond: () => resultJson({ workspaces: [] }) },
				{ match: (cmd: string[]) => has(cmd, "workspace", "create"), respond: () => refused },
			],
			[
				{ match: (cmd: string[]) => has(cmd, "workspace", "list"), respond: () => listed },
				{ match: (cmd: string[]) => has(cmd, "tab", "create"), respond: () => refused },
			],
		];
		const errors: string[] = [];
		for (const routes of cases) {
			const result = await start(routes);
			errors.push(result.ok ? "ok" : result.error);
		}
		expect(errors).toEqual([
			"workspace list failed: ssh: connect to host x port 22: Connection refused",
			"workspace create failed: ssh: connect to host x port 22: Connection refused",
			"tab create failed: ssh: connect to host x port 22: Connection refused",
		]);
	});
});

describe("herdrAgentStatus", () => {
	const listing = (agents: unknown[]): RunProcessResult => resultJson({ agents });
	const ask = (answer: RunProcessResult, name = "t-1") =>
		herdrAgentStatus(name, { run: runner([{ match: () => true, respond: () => answer }]) });

	test("reads each herdr status of the named agent; a strange or missing value is unknown", async () => {
		for (const status of ["idle", "working", "blocked", "done", "unknown"] as const) {
			const answer = listing([
				{ name: "other", agent_status: "working" },
				{ name: "t-1", pane_id: "P1", agent_status: status },
			]);
			expect(await ask(answer)).toEqual({ ok: true, status });
		}
		expect(await ask(listing([{ name: "t-1", agent_status: "napping" }]))).toEqual({ ok: true, status: "unknown" });
		expect(await ask(listing([{ name: "t-1", agent_status: "constructor" }]))).toEqual({
			ok: true,
			status: "unknown",
		});
		expect(await ask(listing([{ name: "t-1" }]))).toEqual({ ok: true, status: "unknown" });
	});

	test("a name the list does not have is gone; a herdr that cannot be asked is not", async () => {
		expect(await ask(listing([{ name: "other", agent_status: "idle" }]))).toEqual({ ok: true, status: "gone" });
		expect(await ask(listing([]))).toEqual({ ok: true, status: "gone" });
		const failed = await ask({ code: 1, stdout: "server not running", timedOut: false });
		expect(failed).toEqual({ ok: false, error: "agent list failed: server not running" });
		expect((await ask({ code: 0, stdout: "not json", timedOut: false })).ok).toBe(false);
	});

	test("L-13 herdr printing JSON that is not an object (null, a number) is a failure, not a TypeError", async () => {
		for (const stdout of ["null", "3", '"x"']) {
			const answer: RunProcessResult = { code: 0, stdout, timedOut: false };
			expect(await ask(answer)).toMatchObject({ ok: false });
			const exists = await herdrAgentExists("t-1", { run: runner([{ match: () => true, respond: () => answer }]) });
			expect(exists).toMatchObject({ ok: false });
		}
	});

	test("with sshTarget the list runs as the remoteSshArgv ssh command", async () => {
		const seen: string[][] = [];
		const result = await herdrAgentStatus("t-1", {
			sshTarget: "wsl",
			herdrBin: "/home/dev/.local/bin/herdr",
			run: async (cmd) => {
				seen.push(cmd);
				return listing([{ name: "t-1", agent_status: "blocked" }]);
			},
		});
		expect(result).toEqual({ ok: true, status: "blocked" });
		expect(seen).toEqual([remoteSshArgv("wsl", "/home/dev/.local/bin/herdr", ["agent", "list"])]);
		expect(seen[0]?.slice(0, 7)).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", "wsl"]);
	});
});

describe("herdrCloseTaskAgent", () => {
	const listing = resultJson({
		agents: [
			{ name: "other", workspace_id: "w1", tab_id: "w1:t1" },
			{ name: "t-1", workspace_id: "w1", tab_id: "w1:t2" },
		],
	});
	const recording = (answer: RunProcessResult = listing) => {
		const seen: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			seen.push(cmd);
			// Over ssh every remote word is quoted, so the list call is found in the joined argv.
			return cmd.join(" ").includes("list") ? answer : exit0("");
		};
		return { seen, run };
	};

	test("a local task's agent closes its own workspace", async () => {
		const { seen, run } = recording();
		expect(await herdrCloseTaskAgent("t-1", { run })).toEqual({ ok: true });
		expect(seen).toEqual([
			["herdr", "agent", "list"],
			["herdr", "workspace", "close", "w1"],
		]);
	});

	test("a remote task's agent closes only its tab of the shared owners workspace, over ssh", async () => {
		const { seen, run } = recording();
		const options = { sshTarget: "wsl", herdrBin: "/home/dev/.local/bin/herdr", run };
		expect(await herdrCloseTaskAgent("t-1", options)).toEqual({ ok: true });
		expect(seen).toEqual([
			remoteSshArgv("wsl", "/home/dev/.local/bin/herdr", ["agent", "list"]),
			remoteSshArgv("wsl", "/home/dev/.local/bin/herdr", ["tab", "close", "w1:t2"]),
		]);
	});

	test("no agent of that name closes nothing; a failed close or a missing id is an error", async () => {
		const gone = recording(resultJson({ agents: [] }));
		expect(await herdrCloseTaskAgent("t-1", { run: gone.run })).toEqual({ ok: true });
		expect(gone.seen).toHaveLength(1);
		const noTab = recording(resultJson({ agents: [{ name: "t-1", workspace_id: "w1" }] }));
		expect(await herdrCloseTaskAgent("t-1", { sshTarget: "wsl", run: noTab.run })).toEqual({
			ok: false,
			error: "agent t-1 has no tab_id",
		});
		const refused = runner([
			{ match: (cmd) => cmd.includes("list"), respond: () => listing },
			{ match: () => true, respond: () => ({ code: 1, stdout: "no such workspace", timedOut: false }) },
		]);
		expect(await herdrCloseTaskAgent("t-1", { run: refused })).toEqual({
			ok: false,
			error: "workspace close failed: no such workspace",
		});
	});
});

/** `jabbu_dispatch` as base 1ad1bbc built it (herdr always on), extracted before this change and frozen. */
const BASE = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "herdr-on-base.json"), "utf8")) as {
	tool: { name: string; description: string; parameters: unknown };
};

describe("herdr optional (config herdr)", () => {
	/** `buildTool` whose runner records every argv and answers an empty agent list. */
	function dispatchTool(over: Partial<DispatchToolDeps> = {}) {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			return resultJson({ agents: [] });
		};
		return { built: buildTool({ run, ...over }), calls };
	}

	test("off: the schema and description never mention herdr, taskSpec, name or host", () => {
		const { built } = dispatchTool();
		const parameters = JSON.stringify(built.parameters);
		for (const word of ["herdr", "taskSpec", '"name"', '"host"']) expect(parameters).not.toContain(word);
		expect(built.description).not.toContain("herdr");
		expect(built.name).toBe("jabbu_dispatch");
	});

	test("on (herdr: {}): name, description and parameters are byte-identical to base", () => {
		const { built } = dispatchTool({ herdr: {} });
		expect(built.name).toBe(BASE.tool.name);
		expect(built.description).toBe(BASE.tool.description);
		expect(JSON.stringify(built.parameters)).toBe(JSON.stringify(BASE.tool.parameters));
	});

	test("off: herdr, taskSpec and host arguments are refused before any process runs", async () => {
		const { built, calls } = dispatchTool({
			dispatchHosts: () => ({ wsl: { ssh: "wsl" } }),
			tasks: {} as NonNullable<DispatchToolDeps["tasks"]>,
		});
		for (const params of [
			{ mode: "worker", name: "x", task: "t" },
			{ taskSpec: { id: "T-1" } },
			{ host: "wsl", task: "t" },
		]) {
			await expect(built.execute(params, { signal })).rejects.toThrow("herdr가 꺼져 있어 simple만 쓸 수 있습니다");
		}
		expect(calls).toEqual([]);
	});

	test("off: simple mode still runs omp -p, and its floors carry no herdr line", async () => {
		const { built, calls } = dispatchTool();
		await built.execute({ task: "빌드 상태 요약" }, { signal });
		expect(calls).toHaveLength(1);
		expect(calls[0]?.[0]).toBe("omp");
		expect(calls[0]?.join("\n")).not.toContain("herdr");
	});

	test("local herdr bin (config herdr.bin, set at daemon start): local calls run it, remote ones keep the host's", async () => {
		setLocalHerdrBin("/opt/herdr/bin/herdr");
		try {
			const { row, tasks } = localTask();
			const { built, calls } = dispatchTool({ herdr: {}, tasks, dispatchHosts: () => ({ wsl: { ssh: "wsl" } }) });
			await built.execute({ mode: "worker", name: row.agent }, { signal });
			expect(calls[0]?.[0]).toBe("/opt/herdr/bin/herdr");
			await built.execute({ host: "wsl", name: "x" }, { signal });
			expect(calls[1]?.[0]).toBe("ssh");
			expect(calls[1]).toContain("'herdr'");
		} finally {
			setLocalHerdrBin(undefined);
		}
		const { row, tasks } = localTask();
		const { built, calls } = dispatchTool({ herdr: {}, tasks });
		await built.execute({ mode: "worker", name: row.agent }, { signal });
		expect(calls[0]?.[0]).toBe("herdr");
	});

	test("dispatchHosts is read at every call: a host added after the tool was built is reachable, a removed one is not", async () => {
		let hosts: Record<string, { ssh: string }> = { wsl: { ssh: "wsl" } };
		const { built, calls } = dispatchTool({ herdr: {}, dispatchHosts: () => hosts });
		await expect(built.execute({ host: "oci", name: "x", task: "t" }, { signal })).rejects.toThrow(
			"알 수 없는 호스트: oci (등록된 호스트: wsl)",
		);
		expect(calls).toEqual([]);
		hosts = { wsl: { ssh: "wsl" }, oci: { ssh: "oci-alias" } };
		await built.execute({ host: "oci", name: "x", task: "t" }, { signal });
		expect(calls.some((cmd) => cmd.includes("oci-alias"))).toBe(true);
		hosts = { wsl: { ssh: "wsl" } };
		await expect(built.execute({ host: "oci", name: "x", task: "t" }, { signal })).rejects.toThrow(
			"알 수 없는 호스트: oci (등록된 호스트: wsl)",
		);
	});

	test("L-12 a host named like an Object.prototype member is unknown, and nothing runs", async () => {
		const { built, calls } = dispatchTool({ herdr: {}, dispatchHosts: () => ({ wsl: { ssh: "wsl" } }) });
		for (const host of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
			await expect(built.execute({ host, name: "x", task: "t" }, { signal })).rejects.toThrow(
				`알 수 없는 호스트: ${host} (등록된 호스트: wsl)`,
			);
		}
		expect(calls).toEqual([]);
	});

	test("a task to a name the remote host already runs is a follow-up prompt, not a second start", async () => {
		const calls: string[][] = [];
		const built = buildTool({
			herdr: {},
			dispatchHosts: () => ({ wsl: { ssh: "wsl" } }),
			run: async (cmd) => {
				calls.push(cmd);
				return resultJson({ agents: [{ name: "worker-1" }] });
			},
		});
		const text = String(await built.execute({ host: "wsl", name: "worker-1", task: "다음 단계 진행" }, { signal }));
		expect(text).toContain("후속 지시");
		const words = calls.map((cmd) => cmd.join(" "));
		expect(words.some((line) => line.includes("'agent' 'prompt' 'worker-1' '다음 단계 진행'"))).toBe(true);
		// None of herdrRemoteStart's steps after its name check ran.
		expect(words.some((line) => /'(workspace|tab)'|'agent' 'start'/.test(line))).toBe(false);
	});
});

describe("worker omp arguments (agentArgs)", () => {
	/** Records every argv; workspace/tab creates answer with ids, everything else with `{}`. */
	function recorder() {
		const seen: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			seen.push(inlinePromptFile(cmd));
			const created = { workspace: { workspace_id: "W1" }, tab: { tab_id: "T1" }, root_pane: { pane_id: "P1" } };
			const isCreate = cmd.some((word) => word === "create" || word === "'create'");
			return isCreate ? resultJson(created) : exit0("{}");
		};
		return { seen, run };
	}
	const SSH = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", "wsl"];
	const LOCAL_START = ["herdr", "agent", "start", "w-1", "--kind", "omp", "--pane", "P1", "--timeout", "60000"];
	const REMOTE_START = [...SSH, ...LOCAL_START.map(remoteShellQuote)];
	/** The argv a local start of `w-1` in `/ws` records, with `agentArgs` when given. */
	const local = async (agentArgs?: string[]) => {
		const r = recorder();
		const extra = agentArgs === undefined ? {} : { agentArgs };
		await herdrStartAgent({ name: "w-1", task: "t", cwd: "/ws", ...extra, options: { run: r.run } });
		return r.seen;
	};
	/** The argv a remote start of `w-1` in `/r` records, with `agentArgs` when given. */
	const remote = async (agentArgs?: string[]) => {
		const r = recorder();
		await remoteStart({ run: r.run }, { name: "w-1", cwd: "/r", ...(agentArgs === undefined ? {} : { agentArgs }) });
		return r.seen;
	};

	test("without agentArgs (or with none) every argv is exactly today's", async () => {
		for (const args of [undefined, []]) {
			expect(await local(args)).toEqual([
				["herdr", "workspace", "create", "--cwd", "/ws", "--label", "jabbu · w-1", "--no-focus"],
				LOCAL_START,
				[
					"herdr",
					"agent",
					"prompt",
					"w-1",
					"t",
					"--wait",
					"--until",
					"working",
					"--until",
					"blocked",
					"--timeout",
					"15000",
				],
			]);
			expect(await remote(args)).toEqual(
				[
					["agent", "list"],
					["workspace", "list"],
					["workspace", "create", "--label", "jabbu-owners", "--cwd", "/r", "--no-focus"],
					["tab", "rename", "T1", "w-1"],
					LOCAL_START.slice(1),
					["agent", "prompt", "w-1", "t", "--wait", "--until", "working", "--until", "blocked", "--timeout", "15000"],
				].map((words) => [...SSH, ...["herdr", ...words].map(remoteShellQuote)]),
			);
		}
		const r = recorder();
		await runOmpPrint({ task: "t", cwd: "/ws", systemPromptAppendix: "F", ompBin: "/bin/omp", run: r.run });
		expect(r.seen).toEqual([[...HOSTED_PRINT, "--append-system-prompt", "F", "--", "t"]]);
	});

	test("local agentArgs end the agent start argv after `--`; nothing else changes", async () => {
		const seen = await local(["--prewalk"]);
		expect(seen[1]).toEqual([...LOCAL_START, "--", "--prewalk"]);
		expect(seen.filter((cmd) => cmd.includes("--prewalk"))).toHaveLength(1);
	});

	test("remote agentArgs go over ssh quoted like every other word: '--' '--prewalk'", async () => {
		const seen = await remote(["--prewalk", "--model=it's"]);
		const start = seen.find((cmd) => cmd.includes("'start'"));
		expect(start).toEqual([...REMOTE_START, "'--'", "'--prewalk'", "'--model=it'\\''s'"]);
		expect(seen.filter((cmd) => cmd.includes("'--prewalk'"))).toHaveLength(1);
	});
});

describe("qa50b lane H: local worker follow-up and pipe-holding children", () => {
	const signal = new AbortController().signal;
	/** A fake local herdr: `agent list` shows `agents`, a start adds one, a prompt to an unknown name fails. */
	function fakeHerdr(agents: string[], tasks?: DispatchToolDeps["tasks"]) {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			const [, group, verb, name] = cmd;
			if (group === "agent" && verb === "list") {
				return {
					code: 0,
					stdout: JSON.stringify({ result: { agents: agents.map((agent) => ({ name: agent })) } }),
					timedOut: false,
				};
			}
			if (group === "workspace" && verb === "create") {
				return {
					code: 0,
					stdout: JSON.stringify({ result: { workspace: { workspace_id: "W9" }, root_pane: { pane_id: "P9" } } }),
					timedOut: false,
				};
			}
			if (group === "agent" && verb === "start") {
				agents.push(name as string);
				return { code: 0, stdout: "{}", timedOut: false };
			}
			if (group === "agent" && verb === "prompt" && !agents.includes(name as string)) {
				return {
					code: 1,
					stdout: "",
					stderr: JSON.stringify({ error: { code: "agent_not_found", message: `no agent named ${name}` } }),
					timedOut: false,
				};
			}
			return { code: 0, stdout: "{}", timedOut: false };
		};
		const built = buildDispatchTool({
			originKey: "discord/dm/200000000000000001",
			ompExecutable: "omp",
			homeDir: "/h",
			workspaceDir: "/h/workspace",
			herdr: {},
			...(tasks === undefined ? {} : { tasks }),
			log: { info() {}, warn() {} },
			run,
		});
		return { built, calls };
	}
	const verbs = (calls: string[][]) => calls.map((cmd) => cmd.slice(1, 3).join(" "));

	test("H-3 a name local herdr already runs gets the task as a follow-up", async () => {
		const { row, tasks } = localTask();
		const { built, calls } = fakeHerdr([row.agent], tasks);
		const text = String(await built.execute({ mode: "worker", name: row.agent, task: "다음 단계 진행" }, { signal }));
		expect(text).toContain(`후속 지시를 ${row.agent}에 전달했습니다`);
		expect(verbs(calls)).toEqual(["agent list", "agent prompt"]);
	});

	test("H-3 a local name with no [TASK] row (any shape) or a malformed one is refused before any herdr call", async () => {
		for (const [name, message] of [
			["worker-1", "등록된 로컬 작업이 아닙니다"],
			["t-20261112-01", "등록된 로컬 작업이 아닙니다"],
			["Bad Name", "name은 소문자"],
		] as const) {
			const { built, calls } = fakeHerdr([], localTask().tasks);
			await expect(
				built.execute(
					{ mode: "worker", name: name === "t-20261112-01" ? "t-20261112-09" : name, task: "시작" },
					{ signal },
				),
			).rejects.toThrow(message);
			expect(calls).toEqual([]);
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

describe("herdr prompts kept for the dashboard (herdr_prompts)", () => {
	const signal = new AbortController().signal;
	const TOKEN = ["xox" + "b", "TEST", "0", "fakefake"].join("-");
	/** A tool on fake herdr whose prompts go into a real store; `agents` already run, `promptFails` refuses prompts. */
	function recorded(agents: string[], options: { promptFails?: boolean; host?: boolean } = {}) {
		const { row: task, tasks } = localTask();
		const dir = mkdtempSync(join(tmpdir(), "jabbu-herdr-prompts-"));
		const path = join(dir, "jabbu.db");
		const store = openStore({ timezone: "Asia/Seoul", path, clock: { now: () => 1_000 }, redact: (text) => text });
		const run: ProcessRunner = async (cmd) => {
			const words = cmd.join(" ");
			if (words.includes("agent") && words.includes("list")) {
				return {
					code: 0,
					stdout: JSON.stringify({
						result: { agents: agents.map((name) => ({ name: name === "task" ? task.agent : name })) },
					}),
					timedOut: false,
				};
			}
			if (options.promptFails === true && words.includes("prompt")) {
				return {
					code: 1,
					stdout: "",
					stderr: JSON.stringify({ error: { code: "agent_blocked", message: "waiting on approval" } }),
					timedOut: false,
				};
			}
			// The preflight health script (quoted in the joined argv): answer with the asked directory, as a real
			// host's `realpath` would, so the start proceeds in it.
			if (words.includes("PROFILE") && words.includes("--version")) {
				const asked = /RAW='"'"'([^']*)'"'"'/.exec(words)?.[1] ?? "";
				const cwd = asked.startsWith("/") ? asked : "/srv/w";
				return {
					code: 0,
					stdout: `OMP /bin/omp\nVER omp/1\nSDRUN ok\nCWD ${cwd}\nPROFILE skip\n`,
					timedOut: false,
				};
			}
			return {
				code: 0,
				stdout: JSON.stringify({
					result: { workspace: { workspace_id: "W1" }, tab: { tab_id: "T1" }, root_pane: { pane_id: "P1" } },
				}),
				timedOut: false,
			};
		};
		const built = buildDispatchTool({
			originKey: "discord/dm/200000000000000001",
			ompExecutable: "omp",
			homeDir: dir,
			workspaceDir: dir,
			herdr: {},
			dispatchHosts: () => ({ wsl: { ssh: "wsl" } }),
			tasks,
			log: { info() {}, warn() {} },
			run,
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
		const ok = recorded(["task"]);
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

		const failed = recorded(["task"], { promptFails: true });
		expect(
			String(await failed.built.execute({ mode: "worker", name: failed.agent, task: "진행" }, { signal })),
		).toContain("전달 실패");
		expect(failed.rows()).toEqual([]);
		failed.done();
	});

	test("AC-5: a remote new start and a remote follow-up are kept under the host", async () => {
		const start = recorded([]);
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

		const follow = recorded(["remote-1"]);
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
		const dir = mkdtempSync(join(tmpdir(), "jabbu-herdr-prompts-"));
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
		const held = localTask();
		const built = buildDispatchTool({
			originKey: "discord/dm/200000000000000001",
			ompExecutable: "omp",
			homeDir: "/h",
			workspaceDir: "/h/workspace",
			herdr: {},
			tasks: held.tasks,
			log: { info() {}, warn: (event) => warned.push(event) },
			run: async (cmd) => ({
				code: 0,
				stdout: cmd.includes("list") ? JSON.stringify({ result: { agents: [{ name: held.row.agent }] } }) : "{}",
				timedOut: false,
			}),
			recordPrompt: () => {
				throw new Error("disk full");
			},
		});
		expect(String(await built.execute({ mode: "worker", name: held.row.agent, task: "진행" }, { signal }))).toContain(
			`후속 지시를 ${held.row.agent}에 전달했습니다`,
		);
		expect(warned).toEqual(["herdr_prompt_record_failed"]);
	});
});

describe("herdr start guards and agent list shape (qa-l low B)", () => {
	const signal = new AbortController().signal;
	const ok = (stdout: string): RunProcessResult => ({ code: 0, stdout, timedOut: false });
	const created = JSON.stringify({
		result: { workspace: { workspace_id: "W1" }, tab: { tab_id: "T1" }, root_pane: { pane_id: "P1" } },
	});
	/** Answers the remote start chain; `promptFails` fails the first prompt. Every argv is recorded unquoted. */
	function remoteChain(promptFails = false) {
		const words: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			const herdr = cmd.slice(cmd.indexOf("--") + 2).map((word) => word.replace(/^'|'$/g, ""));
			words.push(herdr);
			// The preflight health script: answer with the asked directory, as a real host's `realpath` would.
			if (herdr[0] === "bash" && (herdr[2] ?? "").includes("PROFILE") && (herdr[2] ?? "").includes("--version")) {
				const asked = /RAW='"'"'([^']*)'"'"'/.exec(herdr[2] ?? "")?.[1] ?? "";
				const cwd = asked.startsWith("/") ? asked : "/srv/w";
				return ok(`OMP /bin/omp\nVER omp/1\nSDRUN ok\nCWD ${cwd}\nPROFILE skip\n`);
			}
			if (herdr[1] === "agent" && herdr[2] === "prompt" && promptFails) {
				return { code: 1, stdout: "", stderr: "boom", timedOut: false };
			}
			if (herdr[2] === "create") return ok(created);
			return ok(JSON.stringify({ result: { agents: [], workspaces: [] } }));
		};
		return { words, run };
	}
	const closes = (words: string[][]) => words.filter((w) => w[2] === "close");

	// qa-l #36: the quoted prompt is one ssh argument; quote expansion must not push it past the argv limit.
	test("a remote start refuses a task whose quoted size is over the limit before anything is created", async () => {
		const { words, run } = remoteChain();
		const result = await herdrRemoteStart({
			sshTarget: "wsl",
			name: "w-1",
			task: "'".repeat(30_000),
			cwd: "/r",
			options: { run },
		});
		expect(result.ok).toBe(false);
		expect(words).toEqual([]);
	});

	test("the ad hoc remote dispatch closes what it created when the prompt fails", async () => {
		const { words, run } = remoteChain(true);
		const built = buildDispatchTool({
			originKey: "discord/dm/200000000000000001",
			ompExecutable: "omp",
			homeDir: "/h",
			workspaceDir: "/h/workspace",
			herdr: {},
			dispatchHosts: () => ({ wsl: { ssh: "wsl" } }),
			log: { info() {}, warn() {} },
			run,
		});
		const text = String(await built.execute({ host: "wsl", name: "w-1", task: "작업" }, { signal }));
		expect(text).toContain("시작 실패");
		expect(closes(words)).toEqual([["herdr", "workspace", "close", "W1"]]);
	});

	// qa-l #37: a cancelled turn must not create a workspace or start an agent.
	test("an aborted signal stops local and remote starts before any herdr call", async () => {
		const controller = new AbortController();
		controller.abort();
		const seen: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			seen.push(cmd);
			return ok("{}");
		};
		const local = await herdrStartAgent({
			name: "w-1",
			task: "t",
			cwd: "/ws",
			options: { run, signal: controller.signal },
		});
		const remote = await herdrRemoteStart({
			sshTarget: "wsl",
			name: "w-1",
			task: "t",
			cwd: "/r",
			options: { run, signal: controller.signal },
		});
		expect([local.ok, remote.ok]).toEqual([false, false]);
		expect(seen).toEqual([]);
	});

	test("the dispatch tool hands its turn signal to the herdr start", async () => {
		const controller = new AbortController();
		const seen: string[][] = [];
		const built = buildDispatchTool({
			originKey: "discord/dm/200000000000000001",
			ompExecutable: "omp",
			homeDir: "/h",
			workspaceDir: "/h/workspace",
			herdr: {},
			dispatchHosts: () => ({ wsl: { ssh: "wsl" } }),
			log: { info() {}, warn() {} },
			run: async (cmd) => {
				seen.push(cmd);
				// The preflight health script (quoted as one argv word): answer with the asked directory, as a real
				// host's `realpath` would, so the start proceeds to the aborted turn instead of being refused.
				const script = cmd.at(-1) ?? "";
				if (script.includes("PROFILE") && script.includes("--version")) {
					const asked = /RAW='"'"'([^']*)'"'"'/.exec(script)?.[1] ?? "";
					const cwd = asked.startsWith("/") ? asked : "/srv/w";
					return ok(`OMP /bin/omp\nVER omp/1\nSDRUN ok\nCWD ${cwd}\nPROFILE skip\n`);
				}
				if (cmd.some((word) => word.includes("list"))) {
					controller.abort();
					return ok(JSON.stringify({ result: { agents: [] } }));
				}
				return ok(created);
			},
		});
		const text = String(await built.execute({ host: "wsl", name: "w-1", task: "작업" }, { signal: controller.signal }));
		expect(text).toContain("시작 실패");
		expect(seen.some((cmd) => cmd.includes("create"))).toBe(false);
	});

	// qa-l #80, r46 F1: herdr output is outside-controlled; `result.agents` that is present but no array is malformed
	// output (an error, like the dashboard's "agent list output has no agents"), not "no agents" — reading it as
	// empty would bypass the name check. Null entries inside a real array are still skipped, never a TypeError, and
	// a missing `agents` still reads as empty (workspace-list parity).
	test("a non-array result.agents is an error; null entries in an array are still skipped", async () => {
		for (const agents of [{}, "x", 7, null]) {
			const run: ProcessRunner = async () => ok(JSON.stringify({ result: { agents } }));
			expect(await herdrAgentStatus("t-1", { run })).toEqual({
				ok: false,
				error: "agent list output has no agents",
			});
			expect(await herdrAgentExists("t-1", { run })).toEqual({
				ok: false,
				error: "agent list output has no agents",
			});
		}
		const emptyish: ProcessRunner = async () => ok(JSON.stringify({ result: { agents: [null, 3] } }));
		expect(await herdrAgentStatus("t-1", { run: emptyish })).toEqual({ ok: true, status: "gone" });
		expect(await herdrAgentExists("t-1", { run: emptyish })).toEqual({ ok: true, exists: false });
		const run: ProcessRunner = async () =>
			ok(JSON.stringify({ result: { agents: [null, { name: "t-1", agent_status: "idle" }] } }));
		expect(await herdrAgentStatus("t-1", { run })).toEqual({ ok: true, status: "idle" });
		const start = await herdrRemoteStart({
			sshTarget: "wsl",
			name: "w-1",
			task: "t",
			cwd: "/r",
			options: { run: async () => ok(JSON.stringify({ result: { agents: { oops: 1 } } })) },
		});
		expect(start).toEqual({ ok: false, error: "agent list output has no agents" });
	});
});

describe("long-work route sentence lives in one tool description", () => {
	test("jabbu_dispatch carries LONG_WORK_ROUTE and jabbu_work_start does not", () => {
		const dispatch = buildDispatchTool({
			originKey: "discord/dm/200000000000000001",
			ompExecutable: "omp",
			herdr: {},
			homeDir: "/h",
			workspaceDir: "/h/workspace",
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

		// qa-j n49/n109: a herdr failure string is masked like a success.
		test("a herdr failure message is redacted", async () => {
			const read = await herdrReadAgent("w", {
				run: async () => ({ code: 1, stdout: "", stderr: `boom ${AKIA}`, timedOut: false }),
			});
			expect(read.ok).toBe(false);
			expect(read.error).not.toContain(AKIA);
			const { row, tasks } = localTask();
			const tool = toolWith(async () => ({ code: 1, stdout: "", stderr: `boom ${AKIA}`, timedOut: false }), {
				herdr: {},
				tasks,
			});
			const text = await tool.execute({ mode: "worker", name: row.agent }, SIGNAL);
			expect(text).toContain("읽기 실패");
			expect(text).not.toContain(AKIA);
		});

		// qa-j n110: name without mode must not fall into `omp -p` and lose the name.
		test("with herdr on, a name without mode goes to the worker; mode simple with a name is refused", async () => {
			const runs: string[][] = [];
			const { row, tasks } = localTask();
			const tool = toolWith(
				async (cmd) => {
					runs.push(cmd);
					return { code: 1, stdout: "", stderr: "no herdr", timedOut: false };
				},
				{ herdr: {}, tasks },
			);
			await tool.execute({ name: row.agent, task: "빌드 상태 요약" }, SIGNAL);
			expect(runs[0]?.[0]).toBe("herdr");
			expect(runs.some((cmd) => cmd.includes("-p"))).toBe(false);
			await expect(tool.execute({ mode: "simple", name: "w", task: "x" }, SIGNAL)).rejects.toThrow("simple 모드");
		});

		// round 16 (dispatch F2): taskSpec is a worker argument, so mode=simple with one is refused instead of
		// silently starting/resuming a worker while claiming a one-shot print; nothing runs.
		test("mode simple with a taskSpec is refused", async () => {
			const runs: string[][] = [];
			const { tasks } = localTask();
			const tool = toolWith(
				async (cmd) => {
					runs.push(cmd);
					return { code: 0, stdout: "{}", timedOut: false };
				},
				{ herdr: {}, tasks },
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
			const { tasks } = localTask();
			const tool = toolWith(
				async (cmd) => {
					runs.push(cmd);
					return { code: 0, stdout: "{}", timedOut: false };
				},
				{ herdr: {}, tasks },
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
			const { row, tasks } = localTask();
			const tool = toolWith(
				async (cmd) => {
					runs.push(cmd);
					return { code: 0, stdout: "{}", timedOut: false };
				},
				{ herdr: {}, tasks },
			);
			await expect(
				tool.execute({ taskSpec: { id: row.taskId }, cwd: "/tmp/elsewhere", task: "hi" }, SIGNAL),
			).rejects.toThrow("taskSpec에는");
			expect(runs).toEqual([]);
		});

		// round 16 (dispatch F4): the TASKID check is case-insensitive but the ledger lookup is not, so an
		// uppercase TASKID name passed validation and then missed the row.
		test("an uppercase TASKID name reads the registered row", async () => {
			const { row, tasks } = localTask();
			const tool = toolWith(async () => ({ code: 0, stdout: "out", timedOut: false }), { herdr: {}, tasks });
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
			const text = buildFloorsPrompt("/tmp/h/secrets", undefined, false, false, false, {}, false);
			expect(text).not.toContain("discord_send_file");
			expect(text).not.toContain("jabbu_request_approval(");
			expect(buildFloorsPrompt("/tmp/h/secrets")).toContain("discord_send_file");
		});

		test("a Discord lane session gets Discord ask wording and its upload tool", () => {
			const text = buildFloorsPrompt("/tmp/h/secrets", "jabbu/work/my-lane", false, true, false, {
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

		// qa n114: local herdr gets the cleaned child env like every other child.
		test("herdr runs without SLACK_*, JABBU_* and GIT_* from the daemon env", async () => {
			const keys = ["SLACK_BOT_TOKEN", "JABBU_HOME", "GIT_DIR"];
			for (const key of keys) process.env[key] = "xoxb-TEST-0";
			let env: Record<string, string | undefined> | undefined;
			try {
				await herdrReadAgent("a", {
					run: async (_cmd, opts) => {
						env = opts.env;
						return { code: 0, stdout: "", timedOut: false };
					},
				});
			} finally {
				for (const key of keys) delete process.env[key];
			}
			expect(env).toBeDefined();
			for (const key of keys) expect(env?.[key]).toBeUndefined();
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
