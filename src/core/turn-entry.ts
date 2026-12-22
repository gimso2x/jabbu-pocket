// Which session record holds an owner request, and the text it was sent. omp writes a plain prompt as a `user` message, but
// a `/skill:<name>` prompt as a `skill-prompt` custom message: the sent text in `details.prompt`, the skill's whole text
// in `content`. omp marks the notices it attaches to a request as the user's too, so the attribution alone tells nothing.
import { entryText, type OmpEntry } from "../omp/driver";
import { isRecord } from "../omp/type-guards";
import { isTurnPromptFor } from "./types";

/** A session record as read from the file or from omp (`OmpEntry`). */
type SessionRecord = Readonly<Record<string, unknown>>;

/** Whether the entry is input the user sent (a new turn's prompt or a steer), whatever its text. */
export function isUserInput(entry: SessionRecord): boolean {
	if (entry.type === "message") return isRecord(entry.message) && entry.message.role === "user";
	return isUserAttributed(entry) && entry.customType === "skill-prompt";
}

/** Whether the entry is a notice omp attached to the owner's request: marked as the user's, but no input of theirs. */
export function isRequestNotice(entry: SessionRecord): boolean {
	return isUserAttributed(entry) && !isUserInput(entry);
}

function isUserAttributed(entry: SessionRecord): boolean {
	return entry.type === "custom_message" && entry.attribution === "user";
}

/**
 * The text of an owner input: `messageText` of a user message, the sent text of a `/skill:` prompt (`""` when omp kept
 * none; never the skill's own text). `undefined`: the entry is no owner input.
 */
export function userInputText(
	entry: SessionRecord,
	messageText: (message: Record<string, unknown>) => string,
): string | undefined {
	if (!isUserInput(entry)) return undefined;
	if (entry.type === "message") return isRecord(entry.message) ? messageText(entry.message) : "";
	const { details } = entry;
	return isRecord(details) && typeof details.prompt === "string" ? details.prompt : "";
}

/**
 * Whether the entry is the prompt of `promptText`. A `/skill:` prompt without its sent text never matches: its request
 * cannot be told, so callers treat it as some other input. omp trims the text it keeps there.
 */
export function isTurnEntryFor(entry: OmpEntry, promptText: string): boolean {
	const sent = userInputText(entry, () => entryText(entry));
	if (sent === undefined) return false;
	if (entry.type === "message") return isTurnPromptFor(sent, promptText);
	return sent !== "" && sent.trim() === promptText.trim();
}
