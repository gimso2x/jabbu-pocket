const PIPE = "[|\\uFF5C]";
const PIPES = `(?:${PIPE}\\s*)+`;
const GAP = "[\\u2581_\\s]*";
/** `calls`/`call`, repeated when a gateway garbles it (`tool▁calls▁calls▁end`). */
const CALLS = `(?:calls?${GAP})+`;
/** The pipes before `tool`: a gateway sometimes drops them (`<\n\ntool▁calls▁begin｜>`); the closing pipe stays required. */
const LEAD = `(?:${PIPE}\\s*)*`;
/** DeepSeek chat-template tool tokens (`<｜tool▁calls▁begin｜>`, ASCII-pipe, doubled-pipe/newline, dropped leading pipe, `cend` and repeated-`calls` typos, a bare `<｜tool▁call｜>` opener, and `__` variants seen from gateways), DSML tags, and a token cut off at the end of the text (`…<｜`). */
const TOOL_TOKEN_SOURCE = [
	`<\\s*\\/?\\s*${LEAD}tool${GAP}(?:${CALLS}|outputs?${GAP})(?:begin|c?end)?\\s*${PIPES}>`,
	`<\\s*\\/?\\s*${LEAD}tool${GAP}sep\\s*${PIPES}>`,
	`<\\s*\\/?\\s*${PIPES}DSML\\s*${PIPES}(?:tool_calls|invoke|parameter)\\b[^<>]*>`,
	`<\\s*${PIPES}$`,
].join("|");
const TOOL_TOKEN = new RegExp(TOOL_TOKEN_SOURCE, "u");
const TOOL_TOKENS = new RegExp(TOOL_TOKEN_SOURCE, "gu");
/** An opening token: `begin`, or a bare `<｜tool▁call｜>`/`<｜tool▁calls｜>` (no `begin`/`end`) that DeepSeek emits in place of one. */
const TOOL_OPEN = new RegExp(
	`<\\s*${LEAD}tool${GAP}${CALLS}(?:begin)?\\s*${PIPES}>|<\\s*${PIPES}DSML\\s*${PIPES}(?:tool_calls|invoke)\\b`,
	"u",
);
const TOOL_CLOSES = new RegExp(
	`<\\s*\\/?\\s*${LEAD}tool${GAP}${CALLS}c?end\\s*${PIPES}>|<\\s*\\/\\s*${PIPES}DSML\\s*${PIPES}(?:tool_calls|invoke)\\s*>`,
	"gu",
);

/** Replaces a message that is only a leaked tool call (see {@link toolcallLeakKind}). */
export const TOOLCALL_LEAK_NOTICE = "⚠️ 모델이 도구 호출을 글로 내보내 가렸습니다 — 다시 보내 주세요.";

/** The leak shape that was found: `name_json`, `parse_error`, `command_i`, `truncated_json` (the whole body is one, replaced by the notice); `orphan_end` (a closing token with no opening one cut its argument JSON and nothing else was left, replaced); `leak_line`: a line of its own among other text that is a tool call (see {@link isCallLine}), cut; `mixed`: any other leak-shaped line inside other text (logged, never cut). */
export type ToolcallLeakKind =
	| "name_json"
	| "parse_error"
	| "command_i"
	| "truncated_json"
	| "orphan_end"
	| "leak_line"
	| "mixed";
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

/** Signature of a leaked tool call when `text` (a whole body or line, ends trimmed) is exactly one: `name{json}`, a JSON object with `__parseError`, one with both `command` and `i`, or a truncated JSON string-value tail ending with known tool-call fields. */
function toolcallLeakKind(text: string): Exclude<ToolcallLeakKind, "orphan_end" | "mixed"> | undefined {
	const t = text.trim();
	const named = NAME_JSON.exec(t);
	if (named?.[1] !== undefined && parseObject(named[1]) !== undefined) return "name_json";
	const obj = t.startsWith("{") ? parseObject(t) : undefined;
	if (obj !== undefined) {
		if ("__parseError" in obj) return "parse_error";
		return "command" in obj && "i" in obj ? "command_i" : undefined;
	}
	if (!t.endsWith("}")) return undefined;
	const tail = parseObject(`{"_":"${t}`);
	if (tail === undefined) return undefined;
	if (
		"__parseError" in tail ||
		typeof tail.i === "string" ||
		((tail.language === "js" || tail.language === "py") && ("title" in tail || "timeout" in tail))
	)
		return "truncated_json";
	return undefined;
}

