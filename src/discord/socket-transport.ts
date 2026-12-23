import { DiscordCallError } from "../channel/discord-errors";
import { type GatewayLifecycleEvent, preflightApplication } from "./app-check";
import { downloadDiscordAttachment } from "./attachments";
import { DiscordGateway } from "./gateway";
import { DiscordRest } from "./rest";
import type { PatchChannelArgs } from "./thread-status";
import type {
	CreateMessageArgs,
	DiscordChannelInfo,
	DiscordGatewayFatalError,
	DiscordHandlers,
	DiscordMessageEvent,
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
} from "./transport";

export interface DiscordSocketTransportOptions {
	/** REST base (tests point it at a local server); the gateway URL comes from its `GET /gateway/bot`. */
	baseUrl?: string;
	fetchImpl?: typeof fetch;
	/** Applied once at start as the bot's global display name (`PATCH /users/@me`); a failure is logged, not fatal. */
	displayName?: string;
	/** Every Ready/Resumed; a new session (`resumed: false`) is where missed-message backfill starts. */
	onReady?: (info: { resumed: boolean }) => void;
	/** A non-retryable gateway close: Discord stops, the rest of the daemon keeps running. */
	onFatal?: (error: DiscordGatewayFatalError) => void;
	onLifecycle?: (event: GatewayLifecycleEvent) => void;
	/** Wait between preflight retries and attachment download retries (tests inject an instant one); defaults to a real timer. */
	sleepMs?: (ms: number) => Promise<void>;
	/** The REST rate-limit clock (tests advance a fake one alongside `sleepMs`); defaults to `Date.now`. */
	now?: () => number;
}

