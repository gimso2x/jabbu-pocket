import type { WorkerPromptInput } from "../store/db-rows";

/** Keeps a prompt a worker took; a failed write is only logged, the dispatch result stays as it is. */
export function notePrompt(
	deps: {
		recordPrompt?: (input: WorkerPromptInput) => void;
		log: { warn(event: string, fields?: Record<string, unknown>): void };
	},
	input: WorkerPromptInput,
): void {
	if (deps.recordPrompt === undefined) return;
	try {
		deps.recordPrompt(input);
	} catch (error) {
		deps.log.warn("worker_prompt_record_failed", { host: input.host, agent: input.agent, error: String(error) });
	}
}
