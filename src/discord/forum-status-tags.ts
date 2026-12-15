import { MAX_POST_TAGS } from "./forum-tags";
import type { DiscordChannelInfo } from "./transport";

/** Lane state words a forum's tag can show; the name comparison ignores case. */
const STATUS_WORDS = ["working", "waiting", "done"] as const;

/**
 * A forum post's tags with only the state tag swapped to `word`, in the place the old one had: the owner's tags and
 * the moderated ones stay as they are. `undefined` when the forum has no unmoderated tag named `word` (deliberately
 * no change), when the swap would push a tag out of the 5-tag cap, or when the tags would not change.
 */
export function nextForumStatusTags(
	forum: DiscordChannelInfo,
	currentApplied: readonly string[] | undefined,
	word: "working" | "waiting" | "done",
): string[] | undefined {
	const tags = forum.availableTags ?? [];
	const id = tags.find((tag) => !tag.moderated && tag.name.toLowerCase() === word)?.id;
	if (id === undefined) return undefined;
	const stateIds = new Set(
		tags
			.filter((tag) => !tag.moderated && (STATUS_WORDS as readonly string[]).includes(tag.name.toLowerCase()))
			.map((tag) => tag.id),
	);
	const current = currentApplied ?? [];
	const next: string[] = [];
	let placed = false;
	for (const tagId of current) {
		if (!stateIds.has(tagId)) next.push(tagId);
		else if (!placed) {
			next.push(id);
			placed = true;
		}
	}
	if (!placed) next.push(id);
	if (next.length > MAX_POST_TAGS) return undefined;
	return next.length === current.length && next.every((tagId, index) => tagId === current[index]) ? undefined : next;
}

/** The forum's unmoderated `working` tag, if it has one: a lane post opens with it. */
export function initialWorkingTagId(forum: DiscordChannelInfo): string | undefined {
	return (forum.availableTags ?? []).find((tag) => !tag.moderated && tag.name.toLowerCase() === "working")?.id;
}
