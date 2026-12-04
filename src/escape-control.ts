/** `\\uXXXX` for every control and format character, so a value read from a file cannot start a new output line. */
export const escapeControl = (text: string): string =>
	text.replace(/[\p{Cc}\p{Cf}]/gu, (c) => `\\u${(c.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`);
