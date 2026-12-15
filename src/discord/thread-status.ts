import { DiscordCallError } from "../channel/discord-errors";
import type { MessageRef } from "../channel/port";
import { cutCodePointSafe } from "../channel/text";
import { nextForumStatusTags } from "./forum-status-tags";
import type { DiscordChannelInfo, DiscordTransport } from "./transport";

/** A `PATCH /channels/{id}` body: a thread's new name, its archived state, its applied forum tags, or a mix. */
export interface PatchChannelArgs {
	channelId: string;
	name?: string;
	archived?: boolean;
	appliedTags?: string[];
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
	const base = withoutThreadWord(current);
	if (base === "") return undefined;
	return cutCodePointSafe(`[${word}] ${base}`, THREAD_NAME_MAX);
}

/** The name a conversation thread opens with: `title` behind the `[working]` word, cut to Discord's limit. */
export function workingThreadName(title: string): string {
	return cutCodePointSafe(`[working] ${title}`, THREAD_NAME_MAX);
}

/**
 * `name` without a leading lane state word. The place a turn sees is the owner's wording: the word changes every turn
 * and would otherwise look like a new place each time.
 */
export function withoutThreadWord(name: string): string {
	let base = name;
	let hit = WORDS.find((known) => base.startsWith(known));
	while (hit !== undefined) {
		base = base.slice(hit.length);
		hit = WORDS.find((known) => base.startsWith(known));
	}
	return base.trim();
}

/**
 * A thread's name as a place: the owner's wording without the state word (the raw name when nothing else is left). The
 * word changes every turn, so a place that carried it would look new each turn and re-send the purpose memo.
 */
export function threadPlace(name: string): string {
	return withoutThreadWord(name) || name;
}

/** A tag change Discord refused for the tags themselves (a deleted tag id, no Manage Threads). */
function tagRefusal(err: unknown): boolean {
	return err instanceof DiscordCallError && err.kind === "definitive" && (err.status === 400 || err.status === 403);
}

/**
 * The Discord side of `ChannelPort.setThreadStatus`: read the thread fresh, move its lane state word and — in a forum
 * post — its state tag in one PATCH, and remember what actually landed. A PATCH carrying tags that Discord refuses as
 * a whole is retried once as the name alone, so a forum whose tag was deleted still shows the state in the title.
 */
export function threadStatusOf(deps: {
	transport: DiscordTransport;
	remember(info: DiscordChannelInfo): void;
	channelInfo?(id: string): Promise<DiscordChannelInfo | undefined>;
}): (ref: MessageRef, word: "working" | "waiting" | "done") => Promise<void> {
	return async (ref, word) => {
		const threadId = ref.threadId ?? ref.messageId;
		const info = await deps.transport.getChannel(threadId);
		const current = info.name ?? "";
		const title = titledThreadName(current, word);
		const titleChanged = title !== undefined && title !== current;
		// Called on `deps` (not destructured) so the cache's `this` binding survives; a failed read is no tags.
		const parent =
			info.parentId === undefined ? undefined : await deps.channelInfo?.(info.parentId).catch(() => undefined);
		const nextTags = parent === undefined ? undefined : nextForumStatusTags(parent, info.appliedTags, word);
		if (!titleChanged && nextTags === undefined) return;
		let applied: string[] | undefined = nextTags;
		if (titleChanged && title !== undefined && nextTags !== undefined) {
			try {
				await deps.transport.patchChannel({ channelId: threadId, name: title, appliedTags: nextTags });
			} catch (err) {
				if (!tagRefusal(err)) throw err;
				await deps.transport.patchChannel({ channelId: threadId, name: title });
				applied = undefined;
			}
		} else {
			await deps.transport.patchChannel({
				channelId: threadId,
				...(titleChanged && title !== undefined ? { name: title } : {}),
				...(nextTags === undefined ? {} : { appliedTags: nextTags }),
			});
		}
		deps.remember({
			...info,
			...(titleChanged && title !== undefined ? { name: title } : {}),
			...(applied === undefined ? {} : { appliedTags: [...applied] }),
		});
	};
}
