import { stat } from "node:fs/promises";
import type {
	ChannelPort,
	ConversationContext,
	MessageRef,
	OutboundMessage,
	PostTarget,
	SecretModalHandle,
	SecretModalOptions,
	ThreadActivity,
} from "../channel/port";
import { cutCodePointSafe } from "../channel/text";
import { TOP_LEVEL_TS, threadRefOf } from "../core/normalize";
import type { Logger } from "../log";
import { ButtonEditGuard, type ButtonValueLedger, buttonKeyPrefix, writeButtonValues } from "./button-values";
import { type DiscordEmbed, embedMentionText } from "./card";
import { buttonRows, componentRows } from "./components";
import { toDiscordEmoji } from "./emoji";
import { mrkdwnToDiscord, outsideCode } from "./format";
import { openForumLaneThread } from "./forum-post";
import { isCard, messageOf } from "./message-of";
import { ReactionPacer } from "./reaction-pacer";

export { messageOf } from "./message-of";

import { DiscordCallError, DiscordRateLimitedError } from "../channel/discord-errors";
import { THREAD_NAME_MAX, threadPlace, threadStatusOf } from "./thread-status";
import {
	type AllowedMentions,
	type DiscordChannelInfo,
	type DiscordTransport,
	MESSAGE_CONTENT_LIMIT,
	type MessageReference,
	UPLOAD_LIMIT_BYTES,
} from "./transport";

export { buttonRows };

/** Discord's "a thread has already been created for this message": the thread is there. */
export const THREAD_EXISTS = 160004;
/** PUBLIC_THREAD: what a thread started from a message in a text channel is. */
export const PUBLIC_THREAD = 11;
/** Channel types of threads (announcement, public, private). */
const THREAD_TYPES: ReadonlySet<number> = new Set([10, 11, 12]);
/** True for a thread channel (types 10/11/12): a channel with a parent that is not a thread is not one. */
export function isThreadChannel(info: DiscordChannelInfo): boolean {
	return THREAD_TYPES.has(info.type);
}
/** Channel types of direct messages (DM, group DM). */
const DM_TYPES: ReadonlySet<number> = new Set([1, 3]);

const CACHE_MAX = 1000; // #channels and #messageChannels FIFO cap; oldest forgotten first

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
	map.set(key, value);
	if (map.size > CACHE_MAX) map.delete(map.keys().next().value as string);
}

/** What the idle-thread archive sweep asks the adapter: the bot's identity and the servers to scan. */
export interface ThreadArchiveSource {
	botUserId: () => string | undefined;
	/** The configured server allowlist; `undefined`: every server the gateway has shown. */
	guildIds: () => ReadonlySet<string> | undefined;
	observedGuildIds: () => readonly string[];
	log?: Pick<Logger, "warn"> | undefined;
}

const DISCORD_EPOCH_MS = 1420070400000n;

/** Creation time (epoch ms) of a snowflake id; `undefined` for a non-numeric id. */
function snowflakeTime(id: string): number | undefined {
	if (!/^\d+$/.test(id)) return undefined;
	return Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS);
}

/** An open, unlocked thread with a parent and an owner as sweep input; `undefined` for anything else. */
function buildActivity(thread: DiscordChannelInfo): ThreadActivity | undefined {
	const { parentId, ownerId } = thread;
	if (parentId === undefined || ownerId === undefined || !isThreadChannel(thread)) return undefined;
	if (thread.threadMetadata?.archived === true || thread.threadMetadata?.locked === true) return undefined;
	const created = snowflakeTime(thread.id);
	if (created === undefined) return undefined;
	const lastMessageAt = thread.lastMessageId === undefined ? undefined : snowflakeTime(thread.lastMessageId);
	const archiveTimestamp = thread.threadMetadata?.archiveTimestamp;
	const archivedAt = archiveTimestamp === undefined ? Number.NaN : Date.parse(archiveTimestamp);
	const activityAt = Math.max(created, lastMessageAt ?? 0, Number.isNaN(archivedAt) ? 0 : archivedAt);
	return {
		ref: { platform: "discord", conversationId: parentId, messageId: thread.id },
		threadRef: threadRefOf(parentId, thread.id),
		activityAt,
		...(thread.lastMessageId === undefined ? {} : { lastMessageId: thread.lastMessageId }),
		...(archiveTimestamp === undefined || Number.isNaN(archivedAt) ? {} : { archiveTimestamp }),
	};
}

