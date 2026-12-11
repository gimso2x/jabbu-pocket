/**
 * The raw-text gate a session reader tests before `JSON.parse`: a record it does not want is skipped whole, so one
 * multi-megabyte `toolResult` or compaction line costs a native substring scan instead of a parse (the parse is what
 * builds its strings and objects). Every reader keeps parsing the lines it cannot decide:
 *
 * - a line of at most {@link LINE_GATE_MIN_BYTES} is always parsed — the parse is cheap, and a short line keeps the
 *   count of corrupt (`droppedLines`/`badLines`) lines byte for byte, since a corrupt record is in practice short;
 * - a line that does not end in `}` is always parsed — the torn line omp is writing now, or a truncated one, and a
 *   truncated line has to reach the caller's drop count;
 * - a needle is the record text as `JSON.stringify` writes it, so whitespace variants of the same record still hold
 *   it (`{"type": "model_change"}` holds `"model_change"`). A needle written with a JSON escape
 *   (`"model\u005fchange"`) is the one shape the scan cannot see; no jabbu or omp writer emits one.
 */

/** A session line at most this long is parsed whatever it holds. */
export const LINE_GATE_MIN_BYTES = 256;

/**
 * Whether a reader that wants only records holding one of `needles` may skip parsing `line`: it is long, it is a
 * closed JSON object, and none of the needles appear in its text, so its record holds none of them either.
 */
export function skipsLine(line: string, needles: readonly string[]): boolean {
	if (needles.length === 0) return false;
	if (line.length <= LINE_GATE_MIN_BYTES) return false;
	if (!line.trimEnd().endsWith("}")) return false;
	return !needles.some((needle) => line.includes(needle));
}

/**
 * `text` as a needle when a JSON string holds it literally (`JSON.stringify(text)` is `"` + text + `"`), else no
 * needles — and a gate with no needles never skips.
 */
export function rawNeedle(text: string): readonly string[] {
	return JSON.stringify(text).slice(1, -1) === text ? [text] : [];
}
