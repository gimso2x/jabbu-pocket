import { DiscordCallError } from "../channel/discord-errors";
import type { MessageRef } from "../channel/port";
import { cutCodePointSafe } from "../channel/text";
import type { Logger } from "../log";
import { mrkdwnToDiscord } from "./format";
import { forumAudienceMismatch } from "./forum-audience";
import { initialWorkingTagId } from "./forum-status-tags";
import { type ForumTag, MAX_POST_TAGS } from "./forum-tags";
import { THREAD_NAME_MAX } from "./thread-status";
import { type DiscordChannelInfo, type DiscordTransport, MESSAGE_CONTENT_LIMIT } from "./transport";

/** `REQUIRE_TAG` channel flag: every post in the forum needs at least one tag. */
const REQUIRE_TAG = 1 << 4;

/** True for a forum (type 15) or media (16) channel. */
export function isForumChannel(info: DiscordChannelInfo): boolean {
	return info.type === 15 || info.type === 16;
}

/** True when the forum demands a tag on every post. */
export function requiresTag(info: DiscordChannelInfo): boolean {
	return ((info.flags ?? 0) & REQUIRE_TAG) !== 0;
}

export type TagChoice = { ok: true; tags: string[] } | { ok: false; reason: string };

/**
 * The tag ids a post gets. `wanted` entries are tag ids or names. With none wanted, a tag-requiring forum is
 * answered only when exactly one unmoderated tag exists (never a guess); otherwise no tag is applied.
 */
export function chooseTags(info: DiscordChannelInfo, wanted: readonly string[]): TagChoice {
	const available = info.availableTags ?? [];
	const reject = (why: string): TagChoice => ({
		ok: false,
		reason: `포럼 태그를 고를 수 없음(${why}, 태그: ${available.map((tag) => tag.name).join(", ") || "없음"})`,
	});
	if (wanted.length > MAX_POST_TAGS) return reject(`태그는 ${MAX_POST_TAGS}개까지`);
	if (wanted.length === 0) {
		if (!requiresTag(info)) return { ok: true, tags: [] };
		const open = available.filter((tag) => !tag.moderated);
		const only = open[0];
		return open.length === 1 && only !== undefined
			? { ok: true, tags: [only.id] }
			: reject(open.length === 0 ? "필수 태그 포럼, 쓸 수 있는 태그 없음" : "필수 태그 포럼, 하나로 정할 수 없음");
	}
	const picked: ForumTag[] = [];
	for (const name of wanted) {
		const tag = available.find((t) => t.id === name) ?? available.find((t) => t.name === name);
		if (tag === undefined) return reject(`없는 태그: ${name}`);
		if (tag.moderated) return reject(`관리자 전용 태그: ${tag.name}`);
		if (picked.includes(tag)) return reject(`중복 태그: ${tag.name}`);
		picked.push(tag);
	}
	return { ok: true, tags: picked.map((tag) => tag.id) };
}

/** What `openForumLaneThread` needs of the channel: transport calls plus the adapter's channel cache. */
export interface ForumPostHost {
	transport: Pick<DiscordTransport, "createForumPost" | "addThreadMember" | "patchChannel" | "getChannel">;
	channelInfo(id: string): Promise<DiscordChannelInfo | undefined>;
	remember(info: DiscordChannelInfo): void;
	/** Where ambiguous/mismatch warnings go; unset: they are not logged. */
	log?: Pick<Logger, "warn">;
}

/** A channel read fresh from the transport, remembered for the cache; a 404 reads as "no such channel". */
async function freshChannel(host: ForumPostHost, id: string): Promise<DiscordChannelInfo | undefined> {
	const info = await host.transport.getChannel(id).catch((err) => {
		if (err instanceof DiscordCallError && err.kind === "definitive" && err.status === 404) return undefined;
		throw err;
	});
	if (info !== undefined) host.remember(info);
	return info;
}

/**
 * Opens a lane thread as a post in the forum `forum.forumId`, which must be a forum of the same guild as `forum.from`
 * (the conversation that asked). The post is created exactly once: an ambiguous failure is reported, never retried.
 */
export async function openForumLaneThread(
	host: ForumPostHost,
	forum: { forumId: string; from: string },
	title: string,
	startText: string,
	ownerUserId: string,
): Promise<MessageRef> {
	const { forumId } = forum;
	// The forum's tags and flags are read fresh at every lane start, bypassing the channel cache: a missed
	// CHANNEL_UPDATE (or a lost one across a gateway resume) must not block lane starts until a restart. The fresh
	// read is remembered, so the cache holds the new values afterwards. A 404 is still "no such forum".
	// The origin is read the same way: a stale cached origin would compare old overwrites against fresh forum ones.
	const info = await freshChannel(host, forumId);
	const from = await freshChannel(host, forum.from);
	const guildId = info?.guildId;
	if (info === undefined || !isForumChannel(info) || guildId === undefined || guildId !== from?.guildId)
		throw new Error(`laneForumId가 같은 서버의 포럼이 아님: ${forumId}`);
	// Effective audience includes the category: a channel's own overwrites win per (type, id) over its parent's.
	// Both sides in the same category share one read.
	const forumParent = info.parentId === undefined ? undefined : await freshChannel(host, info.parentId);
	const originParent =
		from.parentId === undefined
			? undefined
			: from.parentId === info.parentId
				? forumParent
				: await freshChannel(host, from.parentId);
	if (forumAudienceMismatch(info, from, forumParent, originParent)) {
		host.log?.warn("lane_forum_audience_mismatch", { forumId, originId: from.id });
		throw new Error(`작업 포럼의 공개 범위가 원래 채널과 달라 포럼 글을 열지 않았습니다: ${forumId}`);
	}
	const workingId = initialWorkingTagId(info);
	const chosen = chooseTags(info, workingId === undefined ? [] : [workingId]);
	if (!chosen.ok) throw new Error(chosen.reason);
	let thread: DiscordChannelInfo;
	try {
		thread = await host.transport.createForumPost({
			channelId: forumId,
			name: cutCodePointSafe(title, THREAD_NAME_MAX),
			content: cutCodePointSafe(mrkdwnToDiscord(startText), MESSAGE_CONTENT_LIMIT), // core text is mrkdwn, as in `post`
			appliedTags: chosen.tags,
		});
	} catch (err) {
		if (err instanceof DiscordCallError && err.kind === "ambiguous") {
			// The post may already exist, but no lane row and no root exist to find it by: leave the forum and title
			// in the log, and the forum in the error the owner sees, so the orphan can be found.
			host.log?.warn("lane_forum_post_ambiguous", { forumId, title });
			throw new Error(`포럼 글을 만들었는지 알 수 없음(포럼 ${forumId}, 글이 생겼을 수 있음): ${err.message}`, {
				cause: err,
			});
		}
		throw err;
	}
	if (thread.parentId !== forumId) {
		// The post exists, under the wrong parent: archive it so it does not sit in the forum as an orphan, and log
		// its id before refusing (best effort: an archive failure changes nothing about the refusal).
		await host.transport.patchChannel({ channelId: thread.id, archived: true }).catch(() => undefined);
		host.log?.warn("lane_forum_post_parent_mismatch", { forumId, threadId: thread.id, parentId: thread.parentId });
		throw new Error(`포럼 글의 부모가 포럼이 아님: ${thread.id}, 부모 ${thread.parentId}`);
	}
	host.remember({ ...thread, guildId });
	await host.transport.addThreadMember?.(thread.id, ownerUserId).catch(() => undefined); // best effort, like openThread
	return { platform: "discord", conversationId: forumId, messageId: thread.id, threadId: thread.id };
}
