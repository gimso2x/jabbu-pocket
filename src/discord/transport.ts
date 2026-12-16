import { createHash } from "node:crypto";
import { type ChannelOverwrite, parseOverwrites } from "./forum-audience";
import { type CreateForumPostArgs, type ForumTag, parseAppliedTags, parseForumTags } from "./forum-tags";
import type { DiscordInboundEmbed, DiscordMessageSnapshot } from "./message-ref";
// Every Discord call the adapter makes goes through DiscordTransport; tests use FakeDiscordTransport.
/** Longest `content` in one message; a message with attachments is capped whole at `UPLOAD_LIMIT_BYTES`. */
export const MESSAGE_CONTENT_LIMIT = 2000;
export const UPLOAD_LIMIT_BYTES = 25 * 1024 * 1024;
export interface DiscordUser {
	id: string;
	username?: string | undefined;
	bot?: boolean | undefined;
}
export interface DiscordAttachment {
	id: string;
	filename: string;
	size: number;
	url: string;
	content_type?: string | undefined;
}

/** `MESSAGE_CREATE` payload (and one row of channel history): only the fields the bot reads. */
export interface DiscordMessageEvent {
	id: string;
	channel_id: string;
	guild_id?: string | undefined; // absent in DMs
	author: DiscordUser;
	content: string;
	type: number; // 0 default, 19 reply; other values are system messages
	/** Set when the message came from a webhook rather than a bot/user; not this bot's own answer. */
	webhook_id?: string | null | undefined;
	mentions?: ReadonlyArray<DiscordUser> | undefined;
	message_reference?: { message_id?: string; channel_id?: string; guild_id?: string } | undefined;
	/** The message a reply (type 19) answers; `null` when it was deleted. Its author or text can be missing. */
	referenced_message?: { id: string; author?: DiscordUser | null; content?: string } | null | undefined;
	attachments?: ReadonlyArray<DiscordAttachment> | undefined;
	/** Rich embeds of the message (a peer bot's card); only their text is read. */
	embeds?: ReadonlyArray<DiscordInboundEmbed> | undefined;
	/** A forwarded message (`message_reference.type` 1): its own `content` is empty, the original is in here. */
	message_snapshots?: ReadonlyArray<DiscordMessageSnapshot> | undefined;
	timestamp?: string | undefined;
	/** Set when the author edited the content; an embed refresh leaves it alone. */
	edited_timestamp?: string | null | undefined;
}

/** `MESSAGE_UPDATE` payload: Discord sends only changed fields on some updates, so fields besides ids may be missing. */
export type DiscordMessageUpdate = Pick<DiscordMessageEvent, "id" | "channel_id"> &
	Partial<Omit<DiscordMessageEvent, "id" | "channel_id">>;

/** `INTERACTION_CREATE`: type 2 application command, type 3 message component, type 5 modal submit. */
export interface DiscordInteraction {
	id: string;
	application_id: string;
	type: number;
	token: string;
	channel_id?: string | undefined;
	guild_id?: string | undefined;
	data?:
		| {
				custom_id?: string | undefined;
				component_type?: number | undefined;
				values?: readonly string[] | undefined;
				components?: readonly unknown[] | undefined;
				name?: string | undefined; // application command: its name, and the options it was run with
				options?: readonly { name?: string | undefined; value?: unknown }[] | undefined;
		  }
		| undefined;
	/** Guild interactions carry the user under `member`, DM interactions under `user`. */
	member?: { user: DiscordUser } | undefined;
	user?: DiscordUser | undefined;
	message?: { id: string; channel_id: string } | undefined;
}

