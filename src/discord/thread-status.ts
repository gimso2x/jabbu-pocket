import type { MessageRef } from "../channel/port";
import { cutCodePointSafe } from "../channel/text";
import { type ThreadWord, withoutThreadWord, withThreadWord } from "../channel/thread-word";
import type { DiscordChannelInfo, DiscordTransport } from "./transport";

/** A `PATCH /channels/{id}` body: a thread's new name, its archived state, or both. */
export interface PatchChannelArgs {
	channelId: string;
	name?: string;
	archived?: boolean;
}

/** Discord's limit on a thread name. */
export const THREAD_NAME_MAX = 100;

/**
 * `current` with every state mark removed and the mark of `word` in front: the rest of the name (the owner's or the
 * model's wording) stays. `undefined` when that would leave no name (the caller keeps the title as it is).
 */
export function titledThreadName(current: string, word: ThreadWord): string | undefined {
	const base = withoutThreadWord(current);
	if (base === "") return undefined;
	return cutCodePointSafe(withThreadWord(word, base), THREAD_NAME_MAX);
}

/** The name a conversation thread opens with: `title` behind the working mark, cut to Discord's limit. */
export function workingThreadName(title: string): string {
	return cutCodePointSafe(withThreadWord("working", title), THREAD_NAME_MAX);
}

/**
 * A thread's name as a place: the owner's wording without the state mark (the raw name when nothing else is left). The
 * mark changes every turn, so a place that carried it would look new each turn and re-send the purpose memo.
 */
export function threadPlace(name: string): string {
	return withoutThreadWord(name) || name;
}

/**
 * The Discord side of `ChannelPort.setThreadStatus`: read the thread fresh, move its state mark in one PATCH, and
 * remember the name that landed.
 */
export function threadStatusOf(deps: {
	transport: DiscordTransport;
	remember(info: DiscordChannelInfo): void;
}): (ref: MessageRef, word: ThreadWord) => Promise<void> {
	return async (ref, word) => {
		const threadId = ref.threadId ?? ref.messageId;
		const info = await deps.transport.getChannel(threadId);
		const title = titledThreadName(info.name ?? "", word);
		if (title === undefined || title === info.name) return;
		await deps.transport.patchChannel({ channelId: threadId, name: title });
		deps.remember({ ...info, name: title });
	};
}
