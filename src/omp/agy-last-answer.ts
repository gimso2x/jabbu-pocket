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

/** Shared core for the agy and omp last-answer records: `{opRef, text}` JSON, tmp+rename, 0600; a failed write only warns. */
function writeLastAnswerFile(
	dir: string,
	file: string,
	final: Pick<OmpFinal, "opRef" | "status" | "text">,
	log: Logger | undefined,
	event: string,
): void {
	if (final.status !== "completed" || final.text === "") return;
	const path = join(resolve(dir), file);
	try {
		writeFileAtomic(path, JSON.stringify({ opRef: final.opRef, text: final.text }), PRIVATE_DURABLE);
	} catch (error) {
		log?.warn(event, { path, error: String(error) });
	}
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
	writeLastAnswerFile(options.sessionDir, AGY_LAST_ANSWER_FILE, final, options.log, "agy.acp.answer_failed");
}

/**
 * The omp driver's durable answer record: the same `{opRef, text}` shape as the agy file, under a distinct name so
 * it never collides with the print driver's plain-text `agy-last-answer.txt` (raw-read by the task `read` path).
 * `lastAnswerDir` is the origin's local session dir; for a remote lane its local epoch dir, never the remote path.
 */
export const OMP_LAST_ANSWER_FILE = "omp-last-answer.json";

export function writeOmpLastAnswer(
	options: { lastAnswerDir?: string; sessionDir: string; log?: Logger },
	final: Pick<OmpFinal, "opRef" | "status" | "text">,
): void {
	writeLastAnswerFile(
		options.lastAnswerDir ?? options.sessionDir,
		OMP_LAST_ANSWER_FILE,
		final,
		options.log,
		"omp.answer_failed",
	);
}

/**
 * The filed answer of one op_ref, or undefined when there is none, it belongs to another turn, or it is not a
 * `{opRef, text}` record. The print driver's plain-text file has no op_ref, so it is never trusted here: without the
 * op_ref a stale file could answer a turn that never finished. The omp record is tried after the agy one.
 */
export function readAgyLastAnswer(sessionDir: string, opRef: string): string | undefined {
	return (
		readLastAnswerFile(sessionDir, AGY_LAST_ANSWER_FILE, opRef) ??
		readLastAnswerFile(sessionDir, OMP_LAST_ANSWER_FILE, opRef)
	);
}

function readLastAnswerFile(sessionDir: string, file: string, opRef: string): string | undefined {
	let raw: string;
	try {
		raw = readFileSync(join(resolve(sessionDir), file), "utf8");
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
 * A finished turn's answer from its durable last-answer file (agy or omp record), judged by the same rule as the
 * entry mirror: the file holds the turn's final assistant text only, so it is read as the stop-ended assistant message
 * after the prompt.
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