/** Where a post lands: a channel (a thread is one), optionally as a reply to a message in it. */
export interface Destination {
	channelId: string;
	messageReference?: MessageReference | undefined;
}

/** Discord `ChannelPort` over `DiscordTransport`: maps conversation/thread/message ids and caches channel metadata. */
export class DiscordChannel implements ChannelPort {
	readonly platform = "discord";
	readonly transport: DiscordTransport;
	readonly #ownerUserId: string;
	readonly log: Pick<Logger, "warn"> | undefined; // forum-post warnings; unset: not logged
	/** Peer bots (`channels.discord.peerBots`): they listen for mentions only, so a mention of one must notify. */
	readonly #peerUserIds: readonly string[];
	/** `null`: Discord said there is no such channel (a message id taken for a thread). */
	readonly #channels = new Map<string, DiscordChannelInfo | null>();
	/** Ids the gateway reported deleted: `destination()` fails them instead of replying in the parent channel. */
	readonly #deleted = new Set<string>();
	/** Channel each message is in, from posts and clicks: a message id alone does not say which thread holds it. */
	readonly #messageChannels = new Map<string, string>();
	#buttonValues: ButtonValueLedger | undefined;
	#buttonEdits = new ButtonEditGuard();
	/** Ledger-known threads (`useKnownThread`): a 404 for one is a deleted thread, not a not-yet-created one. */
	#knownThread: ((threadRef: string) => boolean) | undefined;
	#secretModal: ((options: SecretModalOptions) => SecretModalHandle) | undefined;
	#threadArchiveSource: ThreadArchiveSource | undefined;
	readonly #pacer: ReactionPacer;

	constructor(
		transport: DiscordTransport,
		options: {
			ownerUserId: string;
			peerBots?: ReadonlyArray<{ userId: string }>;
			log?: Pick<Logger, "warn">;
			/** Paces `react` per channel like the adapter's own reactions; defaults to a real-clock pacer. */
			reactionPacer?: ReactionPacer;
		},
	) {
		this.#pacer = options.reactionPacer ?? new ReactionPacer({ now: Date.now });
		this.transport = transport;
		this.#ownerUserId = options.ownerUserId;
		this.#peerUserIds = (options.peerBots ?? []).map((peer) => peer.userId);
		this.log = options.log;
	}

	/** Keeps button values in `ledger` from now on (the binding passes the store). */
	useButtonValues(ledger: ButtonValueLedger): void {
		this.#buttonValues = ledger;
	}

	/** Fails posts to a ledger-known thread Discord no longer has, instead of replying in the parent channel. */
	useKnownThread(predicate: (threadRef: string) => boolean): void {
		this.#knownThread = predicate;
	}

	/** The `value` the button `customId` of `messageId` was posted with; `undefined` when it had none. */
	buttonValue(messageId: string, customId: string): string | undefined {
		return this.#buttonValues?.getCursor(`${buttonKeyPrefix(messageId)}${customId}`);
	}