export interface DiscordHandlers {
	message(event: DiscordMessageEvent): Promise<void>;
	/** `MESSAGE_UPDATE`: the owner may have edited a message the bot recorded. */
	messageUpdate?(event: DiscordMessageUpdate): Promise<void>;
	interaction(interaction: DiscordInteraction): Promise<void>;
	/** Every Ready (`resumed: false`: a new session, the events in between are lost) and Resumed (`resumed: true`). */
	ready?(info: { resumed: boolean }): void;
	/** A non-retryable gateway close (4004, 4014 ...): the gateway has stopped and will not reconnect. */
	fatal?(error: DiscordGatewayFatalError): void;
	/** Guild roles from `GUILD_CREATE` and `GUILD_ROLE_CREATE`/`GUILD_ROLE_UPDATE`. */
	roles?(guildId: string | undefined, roles: ReadonlyArray<DiscordRole>): void;
	/** A `GUILD_CREATE` snapshot: the guild's current channel/thread ids and role ids, for reconciling caches. */
	guildSnapshot?(guildId: string | undefined, channelIds: ReadonlyArray<string>, roleIds: ReadonlyArray<string>): void;
	/** A channel or thread from `CHANNEL_UPDATE`, `THREAD_UPDATE` and the `GUILD_CREATE` channel and thread lists. */
	channel?(info: DiscordChannelInfo): void;
	/** `CHANNEL_DELETE` and `THREAD_DELETE`: the channel id is gone. */
	channelGone?(id: string): void;
}

/** A guild role; a bot's managed role carries the bot's user id under `tags.bot_id`. */
export interface DiscordRole {
	id: string;
	tags?: { bot_id?: string | undefined } | undefined;
}

/** What the adapter caches per channel id: a thread (type 10/11/12) has `parentId`; DMs have no `guildId`. */
export interface DiscordChannelInfo {
	id: string;
	type: number;
	parentId?: string | undefined;
	guildId?: string | undefined;
	/** Channel or thread name, and a channel's topic (a thread has none); only for the prompt's context lines. */
	name?: string | undefined;
	topic?: string | undefined;
	flags?: number | undefined; // a forum's `1 << 4`: every post needs a tag
	availableTags?: ForumTag[] | undefined; // forum (type 15) and media (16) channels only
	appliedTags?: string[] | undefined; // a forum post's applied tag ids, in Discord's order
	permissionOverwrites?: ChannelOverwrite[] | undefined; // 원본 채널과 비교할 공개 범위; 없으면 키를 아예 비운다
	ownerId?: string | undefined; // a thread's creator (`owner_id`)
	lastMessageId?: string | undefined; // newest message id; a thread's snowflake gives its last activity time
	threadMetadata?: DiscordThreadMetadata | undefined; // threads only
}

/** A thread's `thread_metadata`: only the fields the idle-archive sweep reads. */
export interface DiscordThreadMetadata {
	archived?: boolean | undefined;
	locked?: boolean | undefined;
	archiveTimestamp?: string | undefined;
}

function parseThreadMetadata(value: unknown): DiscordThreadMetadata | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const meta = value as Record<string, unknown>;
	return {
		...(typeof meta.archived === "boolean" ? { archived: meta.archived } : {}),
		...(typeof meta.locked === "boolean" ? { locked: meta.locked } : {}),
		...(typeof meta.archive_timestamp === "string" ? { archiveTimestamp: meta.archive_timestamp } : {}),
	};
}

/** A channel object (REST body or gateway payload) as the adapter caches it; `undefined` without an id or type, `guildId` filling in `guild_id` for a `GUILD_CREATE` array's entries. */
export function parseChannelInfo(value: unknown, guildId?: string): DiscordChannelInfo | undefined {
	const body = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
	if (typeof body.id !== "string" || typeof body.type !== "number") return undefined;
	const guild = typeof body.guild_id === "string" ? body.guild_id : guildId;
	const overwrites = parseOverwrites(body.permission_overwrites);
	const threadMetadata = parseThreadMetadata(body.thread_metadata);
	return {
		id: body.id,
		type: body.type,
		...(typeof body.parent_id === "string" ? { parentId: body.parent_id } : {}),
		...(guild === undefined ? {} : { guildId: guild }),
		...(typeof body.name === "string" ? { name: body.name } : {}),
		...(typeof body.topic === "string" ? { topic: body.topic } : {}),
		...(typeof body.flags === "number" ? { flags: body.flags } : {}),
		...(body.type === 15 || body.type === 16 ? { availableTags: parseForumTags(body.available_tags) } : {}),
		...(Array.isArray(body.applied_tags) ? { appliedTags: parseAppliedTags(body.applied_tags) } : {}),
		...(overwrites === undefined ? {} : { permissionOverwrites: overwrites }),
		...(typeof body.owner_id === "string" ? { ownerId: body.owner_id } : {}),
		...(typeof body.last_message_id === "string" ? { lastMessageId: body.last_message_id } : {}),
		...(threadMetadata === undefined ? {} : { threadMetadata }),
	};
}

