import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type Json, readJsonlRecords } from "../omp/jsonl";
import { isRecord } from "../omp/type-guards";

/**
 * Session-record shape readers shared by the conversation builder (`thread-conversation.ts`) and the sub-agent
 * matcher below: the timestamp of a record, its chat message, that message's content parts, and its text.
 */
export const timeOf = (entry: Json): number => Date.parse(typeof entry.timestamp === "string" ? entry.timestamp : "");
export const messageOf = (entry: Json): Json | undefined =>
	entry.type === "message" && isRecord(entry.message) ? entry.message : undefined;
export const contentOf = (message: Json): unknown[] => {
	const content = message.content;
	return Array.isArray(content) ? content : typeof content === "string" ? [{ type: "text", text: content }] : [];
};
export const textOf = (message: Json): string =>
	contentOf(message)
		.filter((part): part is Json => isRecord(part) && part.type === "text" && typeof part.text === "string")
		.map((part) => part.text as string)
		.join("\n");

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
	const named = new Set(calls.flatMap((call) => call.names));
	for (const file of readdirSync(stem)) {
		if (!file.endsWith(".jsonl")) continue;
		const name = file.slice(0, -".jsonl".length);
		if (!named.has(name)) continue;
		const entries = readJsonlRecords(join(stem, file));
		const start = entries.map(timeOf).find((at) => !Number.isNaN(at));
		if (start === undefined) continue;
		let owner: TaskCall | undefined;
		for (const call of calls) {
			if (call.names.includes(name) && call.at <= start && (owner === undefined || call.at >= owner.at)) owner = call;
		}
		if (owner === undefined) continue;
		const last =
			entries
				.filter((entry) => messageOf(entry)?.role === "assistant")
				.map((entry) => textOf(messageOf(entry) ?? {}))
				.filter((text) => text.trim() !== "")
				.at(-1) ?? "";
		if (last === "") continue;
		const list = answers.get(owner.id) ?? [];
		list.push({ name, text: last });
		answers.set(owner.id, list);
	}
	// `tasks` order within each call.
	for (const call of calls) {
		answers.get(call.id)?.sort((a, b) => call.names.indexOf(a.name) - call.names.indexOf(b.name));
	}
	return answers;
}
