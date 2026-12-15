import { runCheckJob } from "../tasks/check-job";
import { TaskCheckRunner, type TaskCheckRunnerDeps } from "../tasks/check-runner";
import { type ExtraDenyCommands, ledgerTaskChecks } from "../tasks/evaluate";
import type { TaskHostOps } from "../tasks/host";
import type { TaskLedger } from "../tasks/ledger";

export interface TaskCheckRunnerSetDeps {
	tasks: TaskLedger;
	hostOf(host: string | null): TaskHostOps;
	/** A job finished with results in the cache: the daemon runs a TASK sweep now. */
	onDone(taskId: string): void;
	now(): number;
	log: TaskCheckRunnerDeps["log"];
	/** Config `hostTools.extraDenyCommands`, read at each check job (live on reload). */
	extraDenyCommands?: ExtraDenyCommands;
}

/**
 * The `[check: …]` queues, one per locality. A remote check runs over SSH for up to 15 min per signal, so sharing
 * the local queue would let one remote task hold every local check behind it — and the sweep used to wait for both.
 * Each runner only takes tasks of its own locality; the other kind answers `skipped` there.
 */
export function createTaskCheckRunners(deps: TaskCheckRunnerSetDeps): {
	checkRunner: TaskCheckRunner;
	remoteCheckRunner: TaskCheckRunner;
} {
	const cache = ledgerTaskChecks(deps.tasks);
	const runnerFor = (remote: boolean): TaskCheckRunner =>
		new TaskCheckRunner({
			execute: async (taskId, signal) => {
				const row = deps.tasks.get(taskId);
				const active =
					row !== undefined &&
					(remote ? row.host !== null : row.host === null) &&
					["working", "blocked", "review"].includes(row.status);
				if (!active) return { kind: "skipped" };
				return runCheckJob(row, deps.hostOf(remote ? row.host : null), cache, signal, deps.extraDenyCommands);
			},
			onDone: deps.onDone,
			now: deps.now,
			log: deps.log,
		});
	return { checkRunner: runnerFor(false), remoteCheckRunner: runnerFor(true) };
}
