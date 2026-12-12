const PIPE = "[|\\uFF5C]";
const GAP = "[\\u2581_\\s]*";
/** DeepSeek chat-template tool tokens (`<｜tool▁calls▁begin｜>`, ASCII-pipe and `__` variants seen from gateways) and DSML tags. */
const TOOL_TOKEN_SOURCE = [
	`<\\s*\\/?\\s*${PIPE}\\s*tool${GAP}(?:calls?|outputs?)${GAP}(?:begin|end)\\s*${PIPE}\\s*>`,
	`<\\s*\\/?\\s*${PIPE}\\s*tool${GAP}sep\\s*${PIPE}\\s*>`,
	`<\\s*\\/?\\s*${PIPE}\\s*DSML\\s*${PIPE}\\s*(?:tool_calls|invoke|parameter)\\b[^<>]*>`,
].join("|");
const TOOL_TOKEN = new RegExp(TOOL_TOKEN_SOURCE, "u");
const TOOL_TOKENS = new RegExp(TOOL_TOKEN_SOURCE, "gu");
const TOOL_OPEN = new RegExp(
	`<\\s*${PIPE}\\s*tool${GAP}calls?${GAP}begin\\s*${PIPE}\\s*>|<\\s*${PIPE}\\s*DSML\\s*${PIPE}\\s*(?:tool_calls|invoke)\\b`,
	"u",
);
const TOOL_CLOSES = new RegExp(
	`<\\s*\\/?\\s*${PIPE}\\s*tool${GAP}calls?${GAP}end\\s*${PIPE}\\s*>|<\\s*\\/\\s*${PIPE}\\s*DSML\\s*${PIPE}\\s*(?:tool_calls|invoke)\\s*>`,
	"gu",
);

/** Replaces a message that is only a leaked tool call (see {@link toolcallLeakKind}). */
export const TOOLCALL_LEAK_NOTICE = "⚠️ 모델이 도구 호출을 글로 내보내 가렸습니다 — 다시 보내 주세요.";

/** The leak shape that was found: `name_json`, `parse_error`, `command_i` (the whole body is one, replaced by the notice); `orphan_end` (a closing token with no opening one cut its argument JSON and nothing else was left, replaced); `mixed`: a leak-shaped line inside other text (logged, never cut). */
export type ToolcallLeakKind = "name_json" | "parse_error" | "command_i" | "orphan_end" | "mixed";
export type ToolcallLeakHandler = (leak: { kind: ToolcallLeakKind; raw: string }) => void;

const NAME_JSON = /^[A-Za-z_][\w.-]*(\{[\s\S]*\})$/u;

function parseObject(text: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		// catch-ok: not JSON means not a leaked call argument
		return undefined;
	}
}

/** Signature of a leaked tool call when `text` (a whole body or line, ends trimmed) is exactly one: `name{json}`, a JSON object with `__parseError`, or one with both `command` and `i`. */
function toolcallLeakKind(text: string): Exclude<ToolcallLeakKind, "orphan_end" | "mixed"> | undefined {
	const t = text.trim();
	const named = NAME_JSON.exec(t);
	if (named?.[1] !== undefined && parseObject(named[1]) !== undefined) return "name_json";
	const obj = t.startsWith("{") ? parseObject(t) : undefined;
	if (obj === undefined) return undefined;
	if ("__parseError" in obj) return "parse_error";
	return "command" in obj && "i" in obj ? "command_i" : undefined;
}

const NAME_HEAD = /[A-Za-z_]/u;
const NAME_TAIL = /[\w.-]/u;
/** The same whitespace set `String.prototype.trim` drops. */
const WHITESPACE = /\s/u;

/** Whether the `"` at `at` is a string-literal edge: not escaped, so an even number of `\` precedes it (scanning right to left). */
function isQuoteEdge(text: string, at: number): boolean {
	let slashes = 0;
	for (let k = at - 1; k >= 0 && text[k] === "\\"; k--) slashes++;
	return slashes % 2 === 0;
}

/** The `"` that opens the string literal the edge quote at `at` closes, or -1 when none is left. */
function stringOpenBefore(text: string, at: number): number {
	for (let k = at - 1; k >= 0; k--) if (text[k] === '"' && isQuoteEdge(text, k)) return k;
	return -1;
}

/** The `{` opening the object that the last `}` of `text` closes (braces inside string literals skipped), or -1 when none does. */
function lastObjectStart(text: string): number {
	let depth = 0;
	for (let at = text.length - 1; at >= 0; at--) {
		const c = text[at];
		if (c === "}") depth++;
		else if (c === "{") {
			depth--;
			if (depth === 0) return at;
		} else if (c === '"') {
			at = stringOpenBefore(text, at);
			if (at < 0) return -1;
		}
	}
	return -1;
}

