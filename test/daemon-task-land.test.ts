import { describe, expect, test } from "bun:test";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonTaskLanding } from "../src/daemon/daemon-task-land";
import { SWEEP_HERDR_TIMEOUT_MS } from "../src/daemon/daemon-task-resume";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import type { TaskRow } from "../src/tasks/ledger";

/** `closeTaskAgent` with a removed dispatch host: the guard, not the throw. */
describe("closeTaskAgent", () => {
	const row = (host: string | null, runtime: TaskRow["runtime"] = "herdr") =>
		({ taskId: "T-1", host, agent: "t-1", runtime, status: "done" }) as unknown as TaskRow;
	const landing = (config: Record<string, unknown>, run?: ProcessRunner) =>
		new DaemonTaskLanding({
			options: { config, ...(run === undefined ? {} : { herdrRun: run }) },
			log: { info: () => undefined, warn: () => undefined, error: () => undefined },
		} as unknown as DaemonContext);

	test("a removed host is skipped, not thrown (afterDone never throws)", async () => {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			return { code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false };
		};
		const closed = await landing({ dispatchHosts: {}, herdr: {} }, run).closeTaskAgent(row("gone-host"));
		expect(closed).toBeUndefined();
		expect(calls).toEqual([]); // no records commit, no herdr call: the guard runs first
	});

	test("a removed host is skipped for a headless row too: the records commit below the guard throws for it", async () => {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			return { code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false };
		};
		const closed = await landing({ dispatchHosts: {}, herdr: {} }, run).closeTaskAgent(row("gone-host", "headless"));
		expect(closed).toBeUndefined();
		expect(calls).toEqual([]); // no records commit, no close call: the guard runs first
	});

	test("a configured host still closes over ssh; a local row with herdr off is skipped", async () => {
		const calls: string[][] = [];
		const timeouts: Array<number | undefined> = [];
		const run: ProcessRunner = async (cmd, opts) => {
			calls.push(cmd);
			timeouts.push(opts?.timeoutMs);
			return { code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false };
		};
		const kept = await landing(
			{ dispatchHosts: { box1: { ssh: "box1" } }, herdr: {}, workspaceDir: "/tmp" },
			run,
		).closeTaskAgent(row("box1"));
		expect(kept).toBeUndefined();
		expect(calls.some((cmd) => cmd.includes("box1"))).toBe(true);
		expect(timeouts).toEqual([SWEEP_HERDR_TIMEOUT_MS]); // the close's agent list, not herdrRun's 120 s default
		const local = await landing({ dispatchHosts: {}, herdr: undefined }, run).closeTaskAgent(row(null));
		expect(local).toBeUndefined();
	});
});
