import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readJsonlRecords } from "../omp/jsonl";
import { messageOf, textOf, timeOf } from "./session-records";

export interface TaskCall {
	id: string;
	at: number;
	names: string[];
}

/**
 * Sub-agents of the session (`<stem>/<name>.jsonl`) each matched to one `task` call: of the calls naming it, the
 * latest one started no later than the sub-agent's first record. Only the sub-agent's last assistant text is kept;
 * files no call names are left out.
 */
export function subAgentAnswers(stem: string, calls: TaskCall[]): Map<string, Array<{ name: string; text: string }>> {
	const answers = new Map<string, Array<{ name: string; text: string }>>();
	if (calls.length === 0 || !existsSync(stem)) return answers;
	const files = new Set(readdirSync(stem));
	// `tasks` order within each call.
	for (const name of new Set(calls.flatMap((call) => call.names))) {
		if (!files.has(`${name}.jsonl`)) continue;
		const entries = readJsonlRecords(join(stem, `${name}.jsonl`));
		const start = entries.map(timeOf).find((at) => !Number.isNaN(at));
		if (start === undefined) continue;
		let owner: TaskCall | undefined;
		for (const call of calls) {
			if (call.names.includes(name) && call.at <= start && (owner === undefined || call.at >= owner.at)) owner = call;
		}
		const text = entries
			.map(messageOf)
			.filter((message) => message?.role === "assistant")
			.map((message) => textOf(message ?? {}))
			.findLast((body) => body.trim() !== "");
		if (owner !== undefined && text !== undefined)
			answers.set(owner.id, [...(answers.get(owner.id) ?? []), { name, text }]);
	}
	for (const call of calls) {
		answers.get(call.id)?.sort((a, b) => call.names.indexOf(a.name) - call.names.indexOf(b.name));
	}
	return answers;
}
