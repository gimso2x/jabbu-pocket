import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import { rmSync } from "node:fs";
import { DiscordChannel } from "../../src/discord/channel";
import type { ProcessRunner } from "../../src/omp/process-runner-types";
import type { TaskJudgement } from "../../src/tasks/checker";
import type { TaskEvaluation } from "../../src/tasks/evaluate";
import { TaskLedger } from "../../src/tasks/ledger";
import { type TaskSweepDeps, TaskSweeper } from "../../src/tasks/sweeper";
import { OWNER } from "./bot-home";
import { registryOf } from "./channels";
import { FakeDiscordTransport } from "./discord-fake-transport";
import { judgement, T0 } from "./task-sweeper-harness";

/** Directories a test pushes onto the returned list are removed after each test. */
export function trackedRepos(): string[] {
	const repos: string[] = [];
	afterEach(() => {
		for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	return repos;
}

/** Runs a command for real (stdout only), with `opts.env` on top of the process environment. */
export const realRun: ProcessRunner = async (cmd, opts) => {
	const run = Bun.spawnSync(cmd, {
		stdout: "pipe",
		stderr: "pipe",
		cwd: opts?.cwd,
		env: { ...process.env, ...opts?.env },
	});
	return { code: run.exitCode ?? 1, stdout: run.stdout.toString(), timedOut: false };
};

/** The evaluation a sweep reads when the evaluator answers `judgement(over)`. */
export const evaluation = (over: Partial<TaskJudgement> = {}): TaskEvaluation => ({
	ok: true,
	judgement: judgement(over),
});

export interface SweepWorld {
	clock: { ms: number };
	ledger: TaskLedger;
	transport: FakeDiscordTransport;
	deps: TaskSweepDeps;
	sweeper: TaskSweeper;
	/** What the evaluator answers. */
	next: { value: TaskEvaluation };
	/** Every prompt that reached an agent (`<taskId>: <text>` with `tagged`). */
	reminders: string[];
	remindOk: { value: boolean };
	infos: Array<{ event: string; fields?: Record<string, unknown> }>;
	warnings: Array<{ event: string; fields?: Record<string, unknown> }>;
}

/**
 * The bare parts every sweeper test needs: an in-memory ledger on a clock, a fake Discord, an evaluator answering
 * `next`, a `remind` that records into `reminders`, an idle agent; `over` replaces any dependency.
 */
export function sweepWorld(
	over: Partial<TaskSweepDeps> = {},
	first: TaskJudgement = judgement(),
	tagged = false,
): SweepWorld {
	const clock = { ms: T0 };
	const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
		timezone: "Asia/Seoul",
		clock: { now: () => clock.ms },
	});
	const transport = new FakeDiscordTransport();
	const next: SweepWorld["next"] = { value: { ok: true, judgement: first } };
	const reminders: string[] = [];
	const remindOk = { value: true };
	const infos: SweepWorld["infos"] = [];
	const warnings: SweepWorld["warnings"] = [];
	const deps: TaskSweepDeps = {
		ledger,
		evaluate: async () => next.value,
		remind: async (row, text) => {
			if (!remindOk.value) return { ok: false, error: "no agent" };
			reminders.push(tagged ? `${row.taskId}: ${text}` : text);
			return { ok: true };
		},
		agentStatus: async () => ({ ok: true, status: "idle" }),
		readAgent: async () => ({ ok: true, output: "" }),
		channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
		ownerUserId: OWNER,
		now: () => clock.ms,
		log: {
			info: (event, fields) => infos.push({ event, fields }),
			warn: (event, fields) => warnings.push({ event, fields }),
		},
		...over,
	};
	return { clock, ledger, transport, deps, sweeper: new TaskSweeper(deps), next, reminders, remindOk, infos, warnings };
}
