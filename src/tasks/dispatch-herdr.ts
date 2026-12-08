import type { DispatchHostConfig } from "../config";
import { type HerdrRunnerOptions, herdrRemoteStart, herdrStartAgent } from "../dispatch/omp";
import { buildWorkerFloorsPrompt } from "../safety/prompt";
import type { TaskDispatchDeps } from "./dispatch";
import type { TaskRow } from "./ledger";
import { notePrompt } from "./prompt-notes";
import { agyWorkspacesOf } from "./records-docs";
import type { TaskStartResult } from "./runtime";
import { agyModelOf, agySecretsDirs, agyWorkerArgs, withWorkerModel } from "./worker-tier";

type HostEntry = DispatchHostConfig;

/** The herdr call options of a task's host: a dispatch host's ssh target and herdr binary, the local ones otherwise. */
export function herdrOptionsFor(deps: TaskDispatchDeps, entry: HostEntry | undefined): HerdrRunnerOptions {
	return {
		cwd: deps.workspaceDir,
		...(deps.run === undefined ? {} : { run: deps.run }),
		...(entry?.herdrBin === undefined ? {} : { herdrBin: entry.herdrBin }),
		...(entry === undefined ? {} : { sshTarget: entry.ssh }),
	};
}

/** Starts the task's herdr agent in its worktree; `closeOnPromptFailure` tears down on initial failure. */
export async function startHerdrAgent(
	deps: TaskDispatchDeps,
	row: TaskRow,
	prompt: string,
	closeOnPromptFailure: boolean,
	entry: HostEntry | undefined,
): Promise<TaskStartResult> {
	// The floors go ahead of the first prompt of every start, a new one and a restart by resume alike, for agy and omp:
	// agy takes no system prompt flag, and herdr refuses a multi-line agent argument (`invalid_agent_argument`: it
	// types the agent command into the pane's shell), so the floors cannot ride omp's `--append-system-prompt`.
	// An agy worker is local only (the trial's bound, `resolveAgyWorker`).
	const agy = agyModelOf(row.workerModel);
	const task = `${buildWorkerFloorsPrompt(deps.secretsDir, row, deps.promptLanguage)}\n\n${prompt}`;
	// The model fixed at registration, on a start and on every restart by resume alike.
	const ompArgs = withWorkerModel(entry === undefined ? deps.workerOmpArgs : entry.ompArgs, row.workerModel);
	const agentArgs =
		agy === undefined ? ompArgs : agyWorkerArgs(agy, agyWorkspacesOf(row), agySecretsDirs(deps.secretsDir));
	const base = {
		name: row.agent,
		task,
		cwd: row.worktree,
		options: herdrOptionsFor(deps, entry),
		closeOnPromptFailure,
		// The worker's session note would repeat the brief; the result note (`src/wiki`) is written by the core instead.
		env: { OMP_WIKI_NOTE_DISABLE: "1" },
		...(agentArgs ? { agentArgs } : {}),
	};
	const started =
		entry === undefined
			? await herdrStartAgent(agy === undefined ? base : { ...base, kind: "agy" })
			: await herdrRemoteStart({ ...base, sshTarget: entry.ssh });
	if (started.ok)
		// The dashboard's 마지막 지시 previews the first 120 chars: record the bare prompt, not floors + prompt
		// (the floors alone are ~2,000 chars, so the preview never reached the actual instruction). The agent
		// itself still gets floors + prompt (`task` above).
		notePrompt(deps, { host: row.host, agent: row.agent, kind: "start", text: prompt, originKey: deps.originKey });
	return started.ok ? { ok: true, paneId: started.paneId } : started;
}
