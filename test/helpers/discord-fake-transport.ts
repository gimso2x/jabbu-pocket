import { DiscordCallError } from "../../src/channel/discord-errors";
import { snowflakeAt } from "../../src/channel/discord-ids";
import { downloadDiscordAttachment } from "../../src/discord/attachments";
import type { CreateForumPostArgs } from "../../src/discord/forum-tags";
import { FAKE_ID_BASE } from "../../src/discord/test-transport";
import type { PatchChannelArgs } from "../../src/discord/thread-status";
import type {
	CreateMessageArgs,
	DiscordChannelInfo,
	DiscordGatewayFatalError,
	DiscordHandlers,
	DiscordInteraction,
	DiscordMessageEvent,
	DiscordMessageUpdate,
	DiscordRole,
	DiscordTransport,
	DownloadAttachmentArgs,
	EditMessageArgs,
	FollowupInteractionArgs,
	ListMessagesArgs,
	MessageTarget,
	RateLimitInfo,
	ReactionArgs,
	RespondInteractionArgs,
	StartThreadArgs,
	UploadFileArgs,
} from "../../src/discord/transport";

/** Thread channel type Discord gives a thread started from a message in a text channel (PUBLIC_THREAD). */
const PUBLIC_THREAD = 11;

export type FakeDiscordCall =
	| ({ method: "createMessage"; id: string } & CreateMessageArgs)
	| ({ method: "editMessage" } & EditMessageArgs)
	| ({ method: "deleteMessage" | "pinMessage" } & MessageTarget)
	| ({ method: "addReaction" | "removeReaction" } & ReactionArgs)
	| ({ method: "startThread"; id: string } & StartThreadArgs)
	| ({ method: "patchChannel" } & PatchChannelArgs)
	| ({ method: "createForumPost"; id: string } & CreateForumPostArgs)
	| { method: "addThreadMember"; threadId: string; userId: string }
	| ({ method: "uploadFile"; id: string } & UploadFileArgs)
	| ({ method: "downloadAttachment" } & DownloadAttachmentArgs)
	| ({ method: "respondInteraction" } & RespondInteractionArgs)
	| ({ method: "followupInteraction" } & FollowupInteractionArgs)
	| { method: "putGuildCommands"; applicationId: string; guildId: string; commands: readonly object[] }
	| { method: "getChannel"; channelId: string }
	| { method: "listActiveThreads"; guildId: string }
	| ({ method: "listMessages" } & ListMessagesArgs);

/**
 * In-memory Discord transport: every call lands in `calls`, `failNext[method]`
 * queues errors thrown by that method's next calls, `emit*` feed gateway events to the handlers given to `start`.
 */
export class FakeDiscordTransport implements DiscordTransport {
	readonly calls: FakeDiscordCall[] = [];
	readonly failNext: Partial<Record<FakeDiscordCall["method"] | "triggerTyping", Error[]>> = {};
	/** Channels `triggerTyping` was called for, in order; kept apart from `calls`, which log the message path. */
	readonly typing: string[] = [];
	/** Canned channel history for `listMessages`: `history[<channel>]`, any order (served newest-first, or oldest-first after a cursor). */
	readonly history: Map<string, DiscordMessageEvent[]> = new Map();
	/** CDN files `downloadAttachment` serves, by URL (anything else is a 404). */
	readonly downloads: Map<string, Uint8Array> = new Map();
	/**
	 * Statuses served before the canned body, per URL, first-in-first-out: a queued 503 lets a test watch the
	 * retry loop (one 503 then 200 succeeds, three 503s spend the budget). Without a queued status the canned
	 * body is a 200 and anything else a 404, as before.
	 */
	readonly downloadStatuses: Map<string, number[]> = new Map();
	/** Every HTTP request the downloads made, with its headers (no credentials may appear). */
	readonly downloadRequests: Array<{ url: string; headers: Record<string, string> }> = [];
	/** Every retry backoff the downloads asked for, in ms (the fake records it instead of waiting). */
	readonly downloadWaits: number[] = [];
	/** Fields laid over the thread `createForumPost` returns (e.g. a `parentId` that is not the forum). */
	forumPostOverride: Partial<DiscordChannelInfo> = {};
	handlers: DiscordHandlers | undefined;
	/** Threads `listActiveThreads` returns, by guild id (default: none). */
	readonly activeThreads: Map<string, DiscordChannelInfo[]> = new Map();
	readonly #channels = new Map<string, DiscordChannelInfo>();
	readonly #botUserId: string;
	readonly #applicationId: string;
	#seq = 0n;
	/** Set: minted ids are snowflakes stamped with this clock (a history scan reads their time), else `FAKE_ID_BASE` + n. */
	idClock: (() => number) | undefined;

	constructor(ids: { botUserId?: string; applicationId?: string } = {}) {
		this.#botUserId = ids.botUserId ?? "500000000000000000";
		this.#applicationId = ids.applicationId ?? "600000000000000000";
	}

