import { closingAnswer, turnAnswerParts } from "../omp/answers";
import type { OmpSessionDriver } from "../omp/driver";
import { guardRunawayAnswer } from "../omp/repetition-guard";
import { stripToolCallMarkup, type ToolcallLeakHandler } from "../omp/tool-markup";
import { redactThenClip } from "../redact";
import type { ActiveTurn, MailboxDeps } from "./mailbox-types";

/** Logs a tool call the model wrote as chat text (`toolcall_body_leak`): model, origin, thread, length, kind, and at most 300 masked characters of it. */
export function toolcallLeakLogger(
	deps: Pick<MailboxDeps, "log" | "originKey">,
	turn: ActiveTurn,
): ToolcallLeakHandler {
	return ({ kind, raw }) =>
		deps.log.warn("toolcall_body_leak", {
			origin: deps.originKey,
			thread: turn.threadRef,
			model: turn.model,
			chars: raw.length,
			kind,
			raw: redactThenClip(raw, 300),
		});
}

/** Collects every stop-ended answer since start cursor ending with `finalText`, minus interim deliveries. */
export async function collectTurnAnswer(
	deps: Pick<MailboxDeps, "store" | "log" | "originKey">,
	driver: OmpSessionDriver,
	turn: ActiveTurn,
	finalText: string,
	skipEntries: boolean,
): Promise<{ body: string; whole: string }> {
	const { store, originKey, log } = deps;
	let loggedRunaway = false;
	const onRunaway = (chars: number) => {
		if (loggedRunaway) return;
		loggedRunaway = true;
		log.warn("answer_repetition_loop", { origin: originKey, opRef: turn.opRef, chars });
	};
	let parts: string[] = [];
	if (!skipEntries) {
		try {
			const { entries } = await driver.entriesSince(turn.entryCursor ?? undefined);
			parts = turnAnswerParts(entries, toolcallLeakLogger(deps, turn), onRunaway);
		} catch (error) {
			log.warn("answer_entries_failed", { origin: originKey, opRef: turn.opRef, error: String(error) });
		}
	}
	// The settled text is already stripped by the driver; a leak is logged here only when no entry was scanned for it.
	const rawFinal = stripToolCallMarkup(finalText, parts.length === 0 ? toolcallLeakLogger(deps, turn) : undefined);
	const final = rawFinal.trim() === "" ? rawFinal : guardRunawayAnswer(rawFinal, onRunaway);
	if (final.trim() !== "" && parts.at(-1)?.trim() !== final.trim()) parts.push(final);
	return closingAnswer(parts, store.interimBodies(originKey, turn.opRef));
}
