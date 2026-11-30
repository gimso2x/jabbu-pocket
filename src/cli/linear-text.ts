/**
 * `omp: current (/path/to/extension)` → `omp: current`: drops a trailing `(/…)` or `(~…)` group. Linear in the line
 * length (a regex with `\s*` around the group backtracks quadratically on a long run of spaces; qa-z #63).
 */
export function stripExtensionPath(line: string): string {
	const text = line.trimEnd();
	if (!text.endsWith(")")) return text;
	const open = text.lastIndexOf("(");
	const inner = text.slice(open + 1, -1);
	if (open < 0 || !(inner.startsWith("/") || inner.startsWith("~")) || inner.includes(")")) return text;
	return text.slice(0, open).trimEnd();
}

/** Newline-separated lines joined by single spaces, each trimmed; linear (the `\s*\n\s*` regex is quadratic on a long space run). */
export function joinLines(text: string): string {
	return text
		.split("\n")
		.map((part) => part.trim())
		.join(" ");
}

/**
 * A `node:util parseArgs` error message without its "To specify a positional argument…" hint. Node appends that
 * hint only when `allowPositionals` is on, so the same unknown option prints two shapes; the hint's quoting also
 * breaks once the CLI appends its own `(jabbu-pocket --help)` (`'-- "--help"` never closes). The guide's one-line
 * `<명령>: <사유> (jabbu-pocket --help)` form keeps only the reason sentence; a message without the hint passes
 * through unchanged.
 */
export function parseArgsReason(message: string): string {
	const hint = ". To specify a positional argument";
	const at = message.indexOf(hint);
	return at < 0 ? message : message.slice(0, at);
}