	async start(handlers: DiscordHandlers): Promise<{ botUserId: string; applicationId: string }> {
		this.handlers = handlers;
		return { botUserId: this.#botUserId, applicationId: this.#applicationId };
	}

	async stop(): Promise<void> {
		this.handlers = undefined;
	}

	/** Channel metadata `getChannel` returns (threads, parents, DMs). */
	setChannel(info: DiscordChannelInfo): void {
		this.#channels.set(info.id, info);
	}

	/** Drops a channel `getChannel` would have returned (a deletion the gateway reported). */
	deleteChannel(id: string): void {
		this.#channels.delete(id);
	}

	count(method: FakeDiscordCall["method"]): number {
		return this.calls.filter((c) => c.method === method).length;
	}

	#nextId(): string {
		this.#seq += 1n;
		if (this.idClock !== undefined) return String(BigInt(snowflakeAt(this.idClock())) + this.#seq);
		return String(FAKE_ID_BASE + this.#seq);
	}

	#maybeFail(method: FakeDiscordCall["method"] | "triggerTyping"): void {
		const err = this.failNext[method]?.shift();
		if (err) throw err;
	}

	async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
		const id = this.#nextId();
		this.calls.push({ method: "createMessage", ...args, id });
		this.#maybeFail("createMessage");
		return { id };
	}

	async editMessage(args: EditMessageArgs): Promise<void> {
		this.calls.push({ method: "editMessage", ...args });
		this.#maybeFail("editMessage");
	}

	async deleteMessage(args: MessageTarget): Promise<void> {
		this.calls.push({ method: "deleteMessage", ...args });
		this.#maybeFail("deleteMessage");
	}

	async pinMessage(args: MessageTarget): Promise<void> {
		this.calls.push({ method: "pinMessage", ...args });
		this.#maybeFail("pinMessage");
	}

	async addReaction(args: ReactionArgs): Promise<RateLimitInfo | undefined> {
		this.calls.push({ method: "addReaction", ...args });
		this.#maybeFail("addReaction");
		return undefined;
	}

	async removeReaction(args: ReactionArgs): Promise<RateLimitInfo | undefined> {
		this.calls.push({ method: "removeReaction", ...args });
		this.#maybeFail("removeReaction");
		return undefined;
	}

