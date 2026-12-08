/**
 * The one judgement of "this attachment's bytes are text worth scanning for instruction-like passages", shared by the
 * Discord and web inbound paths: no NUL byte and a lossless UTF-8 round trip (the bytes were valid UTF-8).
 */

/** Attachments up to this size are scanned. */
export const MAX_SCANNED_TEXT_BYTES = 1024 * 1024;

/** The text of `bytes`, or `undefined` when they are binary (a NUL) or not valid UTF-8. */
export function sniffedText(bytes: Buffer): string | undefined {
	if (bytes.includes(0)) return undefined;
	const text = bytes.toString("utf8");
	return Buffer.from(text, "utf8").equals(bytes) ? text : undefined;
}
