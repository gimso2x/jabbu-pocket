// Inline-reply channels (`channels.discord.inlineReplyChannels`): the owner's root message there is answered in the
// channel body, as a reply to it, by the channel's one session — no thread — unless the owner asks to split it out.
import { isCommandText, originKeyForChannel } from "../core/normalize";
import type { DiscordChannel } from "./channel";
import type { DiscordChannelInfo } from "./transport";

/** Type of a plain text channel: what a message id is cached as, so the port reads it as "not a thread". */
const GUILD_TEXT = 0;
/** Message ids remembered as plain messages at most; the oldest is forgotten past it (a lookup then asks Discord once). */
const MARK_LIMIT = 1000;

/**
 * Whether one owner line asks for its own thread: "이건 따로 빼줘[: 작업]", "<작업>을 새 스레드에서 해줘", "split this into a
 * new thread", "do <task> in a new thread". Only a single line that states the request counts: a negation, a question,
 * a quoted or backticked example and a multi-line message do not.
 */
export function wantsThreadSplit(line: string): boolean {
	const text = line.trim();
	if (text === "" || text.includes("\n")) return false;
	// "이건 따로 빼줘: <작업>": the task after the colon is the owner's subject, not part of the request; only the request is judged.
	const head = SPLIT_WITH_TASK.exec(text)?.[1] ?? text;
	if (/[?？"'“”‘’「」『』`]/.test(head)) return false;
	if (/말고|말아|하지\s*마|없이|않|싫|\b(?:don't|do not|not|never|without|no need)\b/i.test(head)) return false;
	return SPLIT_REQUESTS.some((pattern) => pattern.test(text));
}

/**
 * Whether an owner message begins with a workflow slash command (e.g. `/superstack`, `/plan`, `/skill:review`)
 * so inline reply channels isolate it into its own Discord thread instead of polluting the main channel session.
 * Single-segment command tokens only: filesystem paths (`/home/user/...`, `/tmp/a.log`) never match because a
 * slash follows the first segment. Single-line questions and explicit body-only overrides stay in the main channel.
 */
export function startsWorkflowCommand(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed === "") return false;
	const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? "";
	if (!/^\/[a-z][a-z0-9:_-]*(?:\s|$)/i.test(firstLine)) return false;
	if (!trimmed.includes("\n") && /[?？]$/.test(trimmed)) return false;
	if (/(?:새\s*)?(?:스레드|쓰레드)\s*(?:말고|없이|하지\s*마)|본문에서/i.test(firstLine)) return false;
	return true;
}

/** Whether a root message in an inline-reply channel gets a thread of its own instead of the channel's session. */
const opensOwnThread = (text: string): boolean => wantsThreadSplit(text) || startsWorkflowCommand(text);

/** The request part of a "<따로 빼줘>: <작업>" line (the task after the colon is free text). */
const SPLIT_WITH_TASK =
	/^((?:이건|이거|이거는)?\s*(?:따로|별도로)\s*(?:빼|빼서\s*해|분리해)\s*(?:줘|주세요|줘요))\s*[:：]\s*\S/;

const THREAD_WORD = "(?:스레드|쓰레드)";
const ASK = "(?:줘|주세요|줘요)";
const END = "\\s*[.!]?$";
const SPLIT_REQUESTS: readonly RegExp[] = [
	new RegExp(
		`^(?:이건|이거|이거는)?\\s*(?:따로|별도로)\\s*(?:빼|빼서\\s*해|분리해)\\s*${ASK}(?:\\s*[:：]\\s*\\S.*|${END})`,
	),
	new RegExp(
		`^(?:이건|이거|이거는)?\\s*(?:(?:새|별도)\\s*)?${THREAD_WORD}\\s*(?:로|에)\\s*(?:따로\\s*)?(?:빼|분리해)\\s*${ASK}${END}`,
	),
	new RegExp(
		`^(?:.+?(?:은|는|을|를)\\s*)?(?:새|별도)\\s*${THREAD_WORD}\\s*(?:에서|로)\\s*(?:처리|진행|작업|답변)?\\s*해\\s*${ASK}${END}`,
	),
	/^(?:please\s+)?split\s+(?:this|that|it)\s+(?:out\s+)?(?:in)?to\s+a\s+new\s+thread[.!]?$/i,
	/^(?:please\s+)?do\s+.+?\s+in\s+a\s+new\s+thread[.!]?$/i,
];

/** The inline-reply channels: which root takes the channel session, and the plain-message marks that save lookups. */
export class InlineRoots {
	readonly #channels: ReadonlySet<string>;
	readonly #originOf: (platformMessageId: string) => string | undefined;
	readonly #port: Pick<DiscordChannel, "channelInfo" | "remember" | "forget" | "forgetMarks">;
	readonly #marked = new Set<string>();

	constructor(
		options:
			| { channels?: readonly string[] | undefined; originOf?: (platformMessageId: string) => string | undefined }
			| undefined,
		port: Pick<DiscordChannel, "channelInfo" | "remember" | "forget" | "forgetMarks">,
	) {
		this.#channels = new Set(options?.channels ?? []);
		this.#originOf = options?.originOf ?? (() => undefined);
		this.#port = port;
	}

	/**
	 * The channel origin a root owner message `text` is taken on, and the message is marked "not a thread" (its typing,
	 * status and answer need no lookup to know that); `undefined`: not an inline channel, or the owner asked for a thread.
	 * A message recorded before (a recovery reads it again) may have a thread by now, so Discord is asked first.
	 */
	async take(channelId: string, messageId: string, text: string): Promise<string | undefined> {
		if (!this.#channels.has(channelId) || opensOwnThread(text)) return undefined;
		if (this.originOf(channelId, messageId) === undefined || (await this.#hasNoChannel(messageId)))
			this.#mark(messageId);
		return originKeyForChannel(channelId, "channel", "discord");
	}

	/** Whether Discord has no thread for the message. A failed lookup is no answer: unmarked, the next read asks again. */
	async #hasNoChannel(messageId: string): Promise<boolean> {
		try {
			return (await this.#port.channelInfo(messageId, false)) === undefined;
		} catch {
			return false;
		}
	}

	/**
	 * Whether a root owner message runs in the channel's one session, so its intake keeps the channel's arrival order. A
	 * command always does, whatever its argument reads like. A recorded message counts by the origin it was recorded on:
	 * its edit follows it, whatever the text was fixed into.
	 */
	sharesSession(channelId: string, messageId: string, text: string): boolean {
		if (!this.#channels.has(channelId)) return false;
		const recorded = this.originOf(channelId, messageId);
		if (recorded === undefined) return isCommandText(text) || !opensOwnThread(text);
		return recorded === originKeyForChannel(channelId, "channel", "discord");
	}

	/** Drops the plain-message mark after another path (e.g. peer-mention thread promotion) opens a thread on it. */
	unmark(messageId: string): void {
		this.#marked.delete(messageId);
	}

	/**
	 * Drops every plain-message mark, in the port too: after a reconnect that did not resume, a thread may have
	 * replaced one while the gateway was down, so the next read asks Discord again instead of trusting the mark.
	 */
	forgetAllMarks(): void {
		this.#marked.clear();
		this.#port.forgetMarks();
	}

	/** The origin recorded for the message in `channelId`: a root's edit goes where the root went. */
	originOf(channelId: string, messageId: string): string | undefined {
		return this.#originOf(`${channelId}:${messageId}`);
	}

	/** A channel or thread the gateway reports: a thread opened from a marked message ends its mark. */
	remember(info: DiscordChannelInfo): void {
		this.#marked.delete(info.id);
		this.#port.remember(info);
	}

	#mark(messageId: string): void {
		this.#marked.delete(messageId);
		this.#marked.add(messageId);
		this.#port.remember({ id: messageId, type: GUILD_TEXT });
		const oldest = this.#marked.values().next().value;
		if (this.#marked.size > MARK_LIMIT && oldest !== undefined) {
			this.#marked.delete(oldest);
			this.#port.forget(oldest);
		}
	}
}
