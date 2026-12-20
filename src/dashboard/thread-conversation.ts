import { existsSync } from "node:fs";
import { extractTspCards, type TspNodeJson } from "../channel/card-tsp";
import { cutCodePointSafe } from "../channel/text";
import { readTailJsonlRecordsUntil } from "../omp/jsonl";
import { newestSessionFile } from "../omp/session-heal";
import { isRecord } from "../omp/type-guards";
import { maskPersonal, redact } from "../redact";
import * as agy from "./agy-conversation";
import { contentOf, messageOf, subAgentAnswers, type TaskCall, textOf, timeOf } from "./sub-agent-answers";

/**
 * One conversation's omp session for the dashboard's 대화 tab, in the shape `renderConversation` draws: the user's
 * messages, the model's text and thinking, and each tool call with its result. Every string is masked. Read-only (one
 * `readonly` database handle, the session's tail read per request, nothing cached; sub-agent files still read whole).
 */

/** Dialog turns (a user message up to the next one) per page. */
export const CONVERSATION_PAGE = 20;
const OUTPUT_CHARS = 4000;
const SUMMARY_CHARS = 120;
/** A sub-agent's last answer, appended to its `task` call's output, is cut to this. */
const SUB_AGENT_CHARS = 1000;

export type ConversationPart =
	| { kind: "text"; text: string; cards?: TspNodeJson[] }
	| { kind: "thinking"; text: string }
	| { kind: "tool"; name: string; summary: string; output: string; error: boolean; running?: true };

export interface ConversationTurn {
	role: "user" | "assistant";
	/** Epoch ms of the turn's first record. */
	ts: number;
	parts: ConversationPart[];
}

export type ConversationError = "no_database" | "unknown_origin" | "no_session";

export type ThreadConversation =
	| { ok: true; turns: ConversationTurn[]; cursor?: string }
	| { ok: false; error: ConversationError };

type Json = Record<string, unknown>;

/** Secrets, then personal data. */
const mask = (text: string): string => maskPersonal(redact(text));
/** Masked first, then cut: a secret is never left half-visible by the cut; the cut is code-point safe, so no lone surrogate survives it. */
const cut = (text: string, limit: number): string => cutCodePointSafe(mask(text), limit);

/** A `task` call's agent names in `tasks` order. */
const taskNames = (call: Json): string[] =>
	isRecord(call.arguments) && Array.isArray(call.arguments.tasks)
		? call.arguments.tasks.flatMap((task) => (isRecord(task) && typeof task.name === "string" ? [task.name] : []))
		: [];

/** A dialog turn: the user message that opened it (absent for what precedes the first one) and what followed. */
interface Dialog {
	firstId: string;
	user?: { at: number; message: Json };
	rest: Array<{ at: number; message: Json }>;
}

/** The session's dialogs, tool results and `task` calls, in file order. */
function buildDialogs(entries: Json[]): { dialogs: Dialog[]; results: Map<string, Json>; calls: TaskCall[] } {
	const dialogs: Dialog[] = [];
	const results = new Map<string, Json>();
	const calls: TaskCall[] = [];
	entries.forEach((entry, index) => {
		const message = messageOf(entry);
		const at = timeOf(entry);
		if (message === undefined || Number.isNaN(at)) return;
		const id = typeof entry.id === "string" ? entry.id : `#${index}`;
		if (message.role === "user") {
			dialogs.push({ firstId: id, user: { at, message }, rest: [] });
			return;
		}
		if (message.role === "toolResult" && typeof message.toolCallId === "string") {
			results.set(message.toolCallId, message);
			return;
		}
		if (message.role !== "assistant") return;
		if (dialogs.length === 0) dialogs.push({ firstId: id, rest: [] });
		dialogs[dialogs.length - 1]?.rest.push({ at, message });
		for (const part of contentOf(message)) {
			if (isRecord(part) && part.type === "toolCall" && part.name === "task" && typeof part.id === "string") {
				calls.push({ id: part.id, at, names: taskNames(part) });
			}
		}
	});
	return { dialogs, results, calls };
}

/** One conversation page: the ok arm of {@link ThreadConversation}. */
export type ConversationPage = Extract<ThreadConversation, { ok: true }>;

