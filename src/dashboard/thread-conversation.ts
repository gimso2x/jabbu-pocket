import { existsSync } from "node:fs";
import { cutCodePointSafe } from "../channel/text";
import { userInputText } from "../core/turn-entry";
import { type Json, readTailJsonlRecordsUntil } from "../omp/jsonl";
import { newestSessionFile } from "../omp/session-heal";
import { list, rec, str } from "../omp/type-guards";
import { maskingReplacer } from "../redact-json";
import * as agy from "./agy-conversation";
import {
	type ConversationPage,
	type ConversationPart,
	type Dialog,
	mask,
	OUTPUT_CHARS,
	pageCovered,
	pageOf,
	SUMMARY_CHARS,
	textPart,
	turnsOf,
} from "./conversation-page";
import { contentOf, messageOf, textOf, timeOf } from "./session-records";
import { subAgentAnswers, type TaskCall } from "./sub-agent-answers";

/**
 * One conversation's omp session for the dashboard's 대화 tab, in the shape `renderConversation` draws: the user's
 * messages, the model's text and thinking, and each tool call with its result. Every string is masked. Read-only (one
 * `readonly` database handle, the session's tail read per request, nothing cached; sub-agent files still read whole).
 */

/** A sub-agent's last answer, appended to its `task` call's output, is cut to this. */
const SUB_AGENT_CHARS = 1000;

export type ConversationError = "no_database" | "unknown_origin" | "no_session";

export type ThreadConversation = ConversationPage | { ok: false; error: ConversationError };

/** Masked first, then cut: a secret is never left half-visible by the cut; the cut is code-point safe, so no lone surrogate survives it. */
const cut = (text: string, limit: number): string => cutCodePointSafe(mask(text), limit);

/** The session's dialogs, tool results and `task` calls, in file order. */
function buildDialogs(entries: Json[]) {
	const dialogs: Dialog<{ at: number; message: Json }>[] = [];
	const results = new Map<string, Json>();
	const calls: TaskCall[] = [];
	entries.forEach((entry, index) => {
		const at = timeOf(entry);
		if (Number.isNaN(at)) return;
		const firstId = str(entry.id) ?? `#${index}`;
		const sent = userInputText(entry, textOf);
		if (sent !== undefined) {
			dialogs.push({ firstId, user: { at, text: sent }, rest: [] });
			return;
		}
		const message = messageOf(entry);
		const answered = str(message?.toolCallId);
		if (message?.role === "toolResult" && answered !== undefined) results.set(answered, message);
		if (message?.role !== "assistant") return;
		if (dialogs.length === 0) dialogs.push({ firstId, rest: [] });
		dialogs.at(-1)?.rest.push({ at, message });
		for (const part of contentOf(message)) {
			if (part.type !== "toolCall" || part.name !== "task" || typeof part.id !== "string") continue;
			// A `task` call's agent names in `tasks` order.
			calls.push({
				id: part.id,
				at,
				names: list(rec(part.arguments).tasks).flatMap((task) => str(rec(task).name) ?? []),
			});
		}
	});
	return { dialogs, results, calls };
}

/** One session file as dialog turns, a page of `CONVERSATION_PAGE` ending before entry `before` (or at the end). */
export function readSessionConversation(file: string, before?: string): ConversationPage {
	// The page is the last turns: read the file's tail, widening the window until the page (plus one guard dialog) is covered.
	const { records, wholeFile } = readTailJsonlRecordsUntil(file, (found) =>
		pageCovered(buildDialogs(found).dialogs, before),
	);
	return conversationFromRecords(records, wholeFile, before, file.replace(/\.jsonl$/, ""));
}

/** Dialog turns from records already read, as the page ending before `before`. */
export function conversationFromRecords(
	entries: Json[],
	wholeFile: boolean,
	before?: string,
	stem?: string,
): ConversationPage {
	const { dialogs, results, calls } = buildDialogs(entries);
	const { page, cursor } = pageOf(dialogs, wholeFile, before);
	const pageCalls = new Set(
		page.flatMap(({ rest }) => rest.flatMap(({ message }) => contentOf(message).map((part) => part.id))),
	);
	// A remote session has no local sub-agent stem: its `task` calls render without the appended last answers.
	const wanted = stem === undefined ? [] : calls.filter((call) => pageCalls.has(call.id));
	const subs = subAgentAnswers(stem ?? "", wanted);

	const toolPart = (call: Json): ConversationPart => {
		const id = str(call.id);
		const args = rec(call.arguments);
		// omp records the intent beside the args (`intent`); older records only have it as the `i` argument.
		const intent = [str(call.intent), str(args.i)].find((value) => value?.trim());
		const shown = {
			kind: "tool" as const,
			name: mask(str(call.name) ?? "tool"),
			summary: cut(intent ?? JSON.stringify(args, maskingReplacer()).replace(/\s+/g, " "), SUMMARY_CHARS),
		};
		const result = id === undefined ? undefined : results.get(id);
		if (id === undefined || result === undefined) return { ...shown, output: "", error: false, running: true };
		const appended = (subs.get(id) ?? [])
			.map(({ name, text }) => `\n\n— ${name}\n${cut(text, SUB_AGENT_CHARS)}`)
			.join("");
		const output = `${cut(textOf(result), Math.max(0, OUTPUT_CHARS - appended.length))}${appended}`;
		return { ...shown, output, error: result.isError === true };
	};
	const partsOf = (part: Json): ConversationPart[] => {
		if (part.type === "toolCall") return [toolPart(part)];
		return part.type === "text" || part.type === "thinking" ? textPart(part.type, part[part.type]) : [];
	};
	const turns = page.flatMap((dialog) => {
		const parts = dialog.rest.flatMap(({ message }) => contentOf(message).flatMap(partsOf));
		return turnsOf(dialog, { at: dialog.rest[0]?.at, parts });
	});
	return { ok: true, turns, cursor };
}

/** Conversation of `originKey` (own or `<peer>:<origin>`): omp session file, else agy transcript. */
export function readThreadConversation(
	homeDir: string,
	originKey: string,
	before?: string,
	opts?: agy.ThreadConversationOptions,
): ThreadConversation {
	const found = agy.lookupOriginSession(homeDir, originKey, opts?.peers);
	if (!found.ok) return found;
	const file = found.sessionFile ?? (existsSync(found.sessionDir) ? newestSessionFile(found.sessionDir) : undefined);
	if (file !== undefined && existsSync(file)) return readSessionConversation(file, before);
	const transcript = agy.agyTranscriptFile(found.sessionDir, found.homeDir, opts);
	return transcript === undefined ? { ok: false, error: "no_session" } : agy.readAgyConversation(transcript, before);
}
