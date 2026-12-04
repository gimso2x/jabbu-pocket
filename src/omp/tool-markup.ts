const PIPE = "[|\\uFF5C]";
const GAP = "[\\u2581_\\s]*";
/** DeepSeek chat-template tool tokens (`<｜tool▁calls▁begin｜>`, ASCII-pipe and `__` variants seen from gateways) and DSML tags. */
const TOOL_TOKEN_SOURCE = [
	`<\\s*${PIPE}\\s*tool${GAP}(?:calls?|outputs?)${GAP}(?:begin|end)\\s*${PIPE}\\s*>`,
	`<\\s*${PIPE}\\s*tool${GAP}sep\\s*${PIPE}\\s*>`,
	`<\\s*\\/?\\s*${PIPE}\\s*DSML\\s*${PIPE}\\s*(?:tool_calls|invoke|parameter)\\b[^<>]*>`,
].join("|");
const TOOL_TOKEN = new RegExp(TOOL_TOKEN_SOURCE, "u");
const TOOL_TOKENS = new RegExp(TOOL_TOKEN_SOURCE, "gu");
const TOOL_OPEN = new RegExp(
	`<\\s*${PIPE}\\s*tool${GAP}calls?${GAP}begin\\s*${PIPE}\\s*>|<\\s*${PIPE}\\s*DSML\\s*${PIPE}\\s*(?:tool_calls|invoke)\\b`,
	"u",
);
const TOOL_CLOSES = new RegExp(
	`<\\s*${PIPE}\\s*tool${GAP}calls?${GAP}end\\s*${PIPE}\\s*>|<\\s*\\/\\s*${PIPE}\\s*DSML\\s*${PIPE}\\s*(?:tool_calls|invoke)\\s*>`,
	"gu",
);

/**
 * The text without tool calls a model wrote as chat-template markup instead of a structured call (a gateway that does
 * not parse them hands them back as text; no tool ran, and the owner must not get the markup). From the first opening
 * token to the last closing token after it — or to the end when none follows — is cut, then stray tokens; text without
 * such tokens is returned as is.
 */
export function stripToolCallMarkup(text: string): string {
	if (!TOOL_TOKEN.test(text)) return text;
	let out = text;
	const start = out.search(TOOL_OPEN);
	if (start !== -1) {
		const last = [...out.slice(start).matchAll(TOOL_CLOSES)].at(-1);
		const end = last?.index === undefined ? out.length : start + last.index + last[0].length;
		out = out.slice(0, start) + out.slice(end);
	}
	return out.replace(TOOL_TOKENS, "").trim();
}