/** Whether `records` already hold the requested page (plus one guard dialog). */
export function conversationPageCovered(records: Json[], before?: string): boolean {
	const dialogs = buildDialogs(records).dialogs;
	return (before === undefined ? dialogs.length : dialogs.findIndex((d) => d.firstId === before)) > CONVERSATION_PAGE;
}

/** One session file as dialog turns, a page of {@link CONVERSATION_PAGE} ending before entry `before` (or at the end). */
export function readSessionConversation(file: string, before?: string): ConversationPage {
	// The page is the last turns: read the file's tail, widening the window until the page (plus one guard dialog) is covered.
	const { records: entries, wholeFile } = readTailJsonlRecordsUntil(file, (records) =>
		conversationPageCovered(records, before),
	);
	return conversationFromRecords(entries, wholeFile, before, file.replace(/\.jsonl$/, ""));
}

/** Dialog turns from records already read, as the page ending before `before`. */
export function conversationFromRecords(
	entries: Json[],
	wholeFile: boolean,
	before?: string,
	stem?: string,
): ConversationPage {
	const { dialogs, results, calls } = buildDialogs(entries);
	const end = before === undefined ? dialogs.length : dialogs.findIndex((dialog) => dialog.firstId === before);
	const stop = Math.max(0, end);
	const startAt = Math.max(0, stop - CONVERSATION_PAGE);
	const page = dialogs.slice(startAt, stop);
	const pageCalls = new Set(
		page.flatMap((dialog) =>
			dialog.rest.flatMap(({ message }) =>
				contentOf(message).flatMap((part) => (isRecord(part) && typeof part.id === "string" ? [part.id] : [])),
			),
		),
	);
	// A remote session has no local sub-agent stem: its `task` calls render without the appended last answers.
	const subs =
		stem === undefined
			? new Map<string, Array<{ name: string; text: string }>>()
			: subAgentAnswers(
					stem,
					calls.filter((call) => pageCalls.has(call.id)),
				);

	const toolPart = (call: Json): ConversationPart => {
		const name = typeof call.name === "string" ? mask(call.name) : "tool";
		const args = isRecord(call.arguments) ? call.arguments : {};
		// omp records the intent beside the args (`intent`); older records only have it as the `i` argument.
		const intent = [call.intent, args.i].find(
			(value): value is string => typeof value === "string" && value.trim() !== "",
		);
		const summary = cut(intent ?? JSON.stringify(args).replace(/\s+/g, " "), SUMMARY_CHARS);
		const result = typeof call.id === "string" ? results.get(call.id) : undefined;
		if (result === undefined) return { kind: "tool", name, summary, output: "", error: false, running: true };
		const appended = (typeof call.id === "string" ? (subs.get(call.id) ?? []) : [])
			.map(({ name: agent, text }) => `\n\n— ${agent}\n${cut(text, SUB_AGENT_CHARS)}`)
			.join("");
		return {
			kind: "tool",
			name,
			summary,
			output: `${cut(textOf(result), Math.max(0, OUTPUT_CHARS - appended.length))}${appended}`,
			error: result.isError === true,
		};
	};
	const turns: ConversationTurn[] = [];
	for (const dialog of page) {
		if (dialog.user !== undefined) {
			const text = textOf(dialog.user.message);
			turns.push({
				role: "user",
				ts: dialog.user.at,
				parts: text === "" ? [] : [{ kind: "text", text: mask(text) }],
			});
		}
		const parts: ConversationPart[] = [];
		for (const { message } of dialog.rest) {
			for (const part of contentOf(message)) {
				if (!isRecord(part)) continue;
				if (part.type === "text" && typeof part.text === "string" && part.text.trim() !== "") {
					const masked = mask(part.text);
					const { cards } = extractTspCards(masked);
					parts.push({ kind: "text", text: masked, ...(cards.length > 0 ? { cards } : {}) });
				} else if (part.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim() !== "") {
					parts.push({ kind: "thinking", text: mask(part.thinking) });
				} else if (part.type === "toolCall") {
					parts.push(toolPart(part));
				}
			}
		}
		const first = dialog.rest[0];
		if (first !== undefined && parts.length > 0) turns.push({ role: "assistant", ts: first.at, parts });
	}
	const cursor = !wholeFile || startAt > 0 ? page[0]?.firstId : undefined;
	return { ok: true, turns, ...(cursor === undefined ? {} : { cursor }) };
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
