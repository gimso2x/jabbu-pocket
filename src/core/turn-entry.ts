// Which session entry holds an owner request. omp writes a plain prompt as a `user` message, but a `/skill:<name>` prompt
// as a `custom_message` attributed to the user, with the text it was sent in `details.prompt`.
import { entryText, type OmpEntry } from "../omp/driver";
import { isRecord } from "../omp/type-guards";
import { isTurnPromptFor } from "./types";

/** Whether the entry is input the user sent (a new turn's prompt or a steer), whatever its text. */
export function isUserInput(entry: OmpEntry): boolean {
	if (entry.type === "message") return entry.message?.role === "user";
	return entry.type === "custom_message" && entry.attribution === "user";
}

/**
 * Whether the entry is the prompt of `promptText`. A user-attributed custom entry without `details.prompt` never matches:
 * its request cannot be told, so callers treat it as some other input. omp trims the text it keeps there.
 */
export function isTurnEntryFor(entry: OmpEntry, promptText: string): boolean {
	if (!isUserInput(entry)) return false;
	if (entry.type === "message") return isTurnPromptFor(entryText(entry), promptText);
	const { details } = entry;
	return isRecord(details) && typeof details.prompt === "string" && details.prompt.trim() === promptText.trim();
}
