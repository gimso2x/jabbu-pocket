/**
 * Masking for quoted `Authorization` / `Proxy-Authorization` credentials that `redact.ts`'s field pass misses:
 * - JSON array header values (`"Authorization": ["Bearer …", "Token …"]`)
 * - HAR / Postman header objects (`{"name": "Authorization", "value": "…"}` or `{"key": …, "value": …}` in any field
 *   order, including nested objects and `}` inside quoted strings)
 *
 * Works at any JSON string nesting depth by classifying backslash runs against the opener's depth. Every scan stays
 * linear via non-backtracking token regexes, a monotonic `floor`, and a bounded object-walk budget.
 */

const NAME_RE = /(?<![\w-])(?:Proxy-)?Authorization(?![\w-])/gi;
const GAP = "(?:\\s|\\\\+[nrt])*";
const COLON_RE = new RegExp(`${GAP}:${GAP}`, "y");
const COMMA_RE = new RegExp(`${GAP},${GAP}`, "y");
const ARRAY_RE = new RegExp(`\\[${GAP}`, "y");
const PAIR_NAME_RE = new RegExp(`(["'])(?:name|key)(\\\\*)\\1${GAP}:${GAP}$`, "i");
// `\\*` matches the whole backslash run once at its start thanks to `(?<!\\)`, so scans never re-enter a run.
const OPEN_RE = /(\\*)(["'])/y;
const TOKEN_RE = /(?<!\\)(\\*)(["'])|[{}]/g;
const STOP_RE = /(?<!\\)(\\*)(["'])|[\r\n]/g;
const PAIR_NAME_KEYS = new Set(["name", "key"]);
const AUTH_FLOOR = 16;

type QuoteKind = "delimiter" | "escaped" | "outer";

function quoteKind(run: number, depth: number): QuoteKind {
	if (run < depth) return "outer";
	const diff = run - depth;
	const step = depth + 1;
	return diff % step === 0 && Math.floor(diff / step) % 2 === 0 ? "delimiter" : "escaped";
}

function matchEnd(pattern: RegExp, text: string, from: number): number | undefined {
	pattern.lastIndex = from;
	return pattern.test(text) ? pattern.lastIndex : undefined;
}

function stringEnd(text: string, start: number, depth: number, quote: string): number {
	STOP_RE.lastIndex = start;
	for (let m = STOP_RE.exec(text); m !== null; m = STOP_RE.exec(text)) {
		if (m[2] === undefined) return m.index;
		if (m[2] === quote) {
			const kind = quoteKind(m[1]?.length ?? 0, depth);
			if (kind !== "escaped") return kind === "delimiter" ? m.index + m[0].length - 1 - depth : m.index;
		}
	}
	return text.length;
}

function arrayStringSpans(text: string, pos: number, depth: number | undefined): Array<[number, number]> {
	const spans: Array<[number, number]> = [];
	let at = pos;
	for (;;) {
		OPEN_RE.lastIndex = at;
		const opening = OPEN_RE.exec(text);
		if (opening === null) break;
		const run = opening[1]?.length ?? 0;
		const quote = opening[2] ?? "";
		if (depth !== undefined && run !== depth) break;
		const start = opening.index + opening[0].length;
		const end = stringEnd(text, start, run, quote);
		spans.push([start, end]);
		const comma = matchEnd(COMMA_RE, text, end + run + 1);
		if (comma === undefined) break;
		at = comma;
	}
	return spans;
}

/** Just past the `{` of the object holding the string opening at `pos`, scanning back only down to `floor`. */
function objectStart(text: string, floor: number, pos: number, depth: number, quote: string): number {
	const tokens: Array<{ index: number; end: number; ch: string; slashes?: number; q?: string }> = [];
	TOKEN_RE.lastIndex = floor;
	for (let m = TOKEN_RE.exec(text); m !== null && m.index < pos; m = TOKEN_RE.exec(text)) {
		if (m[2] !== undefined) {
			tokens.push({ index: m.index, end: m.index + m[0].length, ch: m[0], slashes: m[1]?.length ?? 0, q: m[2] });
		} else {
			tokens.push({ index: m.index, end: m.index + 1, ch: m[0] });
		}
	}
	let nested = 0;
	let inside = false;
	for (let i = tokens.length - 1; i >= 0; i--) {
		const tok = tokens[i];
		if (tok === undefined) break;
		if (tok.q !== undefined) {
			if (tok.q === quote) {
				const kind = quoteKind(tok.slashes ?? 0, depth);
				if (kind === "outer") return tok.end;
				if (kind === "delimiter") inside = !inside;
			}
		} else if (!inside) {
			if (tok.ch === "{" && nested === 0) return tok.end;
			nested += tok.ch === "}" ? 1 : -1;
		}
	}
	return floor;
}

interface ObjectEntry {
	key: string;
	values: Array<[number, number]>;
}

/** Direct-level `"key": "value"` and `"key": ["value", ...]` entries in the object starting at `start`, plus its end. */
function objectEntries(
	text: string,
	start: number,
	depth: number,
	quote: string,
): { entries: ObjectEntry[]; end: number } {
	const entries: ObjectEntry[] = [];
	let pendingKey: { name: string; closeEnd: number } | undefined;
	let nested = 0;
	let pos = start;
	for (;;) {
		TOKEN_RE.lastIndex = pos;
		const m = TOKEN_RE.exec(text);
		if (m === null) return { entries, end: text.length };
		pos = m.index + m[0].length;
		if (m[2] !== undefined) {
			if (m[2] !== quote) continue;
			const kind = quoteKind(m[1]?.length ?? 0, depth);
			if (kind === "escaped") continue;
			if (kind === "outer") return { entries, end: m.index };
			const strStart = pos;
			const strEnd = stringEnd(text, strStart, depth, quote);
			const afterQuote = Math.min(strEnd + depth + 1, text.length);
			if (nested === 0) {
				if (pendingKey !== undefined) {
					const colonEnd = matchEnd(COLON_RE, text, pendingKey.closeEnd);
					if (colonEnd === m.index) {
						entries.push({ key: pendingKey.name, values: [[strStart, strEnd]] });
						pendingKey = undefined;
						pos = afterQuote;
						continue;
					}
				}
				const colonEnd = matchEnd(COLON_RE, text, afterQuote);
				if (colonEnd !== undefined) {
					const arrayEnd = matchEnd(ARRAY_RE, text, colonEnd);
					const keyName = text.slice(strStart, strEnd).toLowerCase();
					if (arrayEnd !== undefined) {
						entries.push({ key: keyName, values: arrayStringSpans(text, arrayEnd, depth) });
						pendingKey = undefined;
					} else {
						pendingKey = { name: keyName, closeEnd: afterQuote };
					}
				} else {
					pendingKey = undefined;
				}
			}
			pos = afterQuote;
		} else if (m[0] === "}") {
			if (nested === 0) return { entries, end: m.index };
			nested -= 1;
		} else {
			nested += 1;
		}
	}
}

function shouldMaskAuthValue(
	raw: string,
	redacted: string,
	authScheme: RegExp,
	isRef: (v: string) => boolean,
): boolean {
	if (raw === "" || raw === redacted) return false;
	const rest = raw.replace(authScheme, "");
	if (rest === "" || rest === redacted || isRef(rest)) return false;
	return rest.length >= AUTH_FLOOR;
}

/**
 * Replaces quoted `Authorization` array entries and HAR/Postman `name`/`key` + `value` header values with `redacted`.
 */
export function maskHarAuthorization(
	text: string,
	redacted: string,
	authScheme: RegExp,
	isRef: (value: string) => boolean,
): string {
	if (!/authorization/i.test(text)) return text;
	const spans: Array<[number, number]> = [];
	let floor = 0;
	let budget = 8 * text.length;
	NAME_RE.lastIndex = 0;
	for (let name = NAME_RE.exec(text); name !== null; name = NAME_RE.exec(text)) {
		const nameStart = name.index;
		const nameEnd = nameStart + name[0].length;
		const before = nameStart - 1;
		const quoted = before >= 0 && (text[before] === '"' || text[before] === "'");
		let depth = 0;
		let after = nameEnd;
		if (quoted) {
			while (before > depth && text[before - 1 - depth] === "\\") depth += 1;
			OPEN_RE.lastIndex = after;
			const close = OPEN_RE.exec(text);
			if (close === null || close[2] !== text[before] || (close[1]?.length ?? 0) !== depth) continue;
			after = close.index + close[0].length;
		}
		const colonEnd = matchEnd(COLON_RE, text, after);
		if (colonEnd !== undefined) {
			const arrayEnd = matchEnd(ARRAY_RE, text, colonEnd);
			if (arrayEnd !== undefined) {
				spans.push(...arrayStringSpans(text, arrayEnd, quoted ? depth : undefined));
			}
		} else if (quoted && budget > 0) {
			const quote = text[before] ?? "";
			const openStart = before - depth;
			const lead = text.slice(Math.max(0, openStart - 64), openStart);
			const keyMatch = PAIR_NAME_RE.exec(lead);
			if (keyMatch !== null && keyMatch[1] === quote && (keyMatch[2]?.length ?? 0) === depth) {
				const start = objectStart(text, floor, openStart, depth, quote);
				const { entries, end } = objectEntries(text, start, depth, quote);
				budget -= Math.max(0, end - start);
				const matchesThisName = entries.some(
					(entry) =>
						PAIR_NAME_KEYS.has(entry.key) &&
						entry.values.length === 1 &&
						entry.values[0]?.[0] === nameStart &&
						entry.values[0]?.[1] === nameEnd,
				);
				if (matchesThisName) {
					for (const entry of entries) {
						if (entry.key === "value") spans.push(...entry.values);
					}
				}
			}
		}
		floor = nameEnd;
	}
	if (spans.length === 0) return text;
	spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	let out = "";
	let copied = 0;
	for (const [start, end] of spans) {
		if (start < copied) continue;
		if (!shouldMaskAuthValue(text.slice(start, end), redacted, authScheme, isRef)) continue;
		out += text.slice(copied, start) + redacted;
		copied = end;
	}
	return copied === 0 ? text : out + text.slice(copied);
}
