// Text from a model or an outside source on its way into a chat post. Prompts, git and logs take it as it is.
import { escapeMrkdwn } from "../channel/text";

/**
 * Breaks `{{mention:…}}` tokens (the lanes' own, rendered before posting) and `<@…>` (a zero-width space: the adapter
 * finds pings by substring, even behind a backslash or inside embed text). Enough where no markdown is interpreted.
 */
export const unmention = (text: string): string =>
	text.replace(/\{\{mention:/gi, "{ {mention:").replaceAll("<@", "<@\u200b");

/** For a place in a message body where mrkdwn is read. */
export const chatText = (text: string): string => escapeMrkdwn(unmention(text));

/** For the inside of a backtick code span, where entities are shown literally and a backtick would end the span. */
export const codeText = (text: string): string => unmention(text).replaceAll("`", "'");

/** A quoted fragment on a plain line: its backticks cannot open a span that swallows what follows. */
export const quotedText = (text: string): string => chatText(text.replaceAll("`", "'"));
