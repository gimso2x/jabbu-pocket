import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { DiscordCallError, DiscordRateLimitedError } from "../channel/discord-errors";
import { type ApplicationInfo, parseApplicationInfo } from "./app-check";
import type { CreateForumPostArgs } from "./forum-tags";
import { parseJsonOrUndefined, readCappedResponseText } from "./response-body";
import { GLOBAL_EXEMPT, routeKey } from "./rest-route";
import type { PatchChannelArgs } from "./thread-status";
import {
	type AllowedMentions,
	type CreateMessageArgs,
	type DiscordChannelInfo,
	type DiscordMessageEvent,
	type EditMessageArgs,
	type FollowupInteractionArgs,
	type ListMessagesArgs,
	MESSAGE_CONTENT_LIMIT,
	type MessageReference,
	type MessageTarget,
	parseChannelInfo,
	type RateLimitInfo,
	type ReactionArgs,
	type RespondInteractionArgs,
	type StartThreadArgs,
	UPLOAD_LIMIT_BYTES,
	type UploadFileArgs,
} from "./transport";

export const DISCORD_API_BASE = "https://discord.com/api/v10";

/** Discord requires `DiscordBot (<url>, <version>)`; the version names this client, not the bot release. */
const DEFAULT_USER_AGENT = "DiscordBot (https://jabbu.invalid, 1)";

export interface DiscordRestOptions {
	token: string;
	baseUrl?: string;
	fetchImpl?: typeof fetch;
	now?: () => number;
	timeoutMs?: number;
}

function checkContent(content: string | undefined): void {
	if (content !== undefined && content.length > MESSAGE_CONTENT_LIMIT)
		throw new DiscordCallError("definitive", `discord content too long: ${content.length} > ${MESSAGE_CONTENT_LIMIT}`);
}

/** A delivery nonce goes out together with `enforce_nonce`, so Discord drops a repost of the same part. */
function nonce(nonceValue: string | undefined): Record<string, unknown> {
	return nonceValue === undefined ? {} : { nonce: nonceValue, enforce_nonce: true };
}

function reference(ref: MessageReference | undefined): Record<string, unknown> {
	return ref === undefined ? {} : { message_reference: { message_id: ref.messageId, fail_if_not_exists: false } };
}

function mentions(allowed: AllowedMentions | undefined): Record<string, unknown> {
	return allowed === undefined ? {} : { allowed_mentions: allowed };
}

/** Seconds (possibly fractional) to whole milliseconds, capped at 24 h so huge headers never overflow to `Infinity`; `undefined` when absent, non-finite, or not positive. */
function secondsToMs(value: unknown): number | undefined {
	const seconds = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
	return Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.ceil(seconds * 1000), 86_400_000) : undefined;
}

type RequestBody = { json: unknown } | { form: FormData };

/** Discord REST v10 over fetch with per-route/global 429 tracking; callers decide retries (4xx definitive, 5xx ambiguous). */
export class DiscordRest {
	readonly #token: string;
	readonly #baseUrl: string;
	readonly #fetch: typeof fetch;
	readonly #now: () => number;
	readonly #timeoutMs: number;
	/** Route key → epoch ms when its spent bucket resets. */
	readonly #blocked = new Map<string, number>();
	readonly #nextWait = new Map<string, { ms: number; at: number }>();
	#globalUntil = 0;

	constructor(options: DiscordRestOptions) {
		this.#token = options.token;
		this.#baseUrl = (options.baseUrl ?? DISCORD_API_BASE).replace(/\/$/, "");
		this.#fetch = options.fetchImpl ?? fetch;
		this.#now = options.now ?? Date.now;
		this.#timeoutMs = options.timeoutMs ?? 15_000;
	}

	/** Latest reset among the currently blocked routes (and a global block); 0 when nothing is blocked. */
	blockedUntil(): number {
		const now = this.#now();
		let until = this.#globalUntil > now ? this.#globalUntil : 0;
		for (const [key, reset] of this.#blocked) {
			if (reset <= now) this.#blocked.delete(key);
			else if (reset > until) until = reset;
		}
		return until;
	}

	blockedCount(): number {
		return this.#blocked.size;
	}

