// Log-line helpers shared by the mailbox's failure reports.

/** Head + tail of a long failure reason, with an explicit marker for the dropped middle: the head names the failing
 * call, the tail carries the cause. Short text passes through unchanged; the 8 KiB log-line cap (`src/log.ts`) is
 * the bound, so callers do not slice further. Classification still uses the full text (`classifyReason`). */
const REASON_HEAD_CHARS = 1000;
const REASON_TAIL_CHARS = 1000;

/** Head + tail of `text` at {@link REASON_HEAD_CHARS}/{@link REASON_TAIL_CHARS}, `…[truncated N chars]…` between. */
export function headTailReason(text: string): string {
	const chars = [...text];
	if (chars.length <= REASON_HEAD_CHARS + REASON_TAIL_CHARS) return text;
	const dropped = chars.length - REASON_HEAD_CHARS - REASON_TAIL_CHARS;
	return `${chars.slice(0, REASON_HEAD_CHARS).join("")}…[truncated ${dropped} chars]…${chars.slice(-REASON_TAIL_CHARS).join("")}`;
}

/**
 * Ledger cursor holding the epoch whose driver rotation is still owed its context: the durable half of
 * `#rotatedSession`, so a daemon restart between the rotation and the next turn keeps the flag.
 */
export const rotationCursorKey = (originKey: string): string => `rotation:${originKey}`;

/** Ledger cursor holding the epoch of a session picked with `!resume` whose first turn has not been sent yet. */
export const resumePinKey = (originKey: string): string => `resume_pin:${originKey}`;

/** Ledger cursor holding the `!model` choice made while a turn ran (`readQueuedModel`), until a child took it or refused it. */
export const queuedModelKey = (originKey: string): string => `queued_model:${originKey}`;
