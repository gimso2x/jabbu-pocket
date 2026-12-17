import { type PersonaFiles, roleSoulPrompt } from "../safety/prompt-files";
import type { WorkerPromptInput } from "../store/db-rows";
import type { TaskChatLog } from "./notify";

/** Keeps a prompt a worker took; a failed write is only logged, the dispatch result stays as it is. */
export function notePrompt(
	deps: { recordPrompt?: (input: WorkerPromptInput) => void; log: TaskChatLog },
	input: WorkerPromptInput,
): void {
	if (deps.recordPrompt === undefined) return;
	try {
		deps.recordPrompt(input);
	} catch (error) {
		deps.log.warn("worker_prompt_record_failed", { host: input.host, agent: input.agent, error: String(error) });
	}
}

/**
 * Records the dashboard prompt for a start or resume: the session's instruction itself when known, else the prompt
 * actually sent. The dashboard's 마지막 지시 previews the first 120 chars, so recording the built prompt (whose
 * ~3.9 KB header puts the instruction last) would show boilerplate instead of the instruction (#1451's gap).
 */
export function noteInstruction(
	deps: { recordPrompt?: (input: WorkerPromptInput) => void; log: TaskChatLog; originKey: string },
	row: { host: string | null; agent: string },
	kind: WorkerPromptInput["kind"],
	instruction: string | undefined,
	prompt: string,
): void {
	notePrompt(deps, { host: row.host, agent: row.agent, kind, text: instruction ?? prompt, originKey: deps.originKey });
}

/** A resume's dashboard instruction: the new instruction, else PROGRESS's restated line when it says something. */
export function resumeNoteText(task: string | undefined, restated: string | undefined): string | undefined {
	if (task !== undefined && task !== "") return task;
	if (restated !== undefined && restated !== "") return restated;
	return undefined;
}

/** `[역할 정체성(task)]` of this bot home, read now ("" when none); an unreadable file is logged and skipped. */
export function taskSoulOf(deps: { soulFiles?: Pick<PersonaFiles, "souls" | "secrets">; log: TaskChatLog }): string {
	return roleSoulPrompt("task", deps.soulFiles, (error, path) =>
		deps.log.warn("persona_unreadable", { path, error: String(error) }),
	).trim();
}
