/**
 * What an owner's whole message does to a lane's running state — decided here, in code, never by a model
 * (`src/core/normalize.ts` keeps the same principle for owner gating). Only the exact listed phrases count;
 * `잠깐 이거 확인해줘` or `멈춰야 하나?` are ordinary messages. `!resume` stays the session command it already
 * is (`CommandKind` `resume`), so it is deliberately absent; adding a phrase is a change to these sets only.
 */

import { QUOTED_HEADER } from "../core/normalize";
import { INJECTION_WARNING_HEAD } from "../safety/injection";

/** What the message does: `pause` stops the lane's turn and holds it, `resume` gives it back. */
export type LaneControl = "pause" | "resume";

const PAUSE_PHRASES: Record<string, true> = {
	멈춰: true,
	멈춰줘: true,
	멈춰봐: true,
	잠깐: true,
	잠깐만: true,
	잠시만: true,
	그만: true,
	그만해: true,
	일시정지: true,
	중단: true,
	중지: true,
	stop: true,
	pause: true,
	"!pause": true,
};

const RESUME_PHRASES: Record<string, true> = {
	계속: true,
	계속해: true,
	계속해줘: true,
	재개: true,
	재개해: true,
	continue: true,
	"!unpause": true,
};

/**
 * The lane pause phrases that mean a stop in an ordinary conversation too. `잠깐`·`잠시만`·`pause` are everyday
 * words there and stay ordinary messages; `!stop` already is the session command.
 */
const CONVERSATION_STOP_PHRASES: Record<string, true> = {
	멈춰: true,
	그만: true,
	중지: true,
	중단: true,
	stop: true,
};

/** The whole message, trimmed, stripped of trailing `. ! ~ ?` and lowercased. */
function normalizeControlText(text: string): string {
	return text
		.trim()
		.replace(/[.!~?]+$/, "")
		.toLowerCase();
}

const QUOTED_END = /<<<end-quoted-[^>\n]*>>>/g;

/**
 * The owner's own words of a reply that carries a `[인용·전달된 자료]` quote block: the body written before the block
 * (the block is appended after it, after an optional injection-warning line) or, for a block placed first, the text
 * after its last end fence. Text without the quote header is returned unchanged.
 */
export function ownerWords(text: string): string {
	const at = text.indexOf(QUOTED_HEADER);
	if (at < 0) return text;
	const lines = text.slice(0, at).replace(/\n$/, "").split("\n");
	// Only the line `wrapQuoted` puts directly above the header: any other `⚠️` line is the owner's.
	if (lines.at(-1)?.startsWith(INJECTION_WARNING_HEAD)) lines.pop();
	const before = lines.join("\n");
	if (before.trim() !== "") return before;
	const ends = [...text.matchAll(QUOTED_END)];
	const last = ends[ends.length - 1];
	return last === undefined ? "" : text.slice((last.index ?? 0) + last[0].length);
}

/**
 * `pause`/`resume` when the whole message is exactly one of the listed phrases (leading/trailing whitespace and
 * trailing `. ! ~ ?` allowed, case-insensitive); `undefined` for everything else. A quote block attached to a reply
 * (the owner answering a status message) is not part of the message: only the owner's own words count. Callers are
 * the lane thread paths; ordinary conversation stops use {@link isConversationStopPhrase}.
 */
export function classifyLaneControl(text: string): LaneControl | undefined {
	const whole = normalizeControlText(ownerWords(text));
	if (whole === "") return undefined;
	if (PAUSE_PHRASES[whole] === true) return "pause";
	if (RESUME_PHRASES[whole] === true) return "resume";
	return undefined;
}

/**
 * Whether the owner's whole message is an ordinary-conversation stop phrase: the same normalization and quote-block
 * reading as {@link classifyLaneControl}, limited to phrases that mean stop outside a lane. Attachment notes and edit
 * markers added by an adapter are part of the message and therefore make the match fail.
 */
export function isConversationStopPhrase(text: string): boolean {
	const whole = normalizeControlText(ownerWords(text));
	return whole !== "" && CONVERSATION_STOP_PHRASES[whole] === true;
}