export interface AllowedMentions {
	parse: ReadonlyArray<"users" | "roles" | "everyone">;
	users?: readonly string[] | undefined;
	replied_user?: boolean | undefined;
}

/** A reply target; the message is posted even when the referenced one is gone. */
export type MessageReference = { messageId: string };

export interface CreateMessageArgs {
	channelId: string;
	content?: string | undefined;
	embeds?: readonly unknown[] | undefined;
	components?: readonly unknown[] | undefined;
	messageReference?: MessageReference | undefined;
	allowedMentions?: AllowedMentions | undefined;
	/** Dedupe aid (see `deliveryNonce`): sent with `enforce_nonce` so Discord drops a repost of the same part. */
	nonce?: string | undefined;
}

/** `components: []` removes the buttons of an earlier message. */
export interface EditMessageArgs {
	channelId: string;
	messageId: string;
	content?: string | undefined;
	embeds?: readonly unknown[] | undefined;
	components?: readonly unknown[] | undefined;
	allowedMentions?: AllowedMentions | undefined;
}

export interface MessageTarget {
	channelId: string;
	messageId: string;
}

/** A reaction answer's rate-limit headers: `remaining: 0` with `resetAfterMs` means the bucket is spent until then. */
export type RateLimitInfo = { remaining?: number; resetAfterMs?: number };

export interface ReactionArgs extends MessageTarget {
	/** Unicode emoji (see `emoji.ts`); URL-encoded by the transport. */
	emoji: string;
}

export interface StartThreadArgs extends MessageTarget {
	name: string; // 1–100 characters
}

export interface ListMessagesArgs {
	channelId: string;
	after?: string | undefined; // snowflake watermark: only messages with a greater id (oldest page first)
	before?: string | undefined; // snowflake watermark: only messages with a smaller id (newest page first)
	limit?: number | undefined; // 1–100, default 50
}

export interface UploadFileArgs {
	channelId: string;
	filename: string;
	/** The checked bytes (`readUploadable`): sent as they are, never re-read from a path. */
	bytes: Uint8Array;
	content?: string | undefined;
	messageReference?: MessageReference | undefined;
	allowedMentions?: AllowedMentions | undefined;
	/** Dedupe aid (see `deliveryNonce`); multipart goes in `payload_json`. */
	nonce?: string | undefined;
}