	/** Records the channel a message is in (a click names it), so later edits of that message go there. */
	rememberMessage(messageId: string, channelId: string): void {
		setBounded(this.#messageChannels, messageId, channelId);
	}

	/** Records what the adapter learnt without asking (an inbound DM, a thread it started). */
	remember(info: DiscordChannelInfo): void {
		this.#deleted.delete(info.id);
		setBounded(this.#channels, info.id, info);
	}

	/** Remembers `id` as deleted (a `THREAD_DELETE`/`CHANNEL_DELETE` the gateway reported): its cache entry goes too. */
	noteDeleted(id: string): void {
		this.#channels.delete(id);
		this.#deleted.add(id);
	}

	/** Drops what is cached for `id` (a deleted channel or thread). */
	forget(id: string): void {
		this.#channels.delete(id);
	}

	/** Drops cached plain-message marks after a reconnect that did not resume: a thread may have replaced one. */
	forgetMarks(): void {
		for (const [id, info] of this.#channels)
			if (info !== null && info.guildId === undefined && !DM_TYPES.has(info.type)) this.#channels.delete(id);
	}

	forgetGuildChannels(guildId: string, keep: ReadonlySet<string>): void {
		for (const [id, info] of this.#channels) if (info?.guildId === guildId && !keep.has(id)) this.#channels.delete(id);
	}

	/** Wires the adapter's one-shot secret modal broker into this channel port; set by DiscordAdapter at construction. */
	useSecretModal(fn: (options: SecretModalOptions) => SecretModalHandle): void {
		this.#secretModal = fn;
	}

	requestSecretModal(options: SecretModalOptions): SecretModalHandle | undefined {
		return this.#secretModal?.(options);
	}

	/** Cached name, topic and thread name of this place; nothing is fetched. */
	conversationContext(conversationId: string, threadId?: string): ConversationContext | undefined {
		const channel = this.#channels.get(conversationId) ?? undefined;
		const thread = threadId === undefined || threadId === TOP_LEVEL_TS ? undefined : this.#channels.get(threadId);
		const context: ConversationContext = {
			...(channel?.name === undefined ? {} : { channelName: channel.name }),
			...(channel?.topic === undefined ? {} : { topic: channel.topic }),
			...(thread?.name === undefined || !THREAD_TYPES.has(thread.type) ? {} : { threadName: threadPlace(thread.name) }),
		};
		return Object.keys(context).length === 0 ? undefined : context;
	}

	/** The channel behind `id`, cached; `undefined` on 404 (cached too unless `remember404` is false). Other errors throw. */
	async channelInfo(id: string, remember404 = true): Promise<DiscordChannelInfo | undefined> {
		const known = this.#channels.get(id);
		if (known !== undefined && (known !== null || remember404)) return known ?? undefined;
		try {
			const info = await this.transport.getChannel(id);
			this.remember(info);
			return info;
		} catch (err) {
			if (!(err instanceof DiscordCallError && err.kind === "definitive" && err.status === 404)) throw err;
			if (remember404) setBounded(this.#channels, id, null);
			return undefined;
		}
	}

	/** Whether `id` is a DM or which server it is in; `undefined` on 404. */
	async locate(id: string): Promise<{ dm: true } | { dm: false; guildId: string } | undefined> {
		let info = await this.channelInfo(id, false);
		if (info !== undefined && info.guildId === undefined && !DM_TYPES.has(info.type)) {
			this.forget(id);
			info = await this.channelInfo(id, false);
		}
		if (info === undefined) return undefined;
		return info.guildId === undefined ? { dm: true } : { dm: false, guildId: info.guildId };
	}

	/** Whether `conversationId` is known to be a DM (learnt from an inbound message or a lookup). */
	isDirect(conversationId: string): boolean {
		return DM_TYPES.has(this.#channels.get(conversationId)?.type ?? -1);
	}

	/** Where a post for `<conversationId>:<threadId>` goes: no thread (or `-`) → the channel; a thread → it; else a reply. */
	async destination(conversationId: string, threadId?: string): Promise<Destination> {
		if (threadId === undefined || threadId === TOP_LEVEL_TS) return { channelId: conversationId };
		if (!this.isDirect(conversationId)) {
			// `threadId` may be a plain message id, which has no channel yet: its 404 is not remembered, since the owner
			// can open a thread from that message later.
			const info = await this.channelInfo(threadId, false);
			if (info !== undefined && THREAD_TYPES.has(info.type)) return { channelId: threadId };
			// A thread the gateway reported deleted is not a not-yet-created one: fail instead of replying in the parent
			// channel (the answer would leak there). So is a ledger-known thread that 404s after a restart, but only in a
			// server channel: a DM has no threads (its ref is a reply) and is not known as one until looked up.
			const known = info === undefined && this.#knownThread?.(threadRefOf(conversationId, threadId)) === true;
			if (this.#deleted.has(threadId) || (known && (await this.locate(conversationId))?.dm === false))
				throw new DiscordCallError("definitive", `discord thread deleted: ${threadId}`, 404);
		}
		return { channelId: conversationId, messageReference: { messageId: threadId } };
	}

	/** The channel a message lives in: a thread's starter message stays in the parent, everything else in its thread. */
	async #messageChannel(ref: MessageRef): Promise<string> {
		const known = this.#messageChannels.get(ref.messageId);
		if (known !== undefined) return known;
		const plain = ref.threadId === undefined || ref.threadId === ref.messageId;
		return plain ? ref.conversationId : (await this.destination(ref.conversationId, ref.threadId)).channelId;
	}

	/** No `@everyone`, role or user pings; only an owner or peer-bot mention notifies — in content outside code spans, or an embed (Discord's `allowed_mentions` covers the whole message). */
	allowedMentions(content: string, embeds?: readonly DiscordEmbed[]): AllowedMentions {
		let visible = "";
		outsideCode(content, (plain) => (visible += `${plain}\n`));
		const text = [visible, ...(embeds ?? []).map(embedMentionText)].join("\n");
		const users = [this.#ownerUserId, ...this.#peerUserIds].filter(
			(id) => text.includes(`<@${id}>`) || text.includes(`<@!${id}>`),
		);
		return users.length > 0 ? { parse: [], users } : { parse: [] };
	}

	async post(target: PostTarget, msg: OutboundMessage): Promise<MessageRef> {
		const { content, embeds } = messageOf(msg);
		const buttons = msg.buttons ?? [];
		const selectMenus = msg.selectMenus ?? [];
		const destination = await this.destination(target.conversationId, target.threadId);
		const { id } = await this.transport.createMessage({
			channelId: destination.channelId,
			content,
			messageReference: destination.messageReference,
			allowedMentions: this.allowedMentions(content, embeds),
			...(embeds === undefined ? {} : { embeds }),
			...(buttons.length === 0 && selectMenus.length === 0 ? {} : { components: componentRows(buttons, selectMenus) }),
		});
		this.rememberMessage(id, destination.channelId);
		if (buttons.length > 0 && this.#buttonValues !== undefined) writeButtonValues(this.#buttonValues, id, buttons);
		return {
			platform: "discord",
			conversationId: target.conversationId,
			messageId: id,
			...(target.threadId === undefined ? {} : { threadId: target.threadId }),
		};
	}

	async edit(ref: MessageRef, msg: OutboundMessage): Promise<void> {
		const { content, embeds } = messageOf(msg);
		// Explicit `buttons`/`selectMenus` or a card without them clears earlier components (`components: []`).
		const clearComponents = isCard(msg) || msg.buttons !== undefined || msg.selectMenus !== undefined;
		const buttons = clearComponents ? (msg.buttons ?? []) : undefined;
		const components = clearComponents ? componentRows(buttons ?? [], msg.selectMenus ?? []) : undefined;
		// Values are staged before the edit, so a racing click reads the new ones. A definitive failure (or a 429,
		// which means Discord kept the old message) restores them; ambiguous edits may still land, so their values stay.
		const staged =
			this.#buttonValues !== undefined && buttons !== undefined
				? this.#buttonEdits.stage(this.#buttonValues, ref.messageId, buttons)
				: undefined;
		try {
			await this.transport.editMessage({
				channelId: await this.#messageChannel(ref),
				messageId: ref.messageId,
				content,
				allowedMentions: this.allowedMentions(content, embeds),
				// A message redrawn plain with components: an earlier card's embed goes too.
				...(embeds !== undefined ? { embeds } : clearComponents ? { embeds: [] } : {}),
				...(components === undefined ? {} : { components }),
			});
			staged?.commit();
		} catch (err) {
			const failed =
				err instanceof DiscordRateLimitedError || (err instanceof DiscordCallError && err.kind === "definitive");
			if (failed) staged?.restore();
			throw err;
		}
	}

	async react(ref: MessageRef, name: string, on: boolean): Promise<void> {
		const args = { channelId: await this.#messageChannel(ref), messageId: ref.messageId, emoji: toDiscordEmoji(name) };
		await this.#pacer.run(args.channelId, () =>
			on ? this.transport.addReaction(args) : this.transport.removeReaction(args),
		);
	}

	async pin(ref: MessageRef): Promise<void> {
		await this.transport.pinMessage({ channelId: await this.#messageChannel(ref), messageId: ref.messageId });
	}

	async uploadFile(
		target: PostTarget,
		file: { path: string; title?: string; comment?: string },
	): Promise<{ fileId: string }> {
		const { size } = await stat(file.path); // Refused before any call: Discord would fail the whole request.
		if (size > UPLOAD_LIMIT_BYTES)
			throw new DiscordCallError("definitive", `discord upload too large: ${size} bytes > 25 MiB`);
		const destination = await this.destination(target.conversationId, target.threadId);
		const content =
			file.comment === undefined ? undefined : cutCodePointSafe(mrkdwnToDiscord(file.comment), MESSAGE_CONTENT_LIMIT);
		const { id } = await this.transport.uploadFile({
			channelId: destination.channelId,
			filePath: file.path,
			content,
			messageReference: destination.messageReference,
			allowedMentions: this.allowedMentions(content ?? ""),
		});
		return { fileId: id };
	}

	/** Archives the thread `ref` names (a lane thread's id is its root message's id). */
	async archiveThread(ref: MessageRef): Promise<void> {
		await this.transport.patchChannel({ channelId: ref.threadId ?? ref.messageId, archived: true });
	}

	/** Wires the adapter's bot identity and server list for the idle-thread archive sweep; set by DiscordAdapter at construction. */
	useThreadArchiveSource(source: ThreadArchiveSource): void {
		this.#threadArchiveSource = source;
	}

	/** Open threads the bot owns across the scanned servers; a server that fails to list is warned about and skipped. */
	async idleThreadCandidates(): Promise<ThreadActivity[]> {
		const source = this.#threadArchiveSource;
		const botUserId = source?.botUserId();
		if (source === undefined || botUserId === undefined) return [];
		const allowed = source.guildIds();
		const guildIds = allowed === undefined ? source.observedGuildIds() : [...allowed];
		const found: ThreadActivity[] = [];
		for (const guildId of guildIds) {
			let threads: DiscordChannelInfo[];
			try {
				threads = await this.transport.listActiveThreads(guildId);
			} catch (error) {
				(source.log ?? this.log)?.warn("idle_thread_archive_guild_failed", { guild_id: guildId, error: String(error) });
				continue;
			}
			for (const thread of threads) {
				if (thread.ownerId !== botUserId) continue;
				const activity = buildActivity(thread);
				if (activity !== undefined) found.push(activity);
			}
		}
		return found;
	}

	/** Fresh activity of the thread `ref` names (no cache); `undefined` when it is gone, archived, locked, or not the bot's. */
	async threadActivity(ref: MessageRef): Promise<ThreadActivity | undefined> {
		const botUserId = this.#threadArchiveSource?.botUserId();
		if (botUserId === undefined) return undefined;
		let info: DiscordChannelInfo;
		try {
			info = await this.transport.getChannel(ref.threadId ?? ref.messageId);
		} catch (err) {
			if (err instanceof DiscordCallError && err.kind === "definitive" && err.status === 404) return undefined;
			throw err;
		}
		return info.ownerId === botUserId ? buildActivity(info) : undefined;
	}

	/** The lane's state word in front of the thread name (`[working] …`): the port keeps the rest of the name. */
	readonly setThreadStatus = threadStatusOf(this);

	/** Starts a thread from `ref`'s message (already-started threads succeed idempotently). */
	async openThread(ref: MessageRef, name: string): Promise<void> {
		const threadName = cutCodePointSafe(name, THREAD_NAME_MAX);
		try {
			await this.transport.startThread({ channelId: ref.conversationId, messageId: ref.messageId, name: threadName });
		} catch (err) {
			if (!(err instanceof DiscordCallError && err.code === THREAD_EXISTS)) throw err;
		}
		const thread = { id: ref.messageId, type: PUBLIC_THREAD, parentId: ref.conversationId, name: threadName };
		this.remember(thread); // At once: the parent lookup below must not leave a created thread unremembered.
		await this.transport.addThreadMember?.(ref.messageId, this.#ownerUserId).catch(() => undefined); // best effort
		const parent = await this.channelInfo(ref.conversationId).catch(() => undefined);
		if (parent?.guildId !== undefined) this.remember({ ...thread, guildId: parent.guildId });
	}

	/** Opens a lane thread as a post in the forum `forum.forumId` (see `openForumLaneThread`). */
	openForumThread(forum: { forumId: string; from: string }, name: string, startText: string): Promise<MessageRef> {
		return openForumLaneThread(this, forum, name, startText, this.#ownerUserId);
	}

	/** `https://discord.com/channels/<guild|@me>/<channel>/<message>`; a thread's starter links into the thread. */
	async permalink(ref: MessageRef): Promise<string | undefined> {
		const guild = (await this.channelInfo(ref.conversationId))?.guildId ?? "@me";
		const channel =
			ref.threadId !== undefined && ref.threadId === ref.messageId
				? (await this.destination(ref.conversationId, ref.threadId)).channelId
				: await this.#messageChannel(ref);
		return `https://discord.com/channels/${guild}/${channel}/${ref.messageId}`;
	}

	mentionUser(userId: string): string {
		return `<@${userId}>`;
	}
}