/** The text with the argument JSON of every closing token that has no opening token before it cut (`{…}</｜tool▁call▁end｜>`, optionally led by the tool name, or a leaked call immediately following a stray closing token). */
function cutOrphanArguments(text: string): { text: string; cut: boolean } {
	let out = text;
	let cut = false;
	for (const close of [...out.matchAll(TOOL_CLOSES)].reverse()) {
		const afterIdx = close.index + close[0].length;
		if (toolcallLeakKind(out.slice(afterIdx)) !== undefined) {
			out = out.slice(0, afterIdx);
			cut = true;
		}
		const before = out.slice(0, close.index);
		for (const open of before.matchAll(/(?:[A-Za-z_][\w.-]*)?\{/gu)) {
			if (toolcallLeakKind(before.slice(open.index)) === undefined) continue;
			out = before.slice(0, open.index) + out.slice(close.index);
			cut = true;
			break;
		}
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

/** Whether `line` alone is an omp tool call: a `command`+`i` or `__parseError` object, or `name{json}` whose JSON carries the string `i` every omp tool takes or eval's `code`+`language`. A plain `name{json}` line (`config{"a":1}`) is not. */
function isCallLine(line: string): boolean {
	const kind = toolcallLeakKind(line);
	if (kind === "command_i" || kind === "parse_error") return true;
	if (kind !== "name_json") return false;
	const obj = parseObject(NAME_JSON.exec(line.trim())?.[1] ?? "");
	return (
		obj !== undefined &&
		(typeof obj.i === "string" || (typeof obj.code === "string" && typeof obj.language === "string"))
	);
}

/** `text` without its tool-call lines outside code fences (each reported as `leak_line`; inline-code lines start with a backtick and never match), and the first remaining line outside fences that is leak-shaped or ends with a leaked call's JSON after other text (reported as `mixed` by the caller). */
function sweepLeakLines(text: string, onLeak?: ToolcallLeakHandler): { text: string; mixed?: string } {
	let fence: string | undefined;
	let mixed: string | undefined;
	const lines = text.split("\n");
	const kept: string[] = [];
	for (const line of lines) {
		const mark = /^\s*(```|~~~)/u.exec(line)?.[1];
		if (mark !== undefined) fence = fence === undefined ? mark : fence === mark ? undefined : fence;
		else if (fence === undefined && isCallLine(line)) {
			onLeak?.({ kind: "leak_line", raw: line.trim() });
			continue;
		} else if (
			fence === undefined &&
			mixed === undefined &&
			(toolcallLeakKind(line) !== undefined || trailingLeakJson(line) !== undefined)
		)
			mixed = line.trim();
		kept.push(line);
	}
	return { text: kept.length === lines.length ? text : kept.join("\n").trim(), mixed };
}

/**
 * The text without tool calls a model wrote instead of a structured call (a gateway that does not parse them hands
 * them back as text; no tool ran, and the owner must not get the markup). From the first opening token to the last
 * closing token after it — or to the end when none follows — is cut, then stray tokens; a closing token without an
 * opening one also cuts the argument JSON before it. A body that is wholly `name{json}`, a `__parseError` object or a
 * `command`+`i` object (not fenced, not alone-`command`), or only such arguments left to a closing token, becomes
 * {@link TOOLCALL_LEAK_NOTICE}. A tool-call line of its own among other text is cut (a body left empty becomes the
 * notice); any other leak-shaped line stays and is only reported to `onLeak`. Text without any of these is returned
 * as is.
 */
export function stripToolCallMarkup(text: string, onLeak?: ToolcallLeakHandler): string {
	if (!TOOL_TOKEN.test(text)) {
		const kind = toolcallLeakKind(text);
		if (kind !== undefined) {
			onLeak?.({ kind, raw: text });
			return TOOLCALL_LEAK_NOTICE;
		}
		return sweptOrNotice(text, onLeak);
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
	return sweptOrNotice(out, onLeak);
}

/** `text` after {@link sweepLeakLines}, reporting the `mixed` line; the notice when only cut lines were there. */
function sweptOrNotice(text: string, onLeak?: ToolcallLeakHandler): string {
	const swept = sweepLeakLines(text, onLeak);
	if (swept.mixed !== undefined) onLeak?.({ kind: "mixed", raw: swept.mixed });
	return swept.text === "" && text.trim() !== "" ? TOOLCALL_LEAK_NOTICE : swept.text;
}