	async #request(method: string, path: string, body?: RequestBody, timeoutMs = this.#timeoutMs, rate?: RateLimitInfo) {
		const key = routeKey(method, path);
		const now = this.#now();
		// Per-interaction keys never repeat: drop entries whose reset has passed, or they pile up.
		for (const [blockedKey, reset] of this.#blocked) if (reset <= now) this.#blocked.delete(blockedKey);
		const globalUntil = GLOBAL_EXEMPT.test(path) ? 0 : this.#globalUntil;
		const until = Math.max(globalUntil, this.#blocked.get(key) ?? 0);
		if (until > now) throw new DiscordRateLimitedError(until - now, globalUntil > now);

		const headers: Record<string, string> = { authorization: `Bot ${this.#token}`, "user-agent": DEFAULT_USER_AGENT };
		let payload: string | FormData | undefined;
		if (body !== undefined && "json" in body) {
			headers["content-type"] = "application/json";
			payload = JSON.stringify(body.json);
		} else if (body !== undefined) payload = body.form;
		let res: Response;
		const init = { method, headers, body: payload, signal: AbortSignal.timeout(timeoutMs) };
		try {
			res = await this.#fetch(`${this.#baseUrl}${path}`, init);
		} catch (err) {
			const { name, message } = err as Error;
			const detail = `${method} /${path.split("/")[1] ?? ""}: ${name}: ${message}`;
			throw new DiscordCallError("ambiguous", `discord request failed: ${detail}`, undefined, undefined, err);
		}

		const text = await readCappedResponseText(res);
		const parsed = parseJsonOrUndefined(text);
		const fields = (typeof parsed === "object" && parsed !== null ? parsed : {}) as Record<string, unknown>;

		if (res.status === 429) {
			// A 429 with no retry_after anywhere (a non-API limiter): double the route's last wait, capped at 60 s.
			for (const [waitKey, wait] of this.#nextWait) if (now - wait.at > 60_000) this.#nextWait.delete(waitKey);
			const fallback = this.#nextWait.get(key)?.ms ?? 1_000;
			const retryAfterMs = secondsToMs(fields.retry_after) ?? secondsToMs(res.headers.get("retry-after")) ?? fallback;
			this.#nextWait.set(key, { ms: Math.min(Math.max(retryAfterMs * 2, 1_000), 60_000), at: now });
			const global =
				fields.global === true ||
				res.headers.get("x-ratelimit-global") === "true" ||
				res.headers.get("x-ratelimit-scope") === "global";
			const reset = this.#now() + retryAfterMs;
			// A block still running is never shortened: an answer that was in flight with an earlier 429 may carry less.
			if (global) this.#globalUntil = Math.max(this.#globalUntil, reset);
			else this.#blocked.set(key, Math.max(this.#blocked.get(key) ?? 0, reset));
			throw new DiscordRateLimitedError(retryAfterMs, global);
		}

		const resetAfter = secondsToMs(res.headers.get("x-ratelimit-reset-after"));
		const spent = res.headers.get("x-ratelimit-remaining") === "0";
		if (rate) Object.assign(rate, { remaining: spent ? 0 : undefined, resetAfterMs: resetAfter });
		if (spent && resetAfter !== undefined) {
			this.#blocked.set(key, Math.max(this.#blocked.get(key) ?? 0, this.#now() + resetAfter));
		} else if ((this.#blocked.get(key) ?? 0) <= now) {
			// Only an expired block goes: a response that was in flight when a 429 set one must not lift it.
			this.#blocked.delete(key);
		}

		if (res.ok) {
			if (res.status !== 204 && text !== "" && parsed === undefined)
				throw new DiscordCallError("ambiguous", `discord ${method} returned HTTP ${res.status} without JSON`);
			return parsed;
		}
		const code = typeof fields.code === "number" ? fields.code : undefined;
		const message = typeof fields.message === "string" ? ` ${fields.message}` : "";
		throw new DiscordCallError(
			res.status >= 500 ? "ambiguous" : "definitive",
			`discord_http_${res.status}${code === undefined ? "" : `:${code}`}${message}`,
			res.status,
			code,
		);
	}

	/** `GET /gateway/bot`: the WebSocket URL to connect to. */
	async getGatewayBot(): Promise<{ url: string }> {
		const body = (await this.#request("GET", "/gateway/bot")) as { url?: unknown } | undefined;
		if (typeof body?.url !== "string") throw new DiscordCallError("ambiguous", "GET /gateway/bot returned no url");
		return { url: body.url };
	}

	/** GET /oauth2/applications/@me: 이 봇의 앱 기록(인텐트 플래그, 버튼 엔드포인트 주소). */
	async getCurrentApplication(): Promise<ApplicationInfo> {
		return parseApplicationInfo(await this.#request("GET", "/oauth2/applications/@me"));
	}

	/** `GET /users/@me`: the bot's own user (doctor's token check). */
	async getCurrentUser(): Promise<{ id: string; username: string | undefined }> {
		const body = (await this.#request("GET", "/users/@me")) as { id?: unknown; username?: unknown } | undefined;
		if (typeof body?.id !== "string") throw new DiscordCallError("ambiguous", "GET /users/@me returned no id");
		return { id: body.id, username: typeof body.username === "string" ? body.username : undefined };
	}

	/** `PATCH /users/@me`: the global display name (DMs and nickname-less servers show it; a username is ASCII only). */
	async patchCurrentUser(args: { displayName: string }): Promise<void> {
		await this.#request("PATCH", "/users/@me", { json: { display_name: args.displayName } });
	}

	async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
		checkContent(args.content);
		const body = await this.#request("POST", `/channels/${args.channelId}/messages`, {
			json: {
				...(args.content === undefined ? {} : { content: args.content }),
				...(args.embeds === undefined ? {} : { embeds: args.embeds }),
				...(args.components === undefined ? {} : { components: args.components }),
				...reference(args.messageReference),
				...mentions(args.allowedMentions),
				...nonce(args.nonce),
			},
		});
		return { id: messageId(body, "create message") };
	}

	async editMessage(args: EditMessageArgs): Promise<void> {
		checkContent(args.content);
		await this.#request("PATCH", `/channels/${args.channelId}/messages/${args.messageId}`, {
			json: {
				...(args.content === undefined ? {} : { content: args.content }),
				...(args.embeds === undefined ? {} : { embeds: args.embeds }),
				...(args.components === undefined ? {} : { components: args.components }),
				...mentions(args.allowedMentions),
			},
		});
	}

	async deleteMessage(args: MessageTarget): Promise<void> {
		await this.#request("DELETE", `/channels/${args.channelId}/messages/${args.messageId}`);
	}

	async pinMessage(args: MessageTarget): Promise<void> {
		await this.#request("PUT", `/channels/${args.channelId}/pins/${args.messageId}`);
	}

	addReaction = (args: ReactionArgs) => this.#reaction("PUT", args);
	removeReaction = (args: ReactionArgs) => this.#reaction("DELETE", args);

	async #reaction(method: string, args: ReactionArgs): Promise<RateLimitInfo> {
		const rate: RateLimitInfo = {}; // filled with the answer's rate-limit headers
		const path = `/channels/${args.channelId}/messages/${args.messageId}/reactions/${encodeURIComponent(args.emoji)}/@me`;
		await this.#request(method, path, undefined, undefined, rate);
		return rate;
	}

