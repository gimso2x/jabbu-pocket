import type { DispatchHostConfig } from "../config";
import {
	type HerdrRunnerOptions,
	herdrRemoteStart,
	herdrStartAgent,
	MAX_TASK_BYTES,
	remoteShellQuote,
} from "../dispatch/omp";
import { buildWorkerFloorsPrompt } from "../safety/prompt";
import type { TaskDispatchDeps } from "./dispatch";
import type { TaskRow } from "./ledger";
import { notePrompt } from "./prompt-notes";
import { agyWorkspacesOf } from "./records-docs";
import type { TaskStartResult } from "./runtime";
import { agyModelOf, agySecretsDirs, agyWorkerArgs, withWorkerModel } from "./worker-tier";

type HostEntry = DispatchHostConfig;

/** The ssh refusal when a prompt's quoted bytes top the remote budget; else undefined. */
export function sshPromptTooLong(prompt: string): string | undefined {
	const quotedBytes = Buffer.byteLength(remoteShellQuote(prompt));
	return quotedBytes > MAX_TASK_BYTES
		? `task too long for ssh (${quotedBytes} bytes quoted, limit ${MAX_TASK_BYTES})`
		: undefined;
}

/** One argv element tops out at 128 KiB (Linux MAX_ARG_STRLEN): a longer task makes the spawn throw E2BIG. */
export const MAX_LOCAL_ARG_BYTES = 128 * 1024;

/** The local single-arg refusal when a task tops the kernel's one-argv-element cap; else undefined. */
export function localPromptTooLong(prompt: string): string | undefined {
	const bytes = Buffer.byteLength(prompt);
	return bytes > MAX_LOCAL_ARG_BYTES
		? `task too long for a single argument (${bytes} bytes, limit ${MAX_LOCAL_ARG_BYTES})`
		: undefined;
}

/** The prompt-too-long refusal for a herdr prompt: the ssh budget over ssh, the single-arg cap locally. */
export function herdrPromptTooLong(prompt: string, host: string | null): string | undefined {
	return host === null ? localPromptTooLong(prompt) : sshPromptTooLong(prompt);
}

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
	const floors = buildWorkerFloorsPrompt(deps.secretsDir, row, deps.promptLanguage);
	const task = `${floors}\n\n${prompt}`;
	// A start is refused once the task tops its budget — quoted over ssh (`herdrRemoteStart`), one raw argv
	// element locally (`herdr agent prompt <name> <task>`, 128 KiB) — but the floors are what push a bare
	// prompt over it: validation (`taskTextProblem`) only measures the bare prompt, so refuse here, before any
	// workspace is created, naming the floors overhead instead of failing deep in the start.
	const tooLong = entry === undefined ? localPromptTooLong(task) : sshPromptTooLong(task);
	if (tooLong !== undefined) {
		const limit =
			entry === undefined ? `로컬 한 인자 상한 ${MAX_LOCAL_ARG_BYTES}바이트` : `ssh 상한 ${MAX_TASK_BYTES}바이트`;
		return {
			ok: false,
			error: `task가 너무 깁니다(지시문 ${Buffer.byteLength(prompt)}바이트 + 워커 안내 ${Buffer.byteLength(`${floors}\n\n`)}바이트, ${limit}). 지시문을 줄이거나 파일로 저장하고 경로를 넘기세요`,
		};
	}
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