	async startThread(args: StartThreadArgs): Promise<{ id: string }> {
		const id = args.messageId;
		this.calls.push({ method: "startThread", ...args, id });
		this.#maybeFail("startThread");
		this.#channels.set(id, {
			id,
			type: PUBLIC_THREAD,
			parentId: args.channelId,
			guildId: this.#channels.get(args.channelId)?.guildId,
			name: args.name,
		});
		return { id };
	}

	/** A post in the forum: a public thread under it (the forum's server), which later `getChannel` calls find. */
	async createForumPost(args: CreateForumPostArgs): Promise<DiscordChannelInfo> {
		const id = this.#nextId();
		this.calls.push({ method: "createForumPost", ...args, id });
		this.#maybeFail("createForumPost");
		const thread = {
			id,
			type: PUBLIC_THREAD,
			parentId: args.channelId,
			guildId: this.#channels.get(args.channelId)?.guildId,
			name: args.name,
			...(args.appliedTags === undefined ? {} : { appliedTags: [...args.appliedTags] }),
			...this.forumPostOverride,
		};
		this.#channels.set(thread.id, thread);
		return { ...thread };
	}

	async patchChannel(args: PatchChannelArgs): Promise<void> {
		this.calls.push({ method: "patchChannel", ...args });
		this.#maybeFail("patchChannel");
		const info = this.#channels.get(args.channelId);
		if (info !== undefined)
			this.#channels.set(args.channelId, {
				...info,
				...(args.name === undefined ? {} : { name: args.name }),
				...(args.appliedTags === undefined ? {} : { appliedTags: args.appliedTags }),
			});
	}

	async addThreadMember(threadId: string, userId: string): Promise<void> {
		this.calls.push({ method: "addThreadMember", threadId, userId });
		this.#maybeFail("addThreadMember");
	}

	async getChannel(channelId: string): Promise<DiscordChannelInfo> {
		this.calls.push({ method: "getChannel", channelId });
		this.#maybeFail("getChannel");
		const info = this.#channels.get(channelId);
		if (info === undefined)
			throw new DiscordCallError("definitive", "discord_http_404:10003 Unknown Channel", 404, 10003);
		return { ...info };
	}

	async listActiveThreads(guildId: string): Promise<DiscordChannelInfo[]> {
		this.calls.push({ method: "listActiveThreads", guildId });
		this.#maybeFail("listActiveThreads");
		return (this.activeThreads.get(guildId) ?? []).map((thread) => ({ ...thread }));
	}

	async listMessages(args: ListMessagesArgs): Promise<DiscordMessageEvent[]> {
		this.calls.push({ method: "listMessages", ...args });
		this.#maybeFail("listMessages");
		const after = args.after === undefined ? undefined : BigInt(args.after);
		const before = args.before === undefined ? undefined : BigInt(args.before);
		const limit = args.limit ?? 50;
		const matching = (this.history.get(args.channelId) ?? [])
			.filter((m) => (after === undefined || BigInt(m.id) > after) && (before === undefined || BigInt(m.id) < before))
			.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
		// `after` pages from the oldest matching id (backfill, oldest first); no cursor or `before` takes the newest page,
		// newest first, as Discord's `GET /channels/{id}/messages` does.
		if (after !== undefined) return matching.slice(0, limit).map((m) => ({ ...m }));
		return matching
			.slice(-limit)
			.reverse()
			.map((m) => ({ ...m }));
	}

	async uploadFile(args: UploadFileArgs): Promise<{ id: string }> {
		const id = this.#nextId();
		this.calls.push({ method: "uploadFile", ...args, id });
		this.#maybeFail("uploadFile");
		return { id };
	}

	/** The real CDN download (host allowlist, size cap, image magic, atomic write) over `downloads` instead of the network. */
	async downloadAttachment(args: DownloadAttachmentArgs): Promise<void> {
		this.calls.push({ method: "downloadAttachment", ...args });
		this.#maybeFail("downloadAttachment");
		const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			this.downloadRequests.push({ url, headers: Object.fromEntries(new Headers(init?.headers)) });
			const body = this.downloads.get(url);
			const queued = this.downloadStatuses.get(url)?.shift();
			if (queued !== undefined) return new Response(body ?? "not found", { status: queued });
			return body === undefined ? new Response("not found", { status: 404 }) : new Response(body, { status: 200 });
		}) as typeof fetch;
		// No `retries` override: the fake downloads with the real default (2), like the socket transport does. The
		// backoff is recorded in `downloadWaits` instead of being waited out.
		const result = await downloadDiscordAttachment({
			...args,
			fetchImpl,
			sleepMs: async (ms) => void this.downloadWaits.push(ms),
		});
		if (!result.ok) throw new DiscordCallError("definitive", `attachment_download_failed:${result.error}`);
	}

	async respondInteraction(args: RespondInteractionArgs): Promise<void> {
		this.calls.push({ method: "respondInteraction", ...args });
		this.#maybeFail("respondInteraction");
	}

	async followupInteraction(args: FollowupInteractionArgs): Promise<void> {
		this.calls.push({ method: "followupInteraction", ...args });
		this.#maybeFail("followupInteraction");
	}

	async putGuildCommands(args: { applicationId: string; guildId: string; commands: readonly object[] }): Promise<void> {
		this.calls.push({ method: "putGuildCommands", ...args });
		this.#maybeFail("putGuildCommands");
	}

	async triggerTyping(channelId: string): Promise<void> {
		this.typing.push(channelId);
		this.#maybeFail("triggerTyping");
	}

	/** A gateway Ready (`resumed: false`, a new session) or Resumed after `start`. */
	emitReady(info: { resumed: boolean }): void {
		this.handlers?.ready?.(info);
	}

	/** A non-retryable gateway close after `start` (the real gateway has stopped itself by then). */
	emitFatal(error: DiscordGatewayFatalError): void {
		this.handlers?.fatal?.(error);
	}

	/** Guild roles as GUILD_CREATE / GUILD_ROLE_CREATE would bring them. */
	emitRoles(roles: ReadonlyArray<DiscordRole>, guildId?: string): void {
		this.handlers?.roles?.(guildId, roles);
	}

	/** A GUILD_CREATE snapshot: the guild's current channel/thread ids and role ids. */
	emitGuildSnapshot(guildId: string | undefined, channelIds: readonly string[], roleIds: readonly string[]): void {
		this.handlers?.guildSnapshot?.(guildId, channelIds, roleIds);
	}

	/** A channel or thread as `CHANNEL_UPDATE`, `THREAD_UPDATE` and the `GUILD_CREATE` lists bring it. */
	emitChannel(info: DiscordChannelInfo): void {
		this.handlers?.channel?.(info);
	}

	/** `CHANNEL_DELETE` / `THREAD_DELETE`. */
	emitChannelGone(id: string): void {
		this.handlers?.channelGone?.(id);
	}

	async emitMessage(event: DiscordMessageEvent): Promise<void> {
		await this.handlers?.message(event);
	}

	async emitMessageUpdate(event: DiscordMessageUpdate): Promise<void> {
		await this.handlers?.messageUpdate?.(event);
	}

	async emitInteraction(interaction: DiscordInteraction): Promise<void> {
		await this.handlers?.interaction(interaction);
	}
}
