import { maskPersonal, redact } from "../redact";

/** Dialog turns (an owner request up to the next one) per page. */
export const CONVERSATION_PAGE = 20;
/** Characters a tool call's result keeps. */
export const OUTPUT_CHARS = 4000;
/** Characters a tool call's one-line summary keeps. */
export const SUMMARY_CHARS = 120;

export type ToolPart = {
	kind: "tool";
	name: string;
	summary: string;
	output: string;
	error: boolean;
	running?: true | undefined;
};
export type ConversationPart = { kind: "text" | "thinking"; text: string } | ToolPart;

export interface ConversationTurn {
	role: "user" | "assistant";
	/** Epoch ms of the turn's first record. */
	ts: number;
	parts: ConversationPart[];
}

export interface ConversationPage {
	ok: true;
	turns: ConversationTurn[];
	cursor?: string | undefined;
}

/** A dialog turn: the owner request that opened it (absent for what precedes the first one) and what followed. */
export interface Dialog<T> {
	firstId: string;
	user?: { at: number; text: string };
	rest: T[];
}

/** Secrets, then personal data. */
export const mask = (text: string): string => maskPersonal(redact(text));

/** One masked text or thinking part; none for a blank one. */
export const textPart = (kind: "text" | "thinking", text: unknown): ConversationPart[] =>
	typeof text === "string" && text.trim() !== "" ? [{ kind, text: mask(text) }] : [];

const endOf = (dialogs: Dialog<unknown>[], before: string | undefined): number =>
	before === undefined ? dialogs.length : dialogs.findIndex((dialog) => dialog.firstId === before);

/** Whether `dialogs` hold the page ending before `before` plus one guard dialog the read window may have cut mid-turn. */
export const pageCovered = (dialogs: Dialog<unknown>[], before?: string): boolean =>
	endOf(dialogs, before) > CONVERSATION_PAGE;

/** The dialogs of the page ending before entry `before` (or at the end), and the cursor of the page before it. */
export function pageOf<T>(
	dialogs: Dialog<T>[],
	wholeFile: boolean,
	before?: string,
): { page: Dialog<T>[]; cursor: string | undefined } {
	const stop = Math.max(0, endOf(dialogs, before));
	const startAt = Math.max(0, stop - CONVERSATION_PAGE);
	const page = dialogs.slice(startAt, stop);
	return { page, cursor: !wholeFile || startAt > 0 ? page[0]?.firstId : undefined };
}

/** A dialog as its user turn and its assistant turn (`assistant` when it said anything). */
export function turnsOf(
	{ user }: Dialog<unknown>,
	assistant: { at: number | undefined; parts: ConversationPart[] },
): ConversationTurn[] {
	const turns: ConversationTurn[] = [];
	if (user !== undefined) {
		const parts: ConversationPart[] = user.text === "" ? [] : [{ kind: "text", text: mask(user.text) }];
		turns.push({ role: "user", ts: user.at, parts });
	}
	if (assistant.at !== undefined && assistant.parts.length > 0)
		turns.push({ role: "assistant", ts: assistant.at, parts: assistant.parts });
	return turns;
}
