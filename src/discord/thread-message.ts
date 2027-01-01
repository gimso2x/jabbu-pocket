import type { ThreadMessage } from "../core/mailbox-thread-context";
import { snowflakeTime } from "./backfill";
import { embedText } from "./message-ref";
import type { DiscordMessageEvent } from "./transport";

/** A Discord message as the mailbox's thread context reads it (`ts` is the message id). */
export function threadMessage(message: DiscordMessageEvent): ThreadMessage {
	return {
		ts: message.id,
		text: message.content,
		embedded: (message.embeds ?? [])
			.map(embedText)
			.filter((part) => part !== "")
			.join("\n"),
		user: message.author.id,
		botId: message.author.bot === true ? message.author.id : undefined,
		at: snowflakeTime(message.id),
	};
}
