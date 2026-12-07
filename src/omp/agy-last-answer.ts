import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import { isTurnPromptFor } from "../core/types";
import type { Logger } from "../log";
import { AGY_LAST_ANSWER_FILE } from "./agy-print-answer";
import { turnAnswerParts } from "./answers";
import { entryText, type OmpEntry, type OmpFinal } from "./driver";

/**
 * Answer parts of a finished turn after the prompt's user entry, or undefined when the turn did not finish (its last
 * message is not an assistant stop) or has no answer text. Same rule as the live mailbox: every stop-ended answer of
 * the turn, or only the last text for a monitor origin.
 */
export function finalAnswerParts(
	entries: readonly OmpEntry[],
	promptText: string,
	lastOnly: boolean,
): string[] | undefined {
	const promptAt = entries.findIndex(
		(entry) =>
			entry.type === "message" && entry.message?.role === "user" && isTurnPromptFor(entryText(entry), promptText),
	);
	if (promptAt === -1) return undefined;
	const turn = entries.slice(promptAt + 1);
	const last = turn.filter((entry) => entry.type === "message").at(-1);
	if (last?.message?.role !== "assistant" || last.message.stopReason !== "stop") return undefined;
	if (lastOnly) return entryText(last) === "" ? undefined : [entryText(last)];
	const parts = turnAnswerParts(turn);
	return parts.length === 0 ? undefined : parts;
}

/**
 * A completed agy turn's answer, durable past the process: the ACP driver writes it (op_ref included) when a turn
 * ends, so boot recovery can still deliver it after a restart cleared the in-memory entry mirror. A failed write only
 * warns — recovery then falls back to the interrupted notice, as before.
 */
export function writeAgyLastAnswer(
	options: { sessionDir: string; log?: Logger },
	final: Pick<OmpFinal, "opRef" | "status" | "text">,
): void {
	if (final.status !== "completed" || final.text === "") return;
	const path = join(resolve(options.sessionDir), AGY_LAST_ANSWER_FILE);
	try {
		writeFileAtomic(path, JSON.stringify({ opRef: final.opRef, text: final.text }), PRIVATE_DURABLE);
	} catch (error) {
		options.log?.warn("agy.acp.answer_failed", { path, error: String(error) });
	}
}

/**
 * The filed answer of one op_ref, or undefined when there is none, it belongs to another turn, or it is not a
 * `{opRef, text}` record. The print driver's plain-text file has no op_ref, so it is never trusted here: without the
 * op_ref a stale file could answer a turn that never finished.
 */
export function readAgyLastAnswer(sessionDir: string, opRef: string): string | undefined {
	let raw: string;
	try {
		raw = readFileSync(join(resolve(sessionDir), AGY_LAST_ANSWER_FILE), "utf8");
	} catch {
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const { opRef: filed, text } = parsed as Record<string, unknown>;
	return filed === opRef && typeof text === "string" && text !== "" ? text : undefined;
}

/**
 * A finished turn's answer from its durable last-answer file, judged by the same rule as the entry mirror: the file
 * holds the turn's final assistant text only, so it is read as the stop-ended assistant message after the prompt.
 */
export function lastAnswerParts(
	sessionDir: string,
	opRef: string,
	promptText: string,
	lastOnly: boolean,
): string[] | undefined {
	const text = readAgyLastAnswer(sessionDir, opRef);
	if (text === undefined) return undefined;
	return finalAnswerParts(
		[
			{ id: "recovery-prompt", type: "message", message: { role: "user", content: promptText } },
			{ id: "recovery-answer", type: "message", message: { role: "assistant", content: text, stopReason: "stop" } },
		],
		promptText,
		lastOnly,
	);
}
