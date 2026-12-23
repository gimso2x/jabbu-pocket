// Text from a model or an outside source on its way into a chat post. Prompts, git and logs take it as it is.
import { escapeMrkdwn } from "../channel/text";

/**
 * Breaks `{{mention:…}}` tokens (the lanes' own, rendered before posting) and, with a zero-width space, every place a
 * `<@…>` stands or the adapter's conversion would build one (`&lt;@…>`, `<<!x|@…>>`, `<!x|<>@…>`): it finds pings by substring, even
 * behind a backslash or inside embed text. Enough where the text is shown as typed.
 */
export const unmention = (text: string): string =>
	text.replace(/\{\{mention:/gi, "{ {mention:").replace(/(?:<|&lt;|>)(?=@)|\|(?=\s*@)/g, "$&\u200b");

/** End of the code span opened by `run` just before `from`, or -1: closed as the adapter does, on the same line below three. */
function spanEnd(text: string, from: number, run: string): number {
	const marks = /`+|\n/g;
	marks.lastIndex = from;
	for (let mark = marks.exec(text); mark !== null; mark = marks.exec(text)) {
		if (mark[0] === run) return marks.lastIndex;
		if (mark[0] === "\n" && run.length < 3) return -1;
	}
	return -1;
}

/** `convert` on the text outside backtick spans; a run length that found no closer is not searched for again. */
function outsideSpans(text: string, convert: (plain: string) => string): string {
	const marks = /\\[^\n]|`+|\n/g;
	const unclosed = new Set<number>();
	let out = "";
	let last = 0;
	for (let mark = marks.exec(text); mark !== null; mark = marks.exec(text)) {
		const run = mark[0];
		if (run === "\n") {
			unclosed.delete(1);
			unclosed.delete(2);
		} else if (run[0] === "`" && !unclosed.has(run.length)) {
			const end = spanEnd(text, marks.lastIndex, run);
			if (end < 0) {
				unclosed.add(run.length);
				continue;
			}
			out += convert(text.slice(last, mark.index)) + text.slice(mark.index, end);
			last = end;
			marks.lastIndex = end;
		}
	}
	return out + convert(text.slice(last));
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
