import type { MessageRef } from "../channel/port";
import { cutCodePointSafe } from "../channel/text";
import type { DiscordChannelInfo, DiscordTransport } from "./transport";

/** A `PATCH /channels/{id}` body: a thread's new name, its archived state, or both. */
export interface PatchChannelArgs {
	channelId: string;
	name?: string;
	archived?: boolean;
}

/** Discord's limit on a thread name. */
export const THREAD_NAME_MAX = 100;

/** Lane state words a thread name may start with; the hub replaces whichever is there. */
const WORDS = ["[working] ", "[waiting] ", "[done] "] as const;

/**
 * `current` with every lane state word removed and `word` in front: the rest of the name (the owner's or the model's
 * wording) stays. `undefined` when that would leave no name (the caller keeps the title as it is).
 */
export function titledThreadName(current: string, word: "working" | "waiting" | "done"): string | undefined {
	let base = current;
	let hit = WORDS.find((known) => base.startsWith(known));
	while (hit !== undefined) {
		base = base.slice(hit.length);
		hit = WORDS.find((known) => base.startsWith(known));
	}
	base = base.trim();
	if (base === "") return undefined;
	return cutCodePointSafe(`[${word}] ${base}`, THREAD_NAME_MAX);
}

/** The Discord side of `ChannelPort.setThreadStatus`: read the name fresh, replace the word, remember the new name. */
export function threadStatusOf(deps: {
	transport: DiscordTransport;
	remember(info: DiscordChannelInfo): void;
}): (ref: MessageRef, word: "working" | "waiting" | "done") => Promise<void> {
	return async (ref, word) => {
		const threadId = ref.threadId ?? ref.messageId;
		const info = await deps.transport.getChannel(threadId);
		const current = info.name ?? "";
		const title = titledThreadName(current, word);
		if (title === undefined || title === current) return;
		await deps.transport.patchChannel({ channelId: threadId, name: title });
		deps.remember({ ...info, name: title });
	};
}