/** `sha256(key)`'s first 24 hex chars: Discord's repost-dedupe `nonce` (an aid, never exactly-once; `enforce_nonce: true`). */
export function deliveryNonce(key: string): string {
	return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

/** One inbound attachment to `destPath` under the caller's size cap; images must pass the magic check. */
export interface DownloadAttachmentArgs {
	url: string;
	destPath: string;
	maxBytes: number;
	requireImageMagic?: boolean | undefined;
}

export interface InteractionResponse {
	/** 4 message, 5 deferred message, 6 deferred update. */
	type: number;
	data?: Record<string, unknown> | undefined;
}

export interface RespondInteractionArgs {
	interactionId: string;
	token: string;
	response: InteractionResponse;
}

/** A message posted after the interaction was acknowledged: `POST /webhooks/{app}/{token}` takes a message body. */
export interface FollowupInteractionArgs {
	applicationId: string;
	token: string;
	content?: string | undefined;
	flags?: number | undefined; // 64 = only the clicking user sees it (ephemeral)
}

export interface DiscordTransport {
	/** Connects the gateway, wires the handlers and resolves the bot's user id and application id on Ready. */
	start(handlers: DiscordHandlers): Promise<{ botUserId: string; applicationId: string }>;
	/** Gateway state for the heartbeat; `undefined` when the implementation has no socket (fakes). */
	connectionState?(): { state: "up" | "down"; since: number } | undefined;
	stop(): Promise<void>;
	createMessage(args: CreateMessageArgs): Promise<{ id: string }>;
	editMessage(args: EditMessageArgs): Promise<void>;
	deleteMessage(args: MessageTarget): Promise<void>;
	/** `PUT /channels/{id}/pins/{message_id}`: the bot's role needs to pin (a refusal is definitive). */
	pinMessage(args: MessageTarget): Promise<void>;
	addReaction(args: ReactionArgs): Promise<RateLimitInfo | undefined>;
	removeReaction(args: ReactionArgs): Promise<RateLimitInfo | undefined>;
	/** Thread from a message; Discord gives the thread the message's id. */
	startThread(args: StartThreadArgs): Promise<{ id: string }>;
	/** `PUT /channels/{thread}/thread-members/{user}`: adds that user to a thread. Optional: a bot without the scope cannot invite. */
	addThreadMember?(threadId: string, userId: string): Promise<void>;
	/** `PATCH /channels/{id}`: a new name, an archived state, applied forum tags, or a mix. */
	patchChannel(args: { channelId: string; name?: string; archived?: boolean; appliedTags?: string[] }): Promise<void>;
	/** `POST /channels/{forum}/threads`: a forum post; resolves the created thread. */
	createForumPost(args: CreateForumPostArgs): Promise<DiscordChannelInfo>;
	getChannel(channelId: string): Promise<DiscordChannelInfo>;
	/** `GET /guilds/{id}/threads/active`: every active (unarchived) thread of the guild. */
	listActiveThreads(guildId: string): Promise<DiscordChannelInfo[]>;
	/** Oldest-first page of a channel's messages after the watermark (missed-message backfill). */
	listMessages(args: ListMessagesArgs): Promise<DiscordMessageEvent[]>;
	/** Posts one message with the file attached; resolves the message id. */
	uploadFile(args: UploadFileArgs): Promise<{ id: string }>;
	/** Downloads one inbound attachment from Discord's CDN (no credentials sent); throws with the reason on failure. */
	downloadAttachment(args: DownloadAttachmentArgs): Promise<void>;
	/** Must happen within 3 s of the interaction or its token is void. */
	respondInteraction(args: RespondInteractionArgs): Promise<void>;
	/** A message after the acknowledgement (`POST /webhooks/{app}/{token}`); the token stays valid for 15 minutes. */
	followupInteraction(args: FollowupInteractionArgs): Promise<void>;
	/** `PUT /applications/{app}/guilds/{guild}/commands`: replaces the guild's whole command list. Optional: without it no command is registered. */
	putGuildCommands?(args: { applicationId: string; guildId: string; commands: readonly object[] }): Promise<void>;
	/** `POST /channels/{id}/typing`: Discord shows "typing…" in that channel for about 10 s. */
	triggerTyping(channelId: string): Promise<void>;
}

/** Gateway close codes that must not be retried: 4004 authentication, 4010–4014 shard/version/intents. */
export const FATAL_CLOSE_CODES: ReadonlySet<number> = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

/** The gateway closed with a code in `FATAL_CLOSE_CODES`; the client stopped and will not reconnect. */
export class DiscordGatewayFatalError extends Error {
	readonly code: number;
	constructor(code: number, reason: string) {
		super(`discord gateway closed ${code}${reason ? `: ${reason}` : ""}`);
		this.name = "DiscordGatewayFatalError";
		this.code = code;
	}
}
