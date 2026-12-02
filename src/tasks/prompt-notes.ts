import { type PersonaFiles, roleSoulPrompt } from "../safety/prompt-files";
import type { HerdrPromptInput } from "../store/db-rows";
import type { TaskChatLog } from "./notify";

/** Keeps a prompt herdr took; a failed write is only logged, the dispatch result stays as it is. */
export function notePrompt(
	deps: { recordPrompt?: (input: HerdrPromptInput) => void; log: TaskChatLog },
	input: HerdrPromptInput,
): void {
	if (deps.recordPrompt === undefined) return;
	try {
		deps.recordPrompt(input);
	} catch (error) {
		deps.log.warn("herdr_prompt_record_failed", { host: input.host, agent: input.agent, error: String(error) });
	}
}

/** `[역할 정체성(task)]` of this bot home, read now ("" when none); an unreadable file is logged and skipped. */
export function taskSoulOf(deps: { soulFiles?: Pick<PersonaFiles, "souls" | "secrets">; log: TaskChatLog }): string {
	return roleSoulPrompt("task", deps.soulFiles, (error, path) =>
		deps.log.warn("persona_unreadable", { path, error: String(error) }),
	).trim();
}
