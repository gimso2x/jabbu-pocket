import { parseObject } from "./rpc-stream";

const PIPE = "[|\\uFF5C]";
const PIPES = `(?:${PIPE}\\s*)+`;
const GAP = "[\\u2581_\\s]*";
const CALLS = `(?:calls?${GAP})+`;
/** DeepSeek chat-template tool tokens (`<｜tool▁calls▁begin｜>`, ASCII-pipe, doubled-pipe/newline, dropped leading pipe, `cend` and repeated-`calls` typos, a bare `<｜tool▁call｜>` opener, and `__` variants seen from gateways), DSML tags, and a token cut off at the end of the text (`…<｜`). */
const TOOL_TOKENS = new RegExp(
	[
		`<\\s*\\/?\\s*(?:${PIPES})?tool${GAP}(?:(?:${CALLS}|outputs?${GAP})(?:begin|c?end)?|sep)\\s*${PIPES}>`,
		`<\\s*\\/?\\s*${PIPES}DSML\\s*${PIPES}(?:tool_calls|invoke|parameter)\\b[^<>]*>`,
		`<\\s*${PIPES}$`,
	].join("|"),
	"gu",
);
const TOOL_OPEN = new RegExp(
	`<\\s*(?:${PIPES})?tool${GAP}${CALLS}(?:begin)?\\s*${PIPES}>|<\\s*${PIPES}DSML\\s*${PIPES}(?:tool_calls|invoke)\\b`,
	"u",
);
const TOOL_CLOSES = new RegExp(
	`<\\s*\\/?\\s*(?:${PIPES})?tool${GAP}${CALLS}c?end\\s*${PIPES}>|<\\s*\\/\\s*${PIPES}DSML\\s*${PIPES}(?:tool_calls|invoke)\\s*>`,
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
const nameArgs = (t: string) => parseObject(NAME_JSON.exec(t)?.[1] ?? "");

/** Signature of a leaked tool call when `text` (a whole body or line, ends trimmed) is exactly one: `name{json}`, a JSON object with `__parseError`, one with both `command` and `i`, or a truncated JSON string-value tail ending with known tool-call fields. */
function toolcallLeakKind(text: string): Exclude<ToolcallLeakKind, "orphan_end" | "mixed"> | undefined {
	const t = text.trim();
	if (nameArgs(t) !== undefined) return "name_json";
	const obj = t.startsWith("{") ? parseObject(t) : undefined;
	if (obj !== undefined)
		return "__parseError" in obj ? "parse_error" : "command" in obj && "i" in obj ? "command_i" : undefined;
	const tail = t.endsWith("}") ? parseObject(`{"_":"${t}`) : undefined;
	const isEval = tail?.language === "js" || tail?.language === "py";
	return tail !== undefined &&
		("__parseError" in tail || typeof tail.i === "string" || (isEval && ("title" in tail || "timeout" in tail)))
		? "truncated_json"
		: undefined;
}

/** The text with the argument JSON of every closing token that has no opening token before it cut (`{…}</｜tool▁call▁end｜>`, optionally led by the tool name, or a leaked call immediately following a stray closing token). */
function cutOrphanArguments(text: string): string {
	let out = text;
	for (const close of [...out.matchAll(TOOL_CLOSES)].reverse()) {
		const afterIdx = close.index + close[0].length;
		if (toolcallLeakKind(out.slice(afterIdx)) !== undefined) out = out.slice(0, afterIdx);
		const before = out.slice(0, close.index);
		const open = [...before.matchAll(/(?:[A-Za-z_][\w.-]*)?\{/gu)].find(
			(m) => toolcallLeakKind(before.slice(m.index)) !== undefined,
		);
		if (open !== undefined) out = before.slice(0, open.index) + out.slice(close.index);
	}
	return out;
}
const isCallKind = (kind: ReturnType<typeof toolcallLeakKind>) => kind === "command_i" || kind === "parse_error";

/** Whether `line` alone is an omp tool call: a `command`+`i` or `__parseError` object (a legitimate JSON answer never has them), or `name{json}` whose JSON carries the string `i` every omp tool takes or eval's `code`+`language`. A plain `name{json}` line (`config{"a":1}`) is not. */
function isCallLine(line: string): boolean {
	const obj = nameArgs(line.trim());
	if (obj === undefined) return isCallKind(toolcallLeakKind(line));
	return typeof obj.i === "string" || (typeof obj.code === "string" && typeof obj.language === "string");
}
/** Whether a line has a leaked call's JSON trailing other text, or is leak-shaped itself. */
function isLeakShaped(line: string): boolean {
	return (
		toolcallLeakKind(line) !== undefined ||
		[...line.matchAll(/\{/gu)].some((open) => isCallKind(toolcallLeakKind(line.slice(open.index))))
	);
}

/** `text` without its tool-call lines outside code fences (each reported as `leak_line`; inline-code lines start with a backtick and never match); a leak-shaped or trailing-leak line left outside fences is reported as `mixed`. The notice when only cut lines were there. */
function sweepLeakLines(text: string, onLeak?: ToolcallLeakHandler): string {
	let fence: string | undefined;
	let mixed: string | undefined;
	const lines = text.split("\n");
	const kept = lines.filter((line) => {
		const mark = /^\s*(```|~~~)/u.exec(line)?.[1];
		if (mark !== undefined) fence = fence === undefined ? mark : fence === mark ? undefined : fence;
		else if (fence === undefined && isCallLine(line)) {
			onLeak?.({ kind: "leak_line", raw: line.trim() });
			return false;
		} else if (fence === undefined && isLeakShaped(line)) mixed ??= line.trim();
		return true;
	});
	if (mixed !== undefined) onLeak?.({ kind: "mixed", raw: mixed });
	const out = kept.length === lines.length ? text : kept.join("\n").trim();
	return out === "" && text.trim() !== "" ? TOOLCALL_LEAK_NOTICE : out;
}

/**
 * The text without tool calls a model wrote instead of a structured call (no tool ran): opening token to the last
 * closing token after it is cut, then stray tokens, then a closing token's orphan argument JSON. A body that is
 * wholly a leaked call becomes {@link TOOLCALL_LEAK_NOTICE}; a tool-call line among other text is cut; any other
 * leak-shaped line stays and is only reported to `onLeak`.
 */
export function stripToolCallMarkup(text: string, onLeak?: ToolcallLeakHandler): string {
	if (text.search(TOOL_TOKENS) === -1) {
		const kind = toolcallLeakKind(text);
		if (kind === undefined) return sweepLeakLines(text, onLeak);
		onLeak?.({ kind, raw: text });
		return TOOLCALL_LEAK_NOTICE;
	}
	let out = text;
	const start = out.search(TOOL_OPEN);
	if (start !== -1) {
		const last = [...out.slice(start).matchAll(TOOL_CLOSES)].at(-1);
		const end = last?.index === undefined ? out.length : start + last.index + last[0].length;
		out = out.slice(0, start) + out.slice(end);
	} else out = cutOrphanArguments(out);
	const cleaned = out.replace(TOOL_TOKENS, "").trim();
	if (cleaned === "" && start === -1 && out !== text) {
		onLeak?.({ kind: "orphan_end", raw: text });
		return TOOLCALL_LEAK_NOTICE;
	}
	return sweepLeakLines(cleaned, onLeak);
}