/** The leftmost start of the `[A-Za-z_][\w.-]*` name glued to the `{` at `brace`, or -1 when no name precedes it. */
function nameStartBefore(text: string, brace: number): number {
	let at = brace;
	while (at > 0 && NAME_TAIL.test(text.charAt(at - 1))) at--;
	while (at < brace && !NAME_HEAD.test(text.charAt(at))) at++;
	return at === brace ? -1 : at;
}

/** The text with the argument JSON of every closing token that has no opening token before it cut (`{…}</｜tool▁call▁end｜>`, optionally led by the tool name). */
function cutOrphanArguments(text: string): { text: string; cut: boolean } {
	let out = text;
	let cut = false;
	for (const close of [...out.matchAll(TOOL_CLOSES)].reverse()) {
		// toolcallLeakKind 는 끝이 `}` 인 텍스트만 인정하므로, 아니면 후보를 훑지 않고 넘어간다(적대적 입력에서도 선형).
		let end = close.index;
		while (end > 0 && WHITESPACE.test(out.charAt(end - 1))) end--;
		if (out.charAt(end - 1) !== "}") continue;
		const before = out.slice(0, end);
		// 남은 텍스트 전체가 하나의 객체여야 후보가 되므로, 마지막 `}` 에 대응하는 `{` 하나만 검사하면 된다.
		const brace = lastObjectStart(before);
		if (brace === -1) continue;
		const name = nameStartBefore(before, brace);
		const named = name === -1 ? undefined : toolcallLeakKind(before.slice(name));
		const at = named === undefined ? brace : name;
		if (named === undefined && toolcallLeakKind(before.slice(brace)) === undefined) continue;
		out = before.slice(0, at) + out.slice(close.index);
		cut = true;
	}
	return { text: out, cut };
}

/** A line whose trailing `{…}` (after other text on the same line) parses as a leaked call argument: `command`+`i` or `__parseError`. Only those signatures qualify, so a legitimate JSON answer is untouched. */
function trailingLeakJson(line: string): string | undefined {
	const t = line.trimEnd();
	if (!t.endsWith("}")) return undefined;
	for (let at = t.indexOf("{"); at !== -1; at = t.indexOf("{", at + 1)) {
		const obj = parseObject(t.slice(at));
		if (obj !== undefined && ("__parseError" in obj || ("command" in obj && "i" in obj))) return t;
	}
	return undefined;
}

/** Whether any line outside code fences is exactly a leaked call (inline-code lines start with a backtick and never match), or ends with a leaked call's JSON after other text. */
function hasLeakLine(text: string): string | undefined {
	let fence: string | undefined;
	for (const line of text.split("\n")) {
		const mark = /^\s*(```|~~~)/u.exec(line)?.[1];
		if (mark !== undefined) {
			fence = fence === undefined ? mark : fence === mark ? undefined : fence;
			continue;
		}
		if (fence === undefined && (toolcallLeakKind(line) !== undefined || trailingLeakJson(line) !== undefined))
			return line.trim();
	}
	return undefined;
}

/**
 * The text without tool calls a model wrote instead of a structured call (a gateway that does not parse them hands
 * them back as text; no tool ran, and the owner must not get the markup). From the first opening token to the last
 * closing token after it — or to the end when none follows — is cut, then stray tokens; a closing token without an
 * opening one also cuts the argument JSON before it. A body that is wholly `name{json}`, a `__parseError` object or a
 * `command`+`i` object (not fenced, not alone-`command`), or only such arguments left to a closing token, becomes
 * {@link TOOLCALL_LEAK_NOTICE}. A leak-shaped line among other text stays and is only reported to `onLeak`. Text
 * without any of these is returned as is.
 */
export function stripToolCallMarkup(text: string, onLeak?: ToolcallLeakHandler): string {
	if (!TOOL_TOKEN.test(text)) {
		const kind = toolcallLeakKind(text);
		if (kind !== undefined) {
			onLeak?.({ kind, raw: text });
			return TOOLCALL_LEAK_NOTICE;
		}
		const line = hasLeakLine(text);
		if (line !== undefined) onLeak?.({ kind: "mixed", raw: line });
		return text;
	}
	let out = text;
	let orphanCut = false;
	const start = out.search(TOOL_OPEN);
	if (start !== -1) {
		const last = [...out.slice(start).matchAll(TOOL_CLOSES)].at(-1);
		const end = last?.index === undefined ? out.length : start + last.index + last[0].length;
		out = out.slice(0, start) + out.slice(end);
	} else ({ text: out, cut: orphanCut } = cutOrphanArguments(out));
	out = out.replace(TOOL_TOKENS, "").trim();
	if (orphanCut && out === "") {
		onLeak?.({ kind: "orphan_end", raw: text });
		return TOOLCALL_LEAK_NOTICE;
	}
	const line = hasLeakLine(out);
	if (line !== undefined) onLeak?.({ kind: "mixed", raw: line });
	return out;
}