	async startThread(args: StartThreadArgs): Promise<{ id: string }> {
		const body = await this.#request("POST", `/channels/${args.channelId}/messages/${args.messageId}/threads`, {
			json: { name: args.name, auto_archive_duration: 1440 }, // hide after 24h idle (a new message reopens it), not the channel default (days)
		});
		return { id: messageId(body, "start thread") };
	}

	/** `POST /channels/{forum}/threads`: a forum post whose first message is `content`; resolves the new thread. */
	async createForumPost(args: CreateForumPostArgs): Promise<DiscordChannelInfo> {
		checkContent(args.content);
		const message = { content: args.content, allowed_mentions: { parse: [] } };
		const json = { name: args.name, auto_archive_duration: 1440, message, applied_tags: args.appliedTags ?? [] };
		return channelInfo(await this.#request("POST", `/channels/${args.channelId}/threads`, { json }), "POST /threads");
	}

	async addThreadMember(threadId: string, userId: string): Promise<void> {
		await this.#request("PUT", `/channels/${threadId}/thread-members/${userId}`);
	}

	async patchChannel({ channelId, appliedTags, ...json }: PatchChannelArgs): Promise<void> {
		const tags = appliedTags === undefined ? {} : { applied_tags: appliedTags };
		await this.#request("PATCH", `/channels/${channelId}`, { json: { ...json, ...tags } });
	}

	async getChannel(channelId: string): Promise<DiscordChannelInfo> {
		return channelInfo(await this.#request("GET", `/channels/${channelId}`), "GET /channels");
	}

	async listActiveThreads(guildId: string): Promise<DiscordChannelInfo[]> {
		const body = await this.#request("GET", `/guilds/${guildId}/threads/active`);
		const threads = (body as { threads?: unknown } | null)?.threads;
		if (typeof body !== "object" || body === null || !Array.isArray(threads))
			throw new DiscordCallError("ambiguous", "GET /threads/active returned no thread list");
		return threads.flatMap((raw) => parseChannelInfo(raw, guildId) ?? []);
	}

	async listMessages(args: ListMessagesArgs): Promise<DiscordMessageEvent[]> {
		const limit = args.limit ?? 50;
		if (!Number.isInteger(limit) || limit < 1 || limit > 100)
			throw new DiscordCallError("definitive", `discord message list limit must be 1-100, got ${limit}`);
		const query = new URLSearchParams();
		if (args.after !== undefined) query.set("after", args.after);
		query.set("limit", String(limit));
		const body = await this.#request("GET", `/channels/${args.channelId}/messages?${query}`);
		if (!Array.isArray(body)) throw new DiscordCallError("ambiguous", "GET /messages returned no list");
		const bad = (body as DiscordMessageEvent[]).find((message) => !/^\d+$/.test(message.id));
		if (bad !== undefined)
			throw new DiscordCallError("definitive", `GET /messages returned a non-numeric id: ${bad.id}`);
		// Discord answers newest-first; callers scan oldest-first.
		return (body as DiscordMessageEvent[]).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
	}

	async uploadFile(args: UploadFileArgs): Promise<{ id: string }> {
		checkContent(args.content);
		let size: number;
		try {
			size = (await stat(args.filePath)).size;
		} catch (err) {
			throw new DiscordCallError(
				"definitive",
				`discord upload: cannot read file (${(err as NodeJS.ErrnoException).code})`,
			);
		}
		if (size > UPLOAD_LIMIT_BYTES)
			throw new DiscordCallError("definitive", `discord upload too large: ${size} bytes > 25 MiB`);
		const filename = args.filename ?? basename(args.filePath);
		const form = new FormData();
		const payloadJson = JSON.stringify({
			...(args.content === undefined ? {} : { content: args.content }),
			attachments: [{ id: 0, filename }],
			...reference(args.messageReference),
			...mentions(args.allowedMentions),
			...nonce(args.nonce),
		});
		form.append("payload_json", payloadJson);
		form.append("files[0]", Bun.file(args.filePath), filename);
		// Not a wall-clock deadline (it would kill a slow upload): size-proportional, 256 KiB/s floor, 5 min cap.
		const timeoutMs = Math.min(300_000, Math.max(this.#timeoutMs, Math.ceil((size / 262_144) * 1000)));
		const body = await this.#request("POST", `/channels/${args.channelId}/messages`, { form }, timeoutMs);
		return { id: messageId(body, "upload") };
	}

	async respondInteraction(args: RespondInteractionArgs): Promise<void> {
		await this.#request("POST", `/interactions/${args.interactionId}/${args.token}/callback`, { json: args.response });
	}

	/** `POST /webhooks/{app}/{token}`: a message after the acknowledgement (the token outlives the 3 s callback). */
	async followupInteraction(args: FollowupInteractionArgs): Promise<void> {
		checkContent(args.content);
		await this.#request("POST", `/webhooks/${args.applicationId}/${args.token}`, {
			json: {
				...(args.content === undefined ? {} : { content: args.content }),
				...(args.flags === undefined ? {} : { flags: args.flags }),
			},
		});
	}

	/** `POST /channels/{id}/typing` (no body): the typing indicator for about 10 s. */
	async triggerTyping(channelId: string): Promise<void> {
		await this.#request("POST", `/channels/${channelId}/typing`);
	}
	async putGuildCommands(args: { applicationId: string; guildId: string; commands: readonly object[] }): Promise<void> {
		const path = `/applications/${args.applicationId}/guilds/${args.guildId}/commands`;
		await this.#request("PUT", path, { json: args.commands }); // replaces the guild's whole command list
	}
}

/** A channel object as the adapter caches it. */
function channelInfo(value: unknown, what: string): DiscordChannelInfo {
	const info = parseChannelInfo(value);
	if (info === undefined) throw new DiscordCallError("ambiguous", `${what} returned no channel`);
	return info;
}

/** The `id` of a created message or thread; a 2xx without one leaves the outcome unknown. */
function messageId(body: unknown, what: string): string {
	const id = typeof body === "object" && body !== null && "id" in body ? body.id : undefined;
	if (typeof id !== "string") throw new DiscordCallError("ambiguous", `discord ${what} returned no id`);
	return id;
}
