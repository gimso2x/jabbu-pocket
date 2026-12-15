/** One tag a forum offers (`available_tags`); a `moderated` tag can only be applied by members with Manage Threads. */
export interface ForumTag {
	id: string;
	name: string;
	moderated: boolean;
}

/** Most tags Discord lets one forum post carry. */
export const MAX_POST_TAGS = 5;

/** `POST /channels/{forum}/threads`: a forum post (a thread whose first message is `content`). */
export interface CreateForumPostArgs {
	channelId: string;
	/** 1–100 characters. */
	name: string;
	content: string;
	appliedTags?: readonly string[] | undefined;
}

/** The string ids a post's `applied_tags` carries; anything that is not an array of strings gives none. */
export function parseAppliedTags(value: unknown): string[] {
	return Array.isArray(value) ? (value as unknown[]).filter((id): id is string => typeof id === "string") : [];
}

/** The well-formed entries of a channel's `available_tags`; anything that is not an array gives none. */
export function parseForumTags(value: unknown): ForumTag[] {
	if (!Array.isArray(value)) return [];
	const tags: ForumTag[] = [];
	for (const entry of value as unknown[]) {
		const tag = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
		if (typeof tag.id === "string" && typeof tag.name === "string")
			tags.push({ id: tag.id, name: tag.name, moderated: tag.moderated === true });
	}
	return tags;
}
