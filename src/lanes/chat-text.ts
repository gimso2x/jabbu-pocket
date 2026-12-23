// Text from a model or an outside source on its way into a chat post. Prompts, git and logs take it as it is.
import { escapeMrkdwn } from "../channel/text";

/**
 * Breaks `{{mention:…}}` tokens (the lanes' own, rendered before posting) and, with a zero-width space, every `<` or
 * `&lt;` that opens a `<@…>`, `<!…>` or `<#…>` token: the adapter finds pings by substring, even behind a backslash or
 * inside embed text, and its conversion of `<!x|label>` and `&lt;` can build one. Enough where the text is shown as typed.
 */
export const unmention = (text: string): string =>
	text.replace(/\{\{mention:/gi, "{ {mention:").replace(/(?:<|&lt;)(?=[@!#])/g, "$&\u200b");

/** `convert` on the text outside backtick spans: a run of backticks closes at the next run as long as itself. */
function outsideSpans(text: string, convert: (plain: string) => string): string {
	const parts = text.split(/(`+)/);
	const unclosed = new Set<number>();
	let out = "";
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i] as string;
		if (i % 2 === 0) {
			out += convert(part);
			continue;
		}
		let close = unclosed.has(part.length) ? parts.length : i + 2;
		while (close < parts.length && parts[close] !== part) close += 2;
		if (close >= parts.length) {
			unclosed.add(part.length);
			out += part;
			continue;
		}
		out += parts.slice(i, close + 1).join("");
		i = close;
	}
	return out;
}

/** For a place in a message body where mrkdwn is read. The adapter leaves code spans alone, so they stay unescaped. */
export const chatText = (text: string): string => outsideSpans(unmention(text), escapeMrkdwn);

/**
 * For the inside of a backtick code span, where entities are shown literally and a backtick would end the span; also for
 * an approval summary, which the ledger keeps and a later prompt may quote.
 */
export const codeText = (text: string): string => unmention(text).replaceAll("`", "'");

/** A quoted fragment on a plain line: its backticks cannot open a span that swallows what follows. */
export const quotedText = (text: string): string => chatText(text.replaceAll("`", "'"));
