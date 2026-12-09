import { describe, expect, test } from "bun:test";
import { herdrReadAgent, realProcessRunner } from "../src/dispatch/omp";
import { buildDispatchTool, type DispatchToolDeps } from "../src/dispatch/tool";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { localTask } from "./helpers/local-task";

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
		const one = await realProcessRunner(["sh", "-c", "printf %s xxxxxxxxxxxxxxxxxxxx"], { cwd: "/tmp", stdoutCap: 5 });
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