/** Gateway + REST. The token is passed in by the caller (read from its secret file by config); never logged here. */
export class DiscordSocketTransport implements DiscordTransport {
	readonly #token: string;
	readonly #rest: DiscordRest;
	readonly #options: DiscordSocketTransportOptions;
	readonly #createdAt = Date.now();
	#gateway: DiscordGateway | undefined;
	#preflight: AbortController | undefined;
	readonly patchChannel = (args: PatchChannelArgs): Promise<void> => this.#rest.patchChannel(args);
	readonly pinMessage = (args: MessageTarget): Promise<void> => this.#rest.pinMessage(args);
	readonly addThreadMember = (threadId: string, userId: string): Promise<void> =>
		this.#rest.addThreadMember(threadId, userId);
	readonly triggerTyping = (channelId: string): Promise<void> => this.#rest.triggerTyping(channelId);
	readonly putGuildCommands = (args: { applicationId: string; guildId: string; commands: readonly object[] }) =>
		this.#rest.putGuildCommands(args);
	constructor(tokens: { botToken: string }, options: DiscordSocketTransportOptions = {}) {
		this.#token = tokens.botToken;
		this.#options = options;
		this.#rest = new DiscordRest({
			token: tokens.botToken,
			...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
			...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
			...(options.now === undefined ? {} : { now: options.now }),
		});
	}

	async start(handlers: DiscordHandlers): Promise<{ botUserId: string; applicationId: string }> {
		if (this.#gateway !== undefined) throw new Error("discord transport already started");
		const lifecycle = this.#options.onLifecycle ?? (() => {});
		let fatal: DiscordGatewayFatalError | undefined; // a close for good while this start is in flight
		const gateway = new DiscordGateway({
			token: this.#token,
			url: async () => (await this.#rest.getGatewayBot()).url,
			handlers,
			onReady: (info) => {
				lifecycle({ type: "connected", ...(info.resumed ? { detail: "resumed" } : {}) });
				this.#options.onReady?.(info);
				handlers.ready?.(info);
			},
			onFatal: (error) => {
				fatal ??= error;
				if (this.#gateway === gateway) this.#gateway = undefined; // a dead gateway holds no slot: a later start() builds a fresh one
				this.#options.onFatal?.(error);
				handlers.fatal?.(error);
			},
			// Structured only: the daemon logs `discord_gateway_error`; a console line here would log each error twice.
			onError: (error) => lifecycle({ type: "error", detail: error.message }),
			onReconnect: (reason) => lifecycle({ type: "reconnecting", detail: reason }),
		});
		this.#gateway = gateway;
		const preflight = new AbortController();
		this.#preflight = preflight;
		let ids: { botUserId: string; applicationId: string };
		try {
			await preflightApplication(this.#rest, { ...this.#options, signal: preflight.signal }, handlers);
			if (this.#gateway !== gateway) throw new Error("discord transport stopped before start"); // a stop during preflight already stopped this gateway and cleared the slot
			ids = await gateway.start();
		} catch (err) {
			if (this.#gateway === gateway) this.#gateway = undefined; // no stale gateway: a later start() builds a fresh one
			throw err;
		}
		const displayName = this.#options.displayName;
		if (displayName !== undefined) {
			await this.#rest
				.patchCurrentUser({ displayName })
				// Logged, not fatal: the failure reaches the structured log as `discord_display_name_failed` (`onLifecycle`).
				.catch((err: Error) => lifecycle({ type: "display_name_failed", detail: err.message }));
		}
		if (fatal !== undefined) throw fatal; // a fatal close during the start must not report success
		if (this.#gateway !== gateway) throw new Error("discord transport stopped before start"); // a stop during the start must not report success
		return ids;
	}

	connectionState(): { state: "up" | "down"; since: number } {
		return this.#gateway?.connectionState() ?? { state: "down", since: this.#createdAt };
	}

	async stop(): Promise<void> {
		this.#preflight?.abort(new Error("discord transport stopped before start"));
		this.#gateway?.stop();
		this.#gateway = undefined;
	}

	/** When the latest spent REST bucket reopens (0 = none); the delivery pump defers instead of posting into it. */
	blockedUntil(): number {
		return this.#rest.blockedUntil();
	}

	createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
		return this.#rest.createMessage(args);
	}

	editMessage(args: EditMessageArgs): Promise<void> {
		return this.#rest.editMessage(args);
	}

	deleteMessage(args: MessageTarget): Promise<void> {
		return this.#rest.deleteMessage(args);
	}

	addReaction = (args: ReactionArgs): Promise<RateLimitInfo> => this.#rest.addReaction(args);
	removeReaction = (args: ReactionArgs): Promise<RateLimitInfo> => this.#rest.removeReaction(args);

	startThread(args: StartThreadArgs): Promise<{ id: string }> {
		return this.#rest.startThread(args);
	}

	getChannel(channelId: string): Promise<DiscordChannelInfo> {
		return this.#rest.getChannel(channelId);
	}

	listActiveThreads(guildId: string): Promise<DiscordChannelInfo[]> {
		return this.#rest.listActiveThreads(guildId);
	}

	listMessages(args: ListMessagesArgs): Promise<DiscordMessageEvent[]> {
		return this.#rest.listMessages(args);
	}

	uploadFile(args: UploadFileArgs): Promise<{ id: string }> {
		return this.#rest.uploadFile(args);
	}

	async downloadAttachment(args: DownloadAttachmentArgs): Promise<void> {
		// 5xx/network retries wait 1 s, then 2 s: the default 0 would hit a struggling CDN three times back-to-back.
		const result = await downloadDiscordAttachment({
			...args,
			retryDelayMs: 1_000,
			...(this.#options.fetchImpl === undefined ? {} : { fetchImpl: this.#options.fetchImpl }),
			...(this.#options.sleepMs === undefined ? {} : { sleepMs: this.#options.sleepMs }),
		});
		if (!result.ok) throw new DiscordCallError("definitive", `attachment_download_failed:${result.error}`);
	}

	respondInteraction(args: RespondInteractionArgs): Promise<void> {
		return this.#rest.respondInteraction(args);
	}

	followupInteraction(args: FollowupInteractionArgs): Promise<void> {
		return this.#rest.followupInteraction(args);
	}
}
