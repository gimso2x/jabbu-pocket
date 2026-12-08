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
	// A remote start is refused by `herdrRemoteStart` once the quoted task tops MAX_TASK_BYTES, but the floors
	// are what push a bare prompt over it — validation (`taskTextProblem`) only measures the bare prompt, so
	// refuse here, before any ssh round-trip, naming the floors overhead instead of failing deep in the start.
	if (entry !== undefined && sshPromptTooLong(task) !== undefined) {
		return {
			ok: false,
			error: `task가 너무 깁니다(지시문 ${Buffer.byteLength(prompt)}바이트 + 워커 안내 ${Buffer.byteLength(`${floors}\n\n`)}바이트, ssh 상한 ${MAX_TASK_BYTES}바이트). 지시문을 줄이거나 파일로 저장하고 경로를 넘기세요`,
		};
	}
	// The model fixed at registration, on a start and on every restart by resume alike.
	const ompArgs = withWorkerModel(entry === undefined ? deps.workerOmpArgs : entry.ompArgs, row.workerModel);
	const agentArgs =
		agy === undefined ? ompArgs : agyWorkerArgs(agy, agyWorkspacesOf(row), agySecretsDirs(deps.secretsDir));
	// herdr types the agent command into the pane's shell, so a multi-line argument is rejected there
	// (`invalid_agent_argument`): refuse here, naming the offending arg, before any start is attempted.
	const multiLine = agentArgs?.find((arg) => /[\r\n]/.test(arg));
	if (multiLine !== undefined)
		return {
			ok: false,
			error: `herdr 시작 실패: 에이전트 인자에 줄바꿈이 있습니다(인자 첫 줄: ${JSON.stringify(multiLine.split("\n")[0]?.slice(0, 80) ?? "")}). herdr는 여러 줄 인자를 거부합니다. 인자를 한 줄로 줄이거나 파일로 저장하고 경로를 넘기세요`,
		};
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
	// The dashboard prompt is recorded by the caller (`startAgent`): it knows the session's instruction, and
	// recording here would only see the built prompt (header first, instruction last).
	return started.ok ? { ok: true, paneId: started.paneId } : started;
}

/** The board card of a just-started agent; `undefined` when no board is configured. */
export async function cardLink(deps: TaskDispatchDeps, row: TaskRow, paneId: string): Promise<string | undefined> {
	return deps.boardLink === undefined || row.runtime !== "herdr" ? undefined : deps.boardLink(row.host, paneId);
}
