const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
const encoder = new TextEncoder();

/**
 * The path in a `git` header remainder that starts with `"a/…"`: git's C-style quoting, where `\"` and `\\` are
 * escaped, `\a \b \t \n \v \f \r` are the control letters and `\ooo` is one octal byte of the UTF-8 path.
 * `undefined` when the text is not one quoted token.
 */
export function unquoteGitPath(rest: string): string | undefined {
	const quoted = /^"((?:[^"\\]|\\.)*)"/s.exec(rest);
	if (quoted === null) return undefined;
	const bytes: number[] = [];
	for (const [, octal, escaped, plain] of (quoted[1] ?? "").matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/gs)) {
		if (octal !== undefined) bytes.push(Number.parseInt(octal, 8) & 0xff);
		else if (escaped !== undefined) bytes.push(ESCAPES[escaped] ?? escaped.charCodeAt(0));
		else if (plain !== undefined) bytes.push(...encoder.encode(plain));
	}
	return new TextDecoder().decode(Uint8Array.from(bytes));
}
