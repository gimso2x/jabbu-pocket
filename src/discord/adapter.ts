// Discord's inbound path and delivery sender (owner gate, addressing, 👀 + ⏳ status, shared delivery pump).
import type { ChannelAdapter, ChannelPolicy, NoticeProgress, OwnerIngest } from "../channel/adapter";
import { recoveryNotice } from "../channel/backfill";
import type { DeliveryAttempt } from "../channel/delivery-result";
import {
	DEFAULT_PEER_HOP_LIMIT,
	guardInbound,
	isChannelMessageAddressed,
	PEER_HOP_NOTICE,
	type PeerBotList,
	recordInbound,
	recordPeerInbound,
	resolveThreadLinks,
	settleCardReply,
} from "../channel/inbound";
import { renderMentions } from "../channel/port";
import {
	answerFooter,
	DeliveryPump,
	type DeliveryResolution,
	type DeliverySendResult,
	deliverySender,
	failedDelivery,
	finishDeliveryStatus,
} from "../channel/pump";
import { RetryAfterGate } from "../channel/retry";
import { type StatusEntry, StatusTracker } from "../channel/status";
import {
	createStatusMessage,
	editStatusMessage,
	removeStatusMessage,
	swapStatusReaction,
} from "../channel/status-message";
import {
	cutCodePointSafe,
	DENIED_TEXT,
	errorFields,
	errorText,
	type FinalOutcome,
	oneLine,
	progressLine,
	STATUS_MIN_INTERVAL_MS,
	withoutRedeliveredMark,
} from "../channel/text";
import type {
	AdapterClock,
	CoreSink,
	DeliveryItem,
	DeliverySource,
	FateOf,
	IngestOutcome,
	StatusStart,
} from "../channel/types";
import type { TurnProgress } from "../core/mailbox";
import {
	isCommandText,
	isOwner,
	normalizeInbound,
	normalizePeerInbound,
	originKeyForMessage,
	parseThreadRef,
	TOP_LEVEL_TS,
	threadRefOf,
} from "../core/normalize";
import { parseChatOrigin } from "../core/origin-key";
import { parseCommand } from "../core/types";
import type { Logger } from "../log";
import { redact } from "../redact";
import type { DiscordAdapterOptions } from "./adapter-options";
import { removeLeftoverStatus } from "./adapter-status";
import { buttonRows } from "./components";
import { forwardedTexts, referencedMessageText, refInOtherChannel, refMismatch } from "./message-ref";
import { type PeerWake, peerWakeFor } from "./peer-wake";

export type { DiscordAdapterOptions } from "./adapter-options";

import { DiscordCallError, DiscordRateLimitedError } from "../channel/discord-errors";
import { type BackfillCursors, DiscordBackfill, snowflakeTime } from "./backfill";
import { markSeenMessage, seedBackfillTarget, seedOwnerThreads } from "./backfill-targets";
import type { DiscordEmbed } from "./card";
import { type Destination, type DiscordChannel, isThreadChannel, PUBLIC_THREAD, THREAD_EXISTS } from "./channel";
import { ChatThreadStatus } from "./chat-thread-status";
import { isKnownThread, isThreadGone, throwIfThreadDeleted } from "./deleted-thread";
import { backfillEditAt, EDIT_WINDOW_MS, isUnrecordedBackfillEdit } from "./edit-window";
import { toDiscordEmoji } from "./emoji";
import { CLOCK_SKEW_MS, holdsSameBody, lookupPostedMessage } from "./history-match";
import { type AttachmentDeps, collectDiscordAttachments } from "./inbound-attachments";
import { InlineRoots } from "./inline-root";
import { ackInteraction, SEEN_INTERACTIONS_MAX } from "./interaction-ack";
import { type DiscordPart, renderDiscordMessages } from "./messages";
import { capQuoted, chunkPlain } from "./parts";
import { mergeBackfillPeerParts, notePeerSeen, PEER_PART_WAIT_MS, PeerParts, peerText } from "./peer-posts";
import { peerThreadPromoter } from "./peer-thread";
import { ReactionPacer } from "./reaction-pacer";
import {
	handleSecretModalInteraction,
	isSecretModalCustomId,
	SecretModalBroker,
	type SecretModalHandle,
	type SecretModalOptions,
} from "./secret-modal";
import {
	APPLICATION_COMMAND,
	handleSlashInteraction,
	presetChoices,
	type SlashCommandDeps,
	syncSlashCommands,
} from "./slash-commands";
import { workingThreadName } from "./thread-status";
import {
	type DiscordHandlers,
	type DiscordInteraction,
	type DiscordMessageEvent,
	type DiscordMessageUpdate,
	type DiscordTransport,
	deliveryNonce,
	MESSAGE_CONTENT_LIMIT,
	type RateLimitInfo,
} from "./transport";
import { INTERVAL_TIMERS, TYPING_INTERVAL_MS, TYPING_MAX_MS, type TypingEntry, type TypingTimers } from "./typing";

/** Message types the bot reads: a plain message and a reply. Everything else is a system message. */
const READ_TYPES: ReadonlySet<number> = new Set([0, 19]);
/** Drop reasons that get no seen mark: verdicts that never change, and a failure the recovery has to retry. */
const UNMARKED_DROPS: ReadonlySet<string> = new Set(["subtype", "bot_message", "not_owner", "thread_start_failed"]);
/** First line of an edited owner message's text: the model sees an edit, not a new request. */
const EDIT_MARKER = "[오너가 앞 글을 고쳤다 — 이미 답했다면 바뀐 부분만 반영한다]";
const DM_CHANNEL = 1;
/** Interaction type of a message component (button click). */
const MESSAGE_COMPONENT = 3;
/** Interaction type of a modal submit. */
const MODAL_SUBMIT = 5;
/** Interaction callback types: a message (with flags), and the deferred update that only acknowledges a click. */
const CHANNEL_MESSAGE = 4;
const DEFERRED_UPDATE_MESSAGE = 6;
/** Message flag: only the clicking user sees the response. */
const EPHEMERAL = 64;
/** The ephemeral line after a click that was acknowledged but could not be carried out. */
const ACTION_FAILURE_TEXT = "버튼을 처리하지 못했습니다 — 다시 눌러 주세요";
/** Ephemeral answer when a button click comes from a server outside `channels.discord.guildIds`. */
const ACTION_GUILD_DENIED_TEXT = "이 서버에서는 버튼 요청을 받지 않습니다";
/** Messages whose refused-thread notice was posted; the set is emptied past this. */
const THREAD_NOTICE_MEMORY = 1000;
/** Characters of the replied-to post put in the prompt's context line. */
const REPLY_CONTEXT_MAX = 300;
/** The longest `start()` waits for the first Ready; a gateway that is still failing to connect goes on in the background. */
export const START_WAIT_MS = 30_000;
/** Where one owner message is: the channel it was posted in and its id (👀 goes there). */
interface MessageSpot {
	channelId: string;
	messageId: string;
}

/** One adapter-level block per kind of call, and per destination channel for posts: a 429 on one channel must not stop another channel's posts or status edits. */
type Route = `post:${string}` | `react:${string}` | "edit" | "delete" | "typing";
export class DiscordAdapter implements ChannelAdapter {
	readonly platform = "discord" as const;
	readonly #port: DiscordChannel;
	readonly #transport: DiscordTransport;
	readonly #core: CoreSink;
	readonly #owner: string;
	readonly #clock: AdapterClock;
	readonly #log: Logger;
	#guildIds: ReadonlySet<string> | undefined;
	#mentionFree: ReadonlySet<string>;
	readonly #inline: InlineRoots;
	readonly #logChannel: string | undefined;
	#requireMention: boolean;
	readonly #peerBots: PeerBotList;
	readonly #peerWake: PeerWake;
	#peerHopLimit: { turns: number; windowMinutes: number };
	readonly #onInboundFailure: (() => void) | undefined;
	/** Where inbound attachments go and how they are fetched (see `collectDiscordAttachments`). */
	readonly #attachments: AttachmentDeps;
	readonly #status: StatusTracker;
	readonly #threadStatus: ChatThreadStatus;
	readonly #rowFate: DeliverySource["rowFate"];
	/** Typing per thread ref; a stopped entry stays until finishStatus so the same turn is not typed again. */
	readonly #typing = new Map<string, TypingEntry>();
	readonly #typingTimers: TypingTimers;
	readonly #gate: RetryAfterGate;
	readonly #pacer: ReactionPacer;
	readonly #pump: DeliveryPump;
	readonly #recovery: DiscordBackfill | undefined;
	readonly #backfillCursors: BackfillCursors | undefined;
	/** Events taken from the live gateway: only those leave a seen mark for the recovery. */
	readonly #live = new WeakSet<object>();
	/** Recovered server roots that opened their thread until their scan notice picks one; `#seenInteractions` deduplicates replayed interactions. */
	readonly #seenInteractions = new Set<string>();
	readonly #secretModals = new SecretModalBroker();
	/** Slash commands (`/preset` …): the same owner/server gates and the `!name` pipeline (`slash-commands.ts`). */
	readonly #slash: SlashCommandDeps;
	#applicationId: string | undefined;
	readonly #threadNoticeSent = new Set<string>();
	readonly #recoveredThreads = new Set<string>();
	/** Serialized chains in flight: `place:<channel>` for placement, thread refs for intake. */
	readonly #chains = new Map<string, Promise<void>>();
	#ready: Promise<string | undefined> = Promise.resolve(undefined);
	#startError: unknown; // what transport.start() rejected with; start() throws it as the cause
	readonly #startWaitMs: number;
	readonly #peerParts: PeerParts;
	readonly #peerThread: ReturnType<typeof peerThreadPromoter>;
	readonly #onFatal: ((error: Error) => void) | undefined;
	readonly #confirmedBodies: DiscordAdapterOptions["confirmedBodies"];
	/** `start()` has returned (Ready, or the wait ran out): a fatal close from here on is for the daemon to handle. */
	#startReturned = false;
	/** A fatal (gateway close or a failed start after `start()` returned) was handed to `onFatal` in this start cycle: it is told once. */
	#fatalReported = false;
	/** The live gather of a mentioned peer post still waiting for its later parts, by part key: a backfill pass of the same post joins it. */
	readonly #liveGathers = new Map<string, { id: string; gathered: Promise<string> }>();
	#botUserId: string | undefined;
	/** Servers the gateway has shown (`GUILD_CREATE`): the idle-thread sweep scans these when no `guildIds` allowlist is set. */
	readonly #seenGuildIds = new Set<string>();
	/** Managed bot roles seen on the gateway (`tags.bot_id`): role id → the bot's user id. */
	readonly #botRoles = new Map<string, { botId: string; guildId: string | undefined }>();
	constructor(options: DiscordAdapterOptions) {
		this.#port = options.channel;
		this.#transport = options.channel.transport;
		this.#core = options.core;
		this.#port.useKnownThread((threadRef) => isKnownThread(this.#core, threadRef, options));
		this.#port.useSecretModal((options) => this.requestSecretModal(options));
		this.#port.useThreadArchiveSource({
			botUserId: () => this.#botUserId,
			guildIds: () => this.#guildIds,
			observedGuildIds: () => [...this.#seenGuildIds],
			log: options.log,
		});
		this.#owner = options.ownerUserId;
		this.#clock = options.clock;
		this.#log = options.log;
		this.#guildIds = options.guildIds === undefined ? undefined : new Set(options.guildIds);
		this.#mentionFree = new Set(options.mentionFreeChannels ?? []);
		this.#inline = new InlineRoots(options.inline, this.#port);
		this.#logChannel = options.logChannel;
		this.#requireMention = options.requireMention === true;
		this.#peerBots = options.peerBots ?? [];
		this.#peerHopLimit = options.peerHopLimit ?? DEFAULT_PEER_HOP_LIMIT;
		this.#onInboundFailure = options.onInboundFailure;
		this.#attachments = {
			mediaRoot: options.mediaRoot,
			log: this.#log,
			download: (args) => this.#transport.downloadAttachment(args),
		};
		this.#typingTimers = options.typingTimers ?? INTERVAL_TIMERS;
		this.#startWaitMs = options.startWaitMs ?? START_WAIT_MS;
		this.#peerParts = new PeerParts(options.peerPartWaitMs ?? PEER_PART_WAIT_MS);
		this.#peerThread = peerThreadPromoter(this.#port, this.#peerBots, this.#inline, this.#log);
		this.#peerWake = peerWakeFor(this.#peerBots, {
			ownerUserId: this.#owner,
			botUserId: () => this.#botUserId,
			guildIds: () => this.#guildIds,
			logChannelId: this.#logChannel,
			roleTokensOf: (userId) => this.#roleTokensOf(userId),
			log: this.#log,
			overrides: options.peerWake,
		});
		this.#onFatal = options.onFatal;
		this.#confirmedBodies = options.confirmedBodies;
		this.#slash = {
			transport: this.#transport,
			clock: this.#clock,
			log: this.#log,
			core: this.#core,
			ownerUserId: this.#owner,
			guildIds: () => this.#guildIds,
			logChannelId: this.#logChannel,
			seen: this.#seenInteractions,
			channelInfo: (id) => this.#port.channelInfo(id),
			presets: options.presets,
		};
		this.#gate = new RetryAfterGate({
			clock: options.clock,
			park: (route, retryAfterMs) => options.log.warn("discord_rate_limited", { route, retry_after_ms: retryAfterMs }),
		});
		this.#pacer = new ReactionPacer(options.clock, options.reactionWait);
		this.#rowFate = options.deliveries.rowFate;
		this.#pump = new DeliveryPump({
			source: options.deliveries,
			sender: deliverySender({
				gate: this.#gate,
				key: (delivery) => {
					const target = delivery === undefined ? undefined : parseThreadRef(delivery.threadRef);
					return `post:${target === undefined ? "" : target.threadTs === TOP_LEVEL_TS ? target.channel : target.threadTs}`;
				},
				blockedReason: "discord createMessage",
				send: (delivery) => this.#send(delivery),
				finish: (delivery, result) => this.#finishDelivered(delivery, result, options.deliveries),
				resolveAmbiguous: (delivery, failed) => this.#resolveAmbiguous(delivery, failed),
			}),
			clock: options.clock,
			log: options.log,
		});
		this.#threadStatus = new ChatThreadStatus(this.#port, options);
		this.#status = new StatusTracker({
			persist: options.recovery && {
				cursors: options.recovery.cursors,
				log: options.log,
				removeLeftover: (target) =>
					removeLeftoverStatus(target, this.#log, () =>
						this.#call("delete", () => this.#transport.deleteMessage(target)),
					),
			},
			clock: options.clock,
			intervalMs: STATUS_MIN_INTERVAL_MS,
			platform: {
				create: (entry, text) => this.#createStatus(entry, text),
				edit: (entry, text, final) => this.#editStatus(entry, text, final),
				remove: (entry) => this.#removeStatus(entry),
				removeEyes: (target) =>
					this.#swapReaction(target.channelId, () =>
						this.#transport.removeReaction({
							channelId: target.channelId,
							messageId: target.messageId,
							emoji: toDiscordEmoji("eyes"),
						}),
					),
				addMark: (target, mark) =>
					this.#swapReaction(target.channelId, () =>
						this.#transport.addReaction({
							channelId: target.channelId,
							messageId: target.messageId,
							emoji: toDiscordEmoji(mark),
						}),
					),
			},
		});
		const recovery = options.recovery;
		this.#recovery =
			recovery === undefined
				? undefined
				: new DiscordBackfill({
						transport: this.#transport,
						cursors: recovery.cursors,
						log: options.log,
						now: () => options.clock.now(),
						targets: () => recovery.targets(),
						maxPages: recovery.maxPages,
						timers: options.backfillTimers,
						ready: async () => (await this.#ready) !== undefined,
						locate: (channelId) => this.#port.locate(channelId),
						preparePage: (msgs, carried, hold) =>
							mergeBackfillPeerParts(
								msgs,
								this.#botUserId,
								new Set(this.#peerBots.map((p) => p.userId)),
								this.#roleTokensOf(this.#botUserId ?? ""),
								carried,
								hold,
							),
						ingest: async (event) => {
							const opened: string[] = [];
							const outcome = await this.#processMessage(
								event,
								[],
								false,
								() => opened.push(event.id),
								undefined,
								true,
							);
							if (opened.length > 0 && outcome === "recorded") this.#recoveredThreads.add(event.id);
							return outcome;
						},
						notify: (target) => this.#recoveryNotice(target),
					});
		this.#backfillCursors = recovery?.cursors;
	}
	get botUserId(): string | undefined {
		return this.#botUserId;
	}
	/** `<@&role>` tokens of the managed roles of the bot with this user id. */
	#roleTokensOf(userId: string): string[] {
		return [...this.#botRoles].filter(([, role]) => role.botId === userId).map(([roleId]) => `<@&${roleId}>`);
	}
	/** Waits for the first Ready no longer than `startWaitMs`; a fatal close (4004/4014) before that rejects, one after it goes to `onFatal`. */
	async start(): Promise<void> {
		const handlers: DiscordHandlers = {
			message: (event) => this.handleMessage(event),
			messageUpdate: (event) => this.handleMessageUpdate(event),
			interaction: (interaction) => this.handleInteraction(interaction),
			// A new session lost the events in between (a resume replays them); the first Ready is the daemon's own startup recover(). Marks go first.
			ready: ({ resumed }) => {
				if (resumed || this.#botUserId === undefined) return;
				this.#inline.forgetAllMarks();
				this.recover();
			},
			fatal: (error) => this.#reportFatal(error),
			channel: (info) => this.#inline.remember(info),
			channelGone: (id) => this.#port.noteDeleted(id),
			roles: (guildId, roles) => {
				for (const role of roles) {
					// Gateway payloads are not validated upstream: a role that is not an object is skipped.
					if (typeof role !== "object" || role === null || typeof role.id !== "string") continue;
					if (typeof role.tags?.bot_id === "string") this.#botRoles.set(role.id, { botId: role.tags.bot_id, guildId });
				}
			},
			guildSnapshot: (guildId, channelIds, roleIds) => {
				if (guildId !== undefined) this.#seenGuildIds.add(guildId);
				if (guildId === undefined || (channelIds.length === 0 && roleIds.length === 0)) return;
				this.#port.forgetGuildChannels(guildId, new Set(channelIds));
				for (const [roleId, role] of this.#botRoles)
					if (role.guildId === guildId && !roleIds.includes(roleId)) this.#botRoles.delete(roleId);
				this.#recoverNewThreads(guildId, channelIds);
			},
		};
		this.#fatalReported = false;
		this.#startError = undefined;
		this.#recovery?.resume();
		this.#ready = this.#transport.start(handlers).then(
			({ botUserId, applicationId }) => {
				this.#botUserId = botUserId;
				this.#applicationId = applicationId;
				this.#log.info("discord_ready", { bot_user_id: botUserId });
				void syncSlashCommands(this.#slash, applicationId);
				return botUserId;
			},
			(err: unknown) => {
				this.#log.error("discord_start_failed", { ...errorFields(err) });
				this.#startError = err;
				// `start()` already returned (pending): nobody awaits this failure, so the daemon is told like a fatal close.
				this.#reportFatal(err);
				return undefined;
			},
		);
		const wait = Promise.withResolvers<"pending">();
		const timer = setTimeout(() => wait.resolve("pending"), this.#startWaitMs);
		const first = await Promise.race([this.#ready, wait.promise]).finally(() => clearTimeout(timer));
		const startError = this.#startError;
		if (first === undefined)
			throw new Error(`discord gateway did not come up: ${oneLine(errorText(startError), 200)}`, { cause: startError });
		if (first === "pending") this.#log.warn("discord_start_pending", { wait_ms: this.#startWaitMs });
		this.#startReturned = true;
		// The start failed between the wait running out and this line: its rejection handler ran too early to report.
		if (first === "pending" && this.#startError !== undefined) this.#reportFatal(this.#startError);
	}
	/** Owner threads opened while the bot was down (the snapshot lists the active ones) get a recovery pass. */
	#recoverNewThreads(guildId: string, channelIds: ReadonlyArray<string>): void {
		if (this.#guildIds !== undefined && !this.#guildIds.has(guildId)) return;
		const threads = channelIds.flatMap((id) => this.#port.cached(id) ?? []);
		if (seedOwnerThreads(this.#backfillCursors, this.#clock.now(), this.#owner, threads) > 0) this.recover();
	}

	/** A fatal goes to `onFatal` once per start cycle and only once `start()` has returned (before that it rejects `start()` itself). */
	#reportFatal(error: unknown): void {
		if (!this.#startReturned || this.#fatalReported) return;
		this.#fatalReported = true;
		this.#onFatal?.(error instanceof Error ? error : new Error(errorText(error)));
	}

	async stop(): Promise<void> {
		this.#recovery?.stop();
		this.#peerWake.stopAll();
		for (const typing of this.#typing.values()) this.#haltTyping(typing);
		this.#typing.clear();
		this.#secretModals.dispose();
		await this.#transport.stop();
	}
	connectionState = (): { state: "up" | "down"; since: number } | undefined => this.#transport.connectionState?.();
	/** Starts a missed-message pass over every Discord conversation's channel (one at a time; extra triggers coalesce). */
	recover = (): void => this.#recovery?.trigger();
	/** Resolves once no recovery pass runs or waits (tests, shutdown). */
	recoveryIdle = (): Promise<void> => this.#recovery?.waitForIdle() ?? Promise.resolve();
	/** Clears quarantine for the named channels (or all known targets) and triggers recovery if any were cleared. */
	recheckUnreadableChannels = (channelIds?: readonly string[]): number => {
		const cleared = this.#recovery?.clearQuarantine(channelIds) ?? 0;
		if (cleared > 0) this.recover();
		return cleared;
	};
	/** Config reload: `peerHopLimit`, Discord's `channels.discord` policy keys, and `/preset` slash choices apply live. */
	setChannelPolicy(policy: ChannelPolicy): void {
		const prevChoices = presetChoices(this.#slash.presets);
		this.#peerHopLimit = policy.peerHopLimit ?? DEFAULT_PEER_HOP_LIMIT;
		this.#guildIds = policy.guildIds === undefined ? undefined : new Set(policy.guildIds);
		this.#mentionFree = new Set(policy.mentionFreeChannels ?? []);
		this.#requireMention = policy.requireMention === true;
		if ("presets" in policy) {
			this.#slash.presets = policy.presets;
			if (
				this.#applicationId !== undefined &&
				JSON.stringify(prevChoices) !== JSON.stringify(presetChoices(policy.presets))
			)
				void syncSlashCommands(this.#slash, this.#applicationId);
		}
	}
	/** An owner message the daemon puts in, fed through the live path as the owner's own message. */
	async ingestOwner(input: OwnerIngest): Promise<IngestOutcome> {
		const botUserId = await this.#ready;
		const where = { id: input.messageId, channel_id: input.conversationId };
		// `kind` is the caller's guess (`ch` for a thread ref, whatever an inject was given); the channel itself tells a DM.
		// A DM whose lookup fails for the moment is taken at the caller's word, as an unknown (404) one is.
		const conversation = await this.#port.channelInfo(input.conversationId).catch((err: unknown) => {
			if (input.kind === "ch") throw err;
			this.#log.warn("inject_dm_unverified", { channel: input.conversationId, error: errorText(err) });
			return undefined;
		});
		// A `ch` lookup that fails is not a DM: dropping it beats taking a server channel's inject for one.
		if (input.kind === "ch" && conversation === undefined) return this.#drop(where, "channel_lookup_failed");
		const inChannel = conversation?.guildId !== undefined;
		// A server channel named as a DM is refused: remembered as one, its threads would be answered in the channel body.
		if (input.kind === "dm" && inChannel) return this.#drop(where, "not_a_dm");
		if (!inChannel) this.#port.remember({ id: input.conversationId, type: DM_CHANNEL });
		const dest = await this.#port.destination(input.conversationId, input.threadId);
		return this.#processMessage(
			{
				id: input.messageId,
				channel_id: dest.channelId,
				...(dest.messageReference ? { message_reference: { message_id: dest.messageReference.messageId } } : {}),
				guild_id: conversation?.guildId,
				author: { id: this.#owner },
				content: `${inChannel && botUserId !== undefined ? `<@${botUserId}> ` : ""}${input.text}`,
				type: 0,
			},
			input.quoted ?? [],
			input.injected === true,
		);
	}

	// ---- Discord calls with per-route Retry-After blocking ----
	async #call<T>(route: Route, fn: () => Promise<T>): Promise<T> {
		return this.#gate.call(
			route,
			fn,
			(remainingMs) => new DiscordRateLimitedError(remainingMs),
			(err) => (err instanceof DiscordRateLimitedError ? err.retryAfterMs : undefined),
		);
	}
	/** A reaction call paced per channel (Discord's reaction bucket), under that channel's own Retry-After block. */
	#react(channelId: string, fn: () => Promise<RateLimitInfo | undefined>) {
		return this.#call(`react:${channelId}`, () => this.#pacer.run(channelId, fn));
	}
	/** Best-effort post; failures are logged under `event`, never thrown. */
	async #postText(
		conversationId: string,
		threadId: string | undefined,
		text: string,
		event: string,
		progress?: NoticeProgress,
	): Promise<boolean> {
		try {
			const destination = await this.#port.destination(conversationId, threadId);
			const mentions = this.#port.allowedMentions(text);
			for (const [index, part] of chunkPlain(text, MESSAGE_CONTENT_LIMIT).entries()) {
				if (progress !== undefined && index < progress.sent) continue;
				await this.#call(`post:${destination.channelId}`, () =>
					this.#transport.createMessage({
						channelId: destination.channelId,
						content: part,
						messageReference: destination.messageReference,
						allowedMentions: mentions,
						...(progress === undefined ? {} : { nonce: deliveryNonce(`${progress.nonceKey}:${index}`) }),
					}),
				);
				if (progress !== undefined) progress.sent = index + 1;
			}
		} catch (err) {
			this.#log.warn(event, { channel: conversationId, error: errorText(err) });
			return false;
		}
		return true;
	}
	/** The recovery notice where the recovered answers show: a reply to the oldest recovered DM message, or in the thread
	 * of the oldest recovered server root that opened one. A thread channel or one whose messages opened no thread gets none. */
	async #recoveryNotice(target: { channelId: string; dm: boolean; recovered: readonly string[] }): Promise<void> {
		const opened = target.recovered.filter((id) => this.#recoveredThreads.delete(id));
		const anchor = (target.dm ? target.recovered : opened).reduce<string | undefined>(
			(min, id) => (min === undefined || BigInt(id) < BigInt(min) ? id : min),
			undefined,
		);
		if (anchor === undefined) return;
		await this.#postText(target.channelId, anchor, recoveryNotice(target.recovered.length), "backfill_notice_failed");
	}
	/** Best-effort notice at the channel's top level, or under `threadId` (a thread, or the message it answers). */
	async postNotice(
		conversationId: string,
		text: string,
		threadId?: string,
		progress?: NoticeProgress,
	): Promise<boolean> {
		return await this.#postText(conversationId, threadId, text, "notice_failed", progress);
	}

	// ---- button clicks ----

	/** Registers a one-shot owner-only secret/OTP modal request; put its customId on a button in a message. */
	requestSecretModal(options: SecretModalOptions): SecretModalHandle {
		return this.#secretModals.register(options);
	}
	/** Component (type 3) or modal submit (type 5): ACK within 3s, dispatch `core.onAction` or the secret modal. */
	async handleInteraction(interaction: DiscordInteraction): Promise<void> {
		if (interaction.type === APPLICATION_COMMAND) return handleSlashInteraction(this.#slash, interaction);
		if (interaction.type !== MESSAGE_COMPONENT && interaction.type !== MODAL_SUBMIT) return;
		if (this.#seenInteractions.has(interaction.id)) {
			this.#log.info("interaction_duplicate", { id: interaction.id });
			return;
		}
		this.#seenInteractions.add(interaction.id);
		if (this.#seenInteractions.size > SEEN_INTERACTIONS_MAX)
			this.#seenInteractions.delete(this.#seenInteractions.values().next().value as string);
		if (isSecretModalCustomId(interaction.data?.custom_id)) {
			const status = await handleSecretModalInteraction(
				{
					broker: this.#secretModals,
					transport: this.#transport,
					clock: this.#clock,
					log: this.#log,
					ownerUserId: this.#owner,
					guildIds: () => this.#guildIds,
				},
				interaction,
			);
			if (status === "failed-definitive") this.#seenInteractions.delete(interaction.id);
			return;
		}
		if (interaction.type !== MESSAGE_COMPONENT) return;
		const userId = (interaction.member?.user ?? interaction.user)?.id ?? "";
		const actionContext = {
			customId: interaction.data?.custom_id,
			user: userId,
			channel: interaction.message?.channel_id,
			messageTs: interaction.message?.id,
		};
		try {
			const respond = (response: { type: number; data?: Record<string, unknown> }) =>
				ackInteraction(this.#transport, this.#clock, this.#log, interaction, response);
			if (!isOwner(userId, this.#owner)) {
				this.#log.warn("action_denied", { user: userId });
				await respond({ type: CHANNEL_MESSAGE, data: { content: DENIED_TEXT, flags: EPHEMERAL } });
				return;
			}
			if (
				interaction.guild_id !== undefined &&
				this.#guildIds !== undefined &&
				!this.#guildIds.has(interaction.guild_id)
			) {
				this.#log.warn("action_guild_denied", { guild: interaction.guild_id, id: interaction.id });
				await respond({ type: CHANNEL_MESSAGE, data: { content: ACTION_GUILD_DENIED_TEXT, flags: EPHEMERAL } });
				return;
			}
			const customId = interaction.data?.custom_id;
			const message = interaction.message;
			// A refused ACK showed the owner a failed click: running the action blind would run it twice on re-click. Ambiguous: it runs.
			if ((await respond({ type: DEFERRED_UPDATE_MESSAGE })) === "failed-definitive") {
				// The action never ran: a gateway replay of this id must not read as a duplicate.
				this.#seenInteractions.delete(interaction.id);
				return;
			}
			if (customId === undefined || message === undefined) return;
			try {
				this.#port.rememberMessage(message.id, message.channel_id);
				const info = interaction.guild_id === undefined ? undefined : await this.#port.channelInfo(message.channel_id);
				const channel = info?.parentId !== undefined && isThreadChannel(info) ? info.parentId : message.channel_id;
				await this.#core.onAction({
					actionId: customId,
					value: this.#port.buttonValue(message.id, customId),
					userId,
					channel,
					messageTs: message.id,
					interactionId: interaction.id,
					replyEphemeral: (text) => this.#followupEphemeral(interaction, text, "action_reply_failed"),
				});
			} catch (err) {
				this.#log.error("action_failed", { ...errorFields(err), ...actionContext });
				await this.#followupEphemeral(interaction, ACTION_FAILURE_TEXT, "action_failure_notice_failed");
			}
		} catch (err) {
			this.#log.error("action_failed", { ...errorFields(err), ...actionContext });
		}
	}
	/** Sends an ephemeral follow-up via webhook without overwriting `@original` (the card message itself). Past the token's near-expiry — 14 of its 15 minutes from the interaction id's own snowflake — the confirmation goes as a normal reply under the card instead, so a slow action's confirmation is not silently lost. An id that is not a snowflake takes the webhook path (its age is unknown). */
	async #followupEphemeral(interaction: DiscordInteraction, text: string, logEvent: string): Promise<void> {
		const message = interaction.message;
		const created = /^\d+$/.test(interaction.id) ? snowflakeTime(interaction.id) : undefined;
		if (message !== undefined && created !== undefined && this.#clock.now() - created >= 14 * 60_000) {
			await this.#postText(message.channel_id, message.id, redact(text), "action_reply_fallback_failed");
			return;
		}
		try {
			await this.#call("post:interaction", () =>
				this.#transport.followupInteraction({
					applicationId: interaction.application_id,
					token: interaction.token,
					content: cutCodePointSafe(redact(text), MESSAGE_CONTENT_LIMIT),
					flags: EPHEMERAL,
				}),
			);
		} catch (err) {
			this.#log.warn(logEvent, { id: interaction.id, error: errorText(err) });
		}
	}

	// ---- inbound messages ----
	async handleMessage(event: DiscordMessageEvent): Promise<void> {
		this.#peerWake.observe(event);
		this.#live.add(event);
		await guardInbound(this.#log, { channel: event.channel_id, id: event.id }, this.#onInboundFailure, () =>
			this.#processMessage(event, []),
		);
	}

	/** An owner's edit of a message the bot recorded: taken once as a new owner input under the original's keys, led by
	 * `EDIT_MARKER`. Any other `MESSAGE_UPDATE` (embed refresh, partial payload, a message never taken, a command) is dropped. */
	async handleMessageUpdate(update: DiscordMessageUpdate): Promise<void> {
		await guardInbound(this.#log, { channel: update.channel_id, id: update.id }, this.#onInboundFailure, async () => {
			const { type, content, author, edited_timestamp: editedAt } = update;
			const drop = (reason: string) =>
				this.#log.info("inbound_dropped", { reason, channel: update.channel_id, id: update.id });
			if (type === undefined || content === undefined || author === undefined || typeof editedAt !== "string")
				return drop("edit_partial");
			const event: DiscordMessageEvent = { ...update, type, content, author, edited_timestamp: editedAt };
			if (!isOwner(author.id, this.#owner)) return drop("not_owner");
			const editedMs = Date.parse(editedAt);
			if (Number.isNaN(editedMs)) return drop("edit_partial");
			if (editedMs - snowflakeTime(event.id) > EDIT_WINDOW_MS) return drop("edit_too_late");
			await this.#processMessage(event, [], false, undefined, editedAt);
		});
	}
	#drop(event: { id: string; channel_id: string }, reason: string, peer?: string): IngestOutcome {
		this.#log.info("inbound_dropped", { reason, channel: event.channel_id, id: event.id, ...(peer && { peer }) });
		if (!UNMARKED_DROPS.has(reason)) this.#markSeen(event);
		return "dropped";
	}
	#markSeen(event: { id: string; channel_id: string }): void {
		if (this.#live.has(event)) markSeenMessage(this.#backfillCursors, this.#log, event);
	}
	/** Prompt context line for a reply (`답장 대상(<author>): …`); only bot/owner/peer posts, no extra API call. */
	#replyContext(ref: DiscordMessageEvent["referenced_message"], botUserId: string): string | undefined {
		const author = ref?.author?.id;
		const content = referencedMessageText(ref).replace(/\s+/g, " ").trim();
		if (author === undefined || content === "") return undefined;
		const label =
			author === botUserId
				? "이 봇"
				: isOwner(author, this.#owner)
					? "오너"
					: this.#peerBots.find((p) => p.userId === author)?.name;
		if (label === undefined) return undefined;
		return `답장 대상(${label}): ${cutCodePointSafe(content, REPLY_CONTEXT_MAX)}`;
	}
	/** Runs `work` after the previous run on `key` settles; the chain survives a rejection. */
	#chain<T>(map: Map<string, Promise<void>>, key: string, work: () => Promise<T>): Promise<T> {
		const run = (map.get(key) ?? Promise.resolve()).then(work);
		const chained = run.then(() => undefined).catch(() => undefined);
		map.set(key, chained);
		void chained.finally(() => void (map.get(key) === chained && map.delete(key)));
		return run;
	}
	/** `injected`: a `jabbu-pocket inject` message (`OwnerIngest.injected`), which may not answer a card. `onThread`: told
	 * when the message opened its own thread (recovery picks its notice's place by it). */
	async #processMessage(
		event: DiscordMessageEvent,
		quoted: readonly string[],
		injected = false,
		onThread?: () => void,
		editedAt?: string,
		fromBackfill = false,
	): Promise<IngestOutcome> {
		if (!READ_TYPES.has(event.type)) return this.#drop(event, "subtype");
		const botUserId = await this.#ready;
		if (botUserId === undefined) return "dropped";
		if (event.author.id === botUserId) return this.#drop(event, "bot_message");
		// A peer is told by its id, whatever the bot flag says.
		const peer = this.#peerBots.find((p) => p.userId === event.author.id);
		if (peer !== undefined) return this.#processPeerMessage(event, botUserId, peer, fromBackfill, onThread);
		if (event.author.bot === true) return this.#drop(event, "bot_message");
		// The owner gate comes before any lookup, so a stranger's message costs no API call.
		if (!isOwner(event.author.id, this.#owner)) return this.#drop(event, "not_owner");
		const dm = event.guild_id === undefined;
		if (!dm && this.#guildIds !== undefined && !this.#guildIds.has(event.guild_id ?? ""))
			return this.#drop(event, "guild_not_allowed");
		// The core's ids: the conversation is the channel (a thread's parent), the thread the Discord thread id.
		let conversationId = event.channel_id;
		let threadId: string | undefined;
		if (dm) this.#port.remember({ id: event.channel_id, type: DM_CHANNEL });
		else {
			// One chain per channel places messages in arrival order (an edit must not overtake its original).
			const place = await this.#chain(this.#chains, `place:${event.channel_id}`, async () => {
				const { conversationId, threadId } = await this.#intakePlace(event, fromBackfill);
				// Warm the parent (cached per channel) so the prompt can name it; a failed lookup costs only that line.
				if (threadId !== undefined)
					await this.#port.channelInfo(conversationId).catch((err: unknown) => {
						this.#log.warn("channel_info_failed", { channel: conversationId, error: errorText(err) });
					});
				return { conversationId, threadId };
			});
			// The log channel is a ledger, not a conversation: nothing said there or in its threads reaches omp.
			if (place.conversationId === this.#logChannel) return this.#drop(event, "log_channel");
			({ conversationId, threadId } = place);
		}
		if (!fromBackfill) seedBackfillTarget(this.#backfillCursors, this.#clock.now(), event.channel_id); // after the gates: only a taken message enrols its channel (r70 F7)
		// One thread's intake runs in arrival order (an edit never overtakes its original, a reply never records before its root).
		if (threadId !== undefined) await this.#chains.get(`place:${conversationId}`);
		const intakeKey = threadRefOf(conversationId, dm ? TOP_LEVEL_TS : (threadId ?? event.id));
		// An inline-reply channel's body is one session: its roots also run one after another, commands included (a `!stop`
		// passing the post before it would stop nothing). Taken inside the root's own turn, so an edit still follows its original.
		const inOrder = <T>(work: () => Promise<T>): Promise<T> =>
			!dm &&
			threadId === undefined &&
			this.#inline.sharesSession(conversationId, event.id, this.#withoutMention(event.content, botUserId))
				? this.#chain(this.#chains, threadRefOf(conversationId, TOP_LEVEL_TS), work)
				: work();
		const recorded = () => this.#core.hasInbound?.(threadRefOf(conversationId, event.id)) === true;
		return this.#chain(this.#chains, intakeKey, () =>
			inOrder(() =>
				this.#processMessagePlaced(
					event,
					quoted,
					injected,
					onThread,
					// Inside the chain, like the edit checks below it: a row the owner edited meanwhile goes the edit way.
					fromBackfill ? backfillEditAt(event, recorded()) : editedAt,
					{ conversationId, threadId, dm, botUserId },
					fromBackfill && isUnrecordedBackfillEdit(event, recorded()),
				),
			),
		);
	}
	/** The ways a server message names this bot; its managed role (`<@&role>`, what the @ autocomplete often picks) counts. */
	#mentionTokens(botUserId: string): string[] {
		return [`<@${botUserId}>`, `<@!${botUserId}>`, ...this.#roleTokensOf(botUserId)];
	}
	/** A server message's text without this bot's mentions. */
	#withoutMention(content: string, botUserId: string): string {
		return this.#mentionTokens(botUserId)
			.reduce((text, token) => text.split(token).join(" "), content)
			.trim();
	}
	/** The rest of `#processMessage` once the thread is known, run serialized per thread ref (see there). */
	async #processMessagePlaced(
		event: DiscordMessageEvent,
		quoted: readonly string[],
		injected: boolean,
		onThread: (() => void) | undefined,
		editedAt: string | undefined,
		place: { conversationId: string; threadId: string | undefined; dm: boolean; botUserId: string },
		unrecordedEdit = false,
	): Promise<IngestOutcome> {
		const { conversationId, threadId, dm, botUserId } = place;
		// Only an original taken as plain owner input can be edited: a card reply the card consumed leaves no row.
		if (editedAt !== undefined) {
			const original = threadRefOf(conversationId, event.id);
			if (this.#core.hasInbound?.(original) !== true) return this.#drop(event, "edit_no_original");
			// A command is never run again: an original that was one stays one, whatever it was fixed into.
			const originalText = this.#core.inboundText?.(original);
			if (originalText !== undefined && isCommandText(originalText)) return this.#drop(event, "edit_command");
		}
		const spot: MessageSpot = { channelId: event.channel_id, messageId: event.id };
		let text = event.content;
		if (!dm) {
			const repliesToBot = !refMismatch(event) && event.referenced_message?.author?.id === botUserId;
			// A pinging reply lists its target under `mentions`: for a reply to this bot only a mention in the text counts.
			const mentioned =
				this.#mentionTokens(botUserId).some((token) => text.includes(token)) ||
				(!repliesToBot && (event.mentions?.some((user) => user.id === botUserId) ?? false));
			text = this.#withoutMention(text, botUserId);
			// The original of this edited backfill row was never received: a command in it is dropped whole, not run as a new one.
			if (unrecordedEdit && isCommandText(text)) return this.#drop(event, "edit_command");
			const cardReply =
				editedAt === undefined
					? await this.#processCardReply(event, conversationId, threadId, text, spot, injected)
					: undefined;
			if (cardReply !== undefined) return cardReply;
			// A message that mentions a peer bot but not this bot is meant for the peer, whatever the channel policy says.
			const forPeer =
				!mentioned &&
				this.#peerBots.some(
					(p) =>
						text.includes(`<@${p.userId}>`) ||
						text.includes(`<@!${p.userId}>`) ||
						this.#roleTokensOf(p.userId).some((token) => text.includes(token)) ||
						(event.mentions?.some((user) => user.id === p.userId) ?? false),
				);
			const addressed = isChannelMessageAddressed(this.#core, {
				// A reply to this bot's post addresses it like a mention, unless its text mentions only a peer.
				mentioned: mentioned || (repliesToBot && !forPeer),
				forPeer,
				threadRef: threadId === undefined ? undefined : threadRefOf(conversationId, threadId),
				requireMention: this.#requireMention,
				mentionFree: this.#mentionFree.has(conversationId),
			});
			// An edit of a recorded original keeps the original's qualification: the update may omit its mention or referenced message.
			if (!addressed && editedAt === undefined) return this.#drop(event, "not_addressed");
		} else {
			// Same as the server path: the whole message is dropped on purpose, as its original was never received.
			if (unrecordedEdit && isCommandText(text)) return this.#drop(event, "edit_command");
			const cardReply =
				editedAt === undefined
					? await this.#processCardReply(event, conversationId, undefined, text, spot, injected)
					: undefined;
			if (cardReply !== undefined) return cardReply;
		}
		if (editedAt !== undefined && isCommandText(text)) return this.#drop(event, "edit_command");
		if (editedAt !== undefined)
			return this.#recordEdit(event, text, { conversationId, threadId, dm, botUserId }, spot, editedAt);
		const mismatched = refMismatch(event);
		if (mismatched) this.#log.info("reply_ref_mismatch", { channel: event.channel_id, id: event.id });
		const replyContext = mismatched ? undefined : this.#replyContext(event.referenced_message, botUserId);
		// A forward's text is the snapshots' (content and embeds), fenced like any shared message; files are not fetched.
		const snapshots = event.message_snapshots ?? [];
		const forwarded = forwardedTexts(snapshots);
		const forwardedFiles = snapshots.reduce((sum, snapshot) => sum + (snapshot.message?.attachments?.length ?? 0), 0);
		const forwardNote = forwardedFiles === 0 ? [] : [`[전달된 첨부 ${forwardedFiles}개는 받지 않았습니다]`];
		const args = {
			userId: event.author.id,
			botUserId,
			ownerUserId: this.#owner,
			text,
			quoted: capQuoted([...quoted, ...forwarded, ...(replyContext === undefined ? [] : [replyContext])]),
			channel: conversationId,
			ts: event.id,
			threadTs: threadId,
			channelType: dm ? "im" : "channel",
			platform: "discord" as const,
		};
		// A command is judged and run on the owner's words alone: a note after them would become its argument or hide an
		// argless one. No files are fetched for it; only `!followup` keeps them, as its instruction's material.
		const takesFiles = !isCommandText(text) || parseCommand(text)?.kind === "followup";
		const bodyNotes = takesFiles ? forwardNote : [];
		// The owner gate and addressing are settled above, before any download; the placeholder stands in for the notes.
		const files = event.attachments ?? [];
		// The gate takes no log: only the reading that is recorded logs its quote, once.
		let input: Parameters<typeof normalizeInbound>[0] = {
			...args,
			text: [files.length > 0 && text.trim() === "" ? "[file]" : text, ...bodyNotes]
				.filter((line) => line.trim() !== "")
				.join("\n"),
		};
		const gate = normalizeInbound(input);
		if (!gate.accept) return this.#drop(event, gate.reason);
		// A server root that is no command opens its own thread, each root gets its own origin.
		const inlineOrigin =
			dm || threadId !== undefined ? undefined : await this.#inline.take(conversationId, event.id, text);
		let inbound = inlineOrigin === undefined ? gate.inbound : { ...gate.inbound, originKey: inlineOrigin };
		const opensThread = !dm && threadId === undefined && parseChatOrigin(inbound.originKey)?.threadId !== undefined;
		if (opensThread) {
			// A forward has no text of its own: its thread is named after the original.
			await this.#startThread(conversationId, event, text.trim() === "" ? (forwarded[0] ?? "") : text);
			onThread?.();
		}
		if (takesFiles && (opensThread || files.length > 0)) {
			const notes = files.length === 0 ? [] : await collectDiscordAttachments(this.#attachments, event, files);
			const body = [text.trim(), ...bodyNotes, ...notes].filter((line) => line !== "").join("\n");
			input = { ...args, text: body, ...(opensThread ? { threadTs: event.id } : {}) };
		}
		const final = normalizeInbound({ ...input, log: this.#log });
		if (!final.accept) return this.#drop(event, final.reason);
		// The origin stays the gate's: the thread was opened (or not) on its reading.
		inbound = { ...final.inbound, originKey: inbound.originKey };
		const recorded = injected ? { ...inbound, injected } : inbound;
		return recordInbound(this.#core, this.#log, recorded, (thread, showStatus, originKey) =>
			this.#beginStatus(recorded.threadRef, thread.channel, thread.threadTs, spot, originKey, {
				rowId: recorded.platformMessageId,
				showStatus,
				typing: showStatus !== false,
			}),
		);
	}
	/**
	 * The edit as an owner input: `normalizeInbound` sees only the original id and the edited text, so origin key and thread
	 * ref come out as the original's; the id gets its `#edit:` tail (a redelivery is a duplicate) and the text its marker,
	 * and a channel root's edit goes where the original went. The origin is the original's recorded one (a lane thread's
	 * message was recorded under the lane's origin), never the place-derived one, so the correction belongs to that session.
	 */
	async #recordEdit(
		event: DiscordMessageEvent,
		text: string,
		place: { conversationId: string; threadId: string | undefined; dm: boolean; botUserId: string },
		spot: MessageSpot,
		editedAt: string,
	): Promise<IngestOutcome> {
		const { conversationId, dm, botUserId } = place;
		const origin = !dm && place.threadId === undefined ? this.#inline.originOf(conversationId, event.id) : undefined;
		if (origin === undefined && !dm && place.threadId === undefined) return this.#drop(event, "edit_no_thread");
		const files = event.attachments ?? [];
		const gate = normalizeInbound({
			log: this.#log,
			userId: event.author.id,
			botUserId,
			ownerUserId: this.#owner,
			text: files.length > 0 && text.trim() === "" ? "[file]" : text,
			quoted: [],
			channel: conversationId,
			ts: event.id,
			threadTs: place.threadId,
			channelType: dm ? "im" : "channel",
			platform: "discord",
		});
		if (!gate.accept) return this.#drop(event, gate.reason);
		// An edit that adds (or replaces) a file fetches it like the original; the download is idempotent (existing files skipped).
		const notes = files.length === 0 ? [] : await collectDiscordAttachments(this.#attachments, event, files);
		const recorded = {
			...gate.inbound,
			originKey: this.#core.inboundOrigin?.(gate.inbound.platformMessageId) ?? origin ?? gate.inbound.originKey,
			platformMessageId: `${gate.inbound.platformMessageId}#edit:${editedAt}`,
			text: `${EDIT_MARKER}\n${gate.inbound.text}${notes.length === 0 ? "" : `\n${notes.join("\n")}`}`,
		};
		return recordInbound(this.#core, this.#log, recorded, (thread, showStatus, originKey) =>
			this.#beginStatus(recorded.threadRef, thread.channel, thread.threadTs, spot, originKey, {
				rowId: recorded.platformMessageId,
				showStatus,
				typing: showStatus !== false,
			}),
		);
	}
	/** Allowlisted peer bot post: server channel/thread only, this bot mentioned, no owner path, capped per thread. */
	async #processPeerMessage(
		event: DiscordMessageEvent,
		botUserId: string,
		peer: { userId: string; name: string },
		fromBackfill = false,
		onThread?: () => void,
	): Promise<IngestOutcome> {
		const drop = (reason: string): IngestOutcome => this.#drop(event, reason, peer.userId);
		if (event.guild_id === undefined) return drop("peer_dm");
		if (this.#guildIds !== undefined && !this.#guildIds.has(event.guild_id)) return drop("guild_not_allowed");
		const tokens = [`<@${botUserId}>`, `<@!${botUserId}>`, ...this.#roleTokensOf(botUserId)];
		const partKey = `${event.channel_id}:${peer.userId}`;
		if (!tokens.some((token) => event.content.includes(token))) {
			if (!fromBackfill && this.#peerParts.join(partKey, event, this.#log)) return "recorded";
			const seen = { core: this.#core, log: this.#log, logChannel: this.#logChannel };
			await notePeerSeen({ ...seen, place: (e) => this.#serverPlace(e) }, event, peer.userId);
			return drop("peer_not_mentioned");
		}
		if (this.#core.onPeerInbound === undefined) return drop("peer_unsupported");
		// The gather starts now so split parts keep joining; it is awaited inside the chain, so a newer owner post queues behind it.
		// A backfill pass of the post a live gather is still waiting on joins that gather, so the later parts are not lost to it.
		const live = fromBackfill ? this.#liveGathers.get(partKey) : undefined;
		const gathered =
			live?.id === event.id
				? live.gathered
				: fromBackfill
					? Promise.resolve(event.content)
					: this.#trackGather(partKey, event);
		const { conversationId, threadId } = await this.#intakePlace(event, fromBackfill);
		if (conversationId === this.#logChannel) return drop("log_channel");
		// A root's keys are those of the thread the owner path would open from it (Discord: thread id = message id).
		const root = threadId ?? event.id;
		const threadRef = threadRefOf(conversationId, root);
		return this.#chain(this.#chains, threadRef, async () => {
			this.#core.onPeerArrived?.(threadRef);
			const content = await gathered;
			// Before the hop cap: a post dropped there still shows the peer is awake.
			this.#core.onPeerSeen?.({ threadRef, peerUserId: peer.userId, at: snowflakeTime(event.id) });
			const { text, quoted } = peerText(content, tokens, event.embeds);
			const opensThread = threadId === undefined && this.#core.knowsThread?.(threadRef) !== true;
			const result = normalizePeerInbound({
				log: this.#log,
				peer,
				text,
				quoted,
				platformMessageId: threadRefOf(conversationId, event.id),
				// A peer's text is fenced, never a command: its origin is always the thread's.
				originKey: originKeyForMessage(conversationId, "channel", event.id, threadId, "", "discord"),
				threadRef,
			});
			if (!result.accept) return drop(result.reason);
			const { inbound } = result;
			// Thread first, record second (owner-path order): a refused thread leaves no peer turn, no backfill.
			try {
				if (opensThread) {
					// A live post whose thread is rate limited is read again by the recovery its failure triggers.
					if (!fromBackfill) seedBackfillTarget(this.#backfillCursors, this.#clock.now(), event.channel_id);
					await this.#startThread(conversationId, event, text, false);
					onThread?.();
				}
			} catch (err) {
				if (err instanceof DiscordRateLimitedError) throw err;
				return drop("thread_start_failed");
			}
			const refused = await recordPeerInbound(this.#core, this.#log, inbound, this.#peerHopLimit, drop, () =>
				this.postNotice(conversationId, PEER_HOP_NOTICE, root),
			); // A root gets the cap notice as a reply, no thread.
			if (refused !== undefined && refused !== "held") return refused;
			// A frozen bot only records the peer's message: no ⏳ status for a turn that will not run now. Neither does a
			// restart drain, which leaves it to the next process.
			if (refused === undefined) {
				await this.#beginStatus(
					threadRef,
					conversationId,
					root,
					{ channelId: event.channel_id, messageId: event.id },
					inbound.originKey,
					{ rowId: inbound.platformMessageId, showStatus: this.#core.isDraining?.() !== true },
				);
			}
			return "recorded";
		});
	}

	/** The live gather of a mentioned peer post, registered while it waits for later parts. */
	#trackGather(partKey: string, event: DiscordMessageEvent): Promise<string> {
		const entry = { id: event.id, gathered: this.#peerParts.gather(partKey, event.content) };
		this.#liveGathers.set(partKey, entry);
		const clear = () => void (this.#liveGathers.get(partKey) === entry && this.#liveGathers.delete(partKey));
		entry.gathered.then(clear, clear);
		return entry.gathered;
	}

	/** `#serverPlace` of a post the bot is about to take: a live one whose lookup fails is left to the recovery. */
	#intakePlace(event: DiscordMessageEvent, fromBackfill: boolean) {
		return this.#serverPlace(event).catch((err: unknown) => {
			// A new channel whose lookup failed is read by the recovery this failure triggers; the log channel is no conversation.
			if (!fromBackfill && event.channel_id !== this.#logChannel) {
				seedBackfillTarget(this.#backfillCursors, this.#clock.now(), event.channel_id);
				this.#recovery?.noteNewChannel(event.channel_id);
			}
			throw err;
		});
	}

	/** A server message's conversation (a thread's parent) and thread (undefined at a channel root). */
	async #serverPlace(event: DiscordMessageEvent): Promise<{ conversationId: string; threadId: string | undefined }> {
		const info = await this.#port.channelInfo(event.channel_id, false);
		if (info === undefined) throw new Error(`unknown channel ${event.channel_id}`);
		return isThreadChannel(info) && info.parentId !== undefined
			? { conversationId: info.parentId, threadId: event.channel_id }
			: { conversationId: event.channel_id, threadId: undefined };
	}

	/**
	 * Starts the message's thread (or finds it started); a refusal leaves a notice and fails the message. `known`: the
	 * thread is there already (a caller that recorded the message first asks before recording).
	 */
	async #startThread(
		conversationId: string,
		event: DiscordMessageEvent,
		text: string,
		known = this.#core.knowsThread?.(threadRefOf(conversationId, event.id)) === true,
	): Promise<void> {
		let name: string | undefined;
		if (!known) {
			name = workingThreadName(progressLine(text.split("\n")[0] ?? "") || "jabbu");
			try {
				await this.#transport.startThread({ channelId: conversationId, messageId: event.id, name });
				this.#threadStatus.note(threadRefOf(conversationId, event.id), "working");
			} catch (err) {
				// A rate limit says nothing about the bot's permissions: no notice, the recovery retries the message.
				if (err instanceof DiscordRateLimitedError) throw err;
				if (!(err instanceof DiscordCallError && err.code === THREAD_EXISTS)) {
					// Once per message: a backfill retry of the same refused message fails again without a second notice.
					if (this.#threadNoticeSent.has(event.id)) throw err;
					if (this.#threadNoticeSent.size >= THREAD_NOTICE_MEMORY) this.#threadNoticeSent.clear();
					this.#threadNoticeSent.add(event.id);
					await this.#postText(
						conversationId,
						event.id,
						`⚠️ 스레드를 만들지 못해 이 메시지를 받지 못했습니다(${oneLine(errorText(err), 120)}). 봇의 스레드 만들기·스레드 글쓰기 권한을 확인해 주세요.`,
						"thread_start_notice_failed",
					);
					throw err;
				}
			}
		}
		this.#port.remember({
			id: event.id,
			type: PUBLIC_THREAD,
			parentId: conversationId,
			guildId: event.guild_id,
			name: name ?? this.#port.conversationContext(conversationId, event.id)?.threadName,
		});
	}

	/** An owner reply to an approval card settles it: in a DM or channel the reply points at the card message, inside a
	 * thread started from the card the thread is the card. A command there runs in the asking conversation instead.
	 * `undefined`: no card behind it, the normal path goes on. */
	async #processCardReply(
		event: DiscordMessageEvent,
		conversationId: string,
		threadId: string | undefined,
		text: string,
		spot: MessageSpot,
		injected: boolean,
	): Promise<IngestOutcome | undefined> {
		const files = event.attachments ?? [];
		if (this.#core.onCardReply === undefined || (text.trim() === "" && files.length === 0)) return undefined;
		const collect = files.length === 0 ? undefined : () => collectDiscordAttachments(this.#attachments, event, files);
		const cards = [refInOtherChannel(event) ? undefined : event.message_reference?.message_id, threadId].filter(
			(id): id is string => id !== undefined && id !== event.id,
		);
		for (const card of cards) {
			const threadRef = threadRefOf(conversationId, card);
			const settled = await settleCardReply(
				this.#core,
				this.#log,
				{ threadRef, platformMessageId: threadRefOf(conversationId, event.id), text, injected },
				collect,
				(ref, originKey, showStatus) => {
					const root = parseThreadRef(ref) ?? { channel: conversationId, threadTs: card };
					return this.#beginStatus(ref, root.channel, root.threadTs, spot, originKey, {
						rowId: threadRefOf(conversationId, event.id),
						showStatus,
						typing: showStatus !== false,
					});
				},
				{
					gone: (ref, originKey) => isThreadGone(this.#port, this.#core, ref, originKey),
					notice: (notice) => this.#postText(event.channel_id, event.id, notice, "card_reply_notice_failed"),
				},
			);
			if (settled === undefined) continue;
			// A reply the card consumed or refused leaves no row: the recovery must not run it once the card is gone.
			if (this.#core.hasInbound?.(threadRefOf(conversationId, event.id)) !== true) this.#markSeen(event);
			return settled;
		}
		return undefined;
	}

	// ---- 👀 and the status message ----

	async #acknowledge(spot: MessageSpot, originKey: string): Promise<void> {
		try {
			await this.#react(spot.channelId, () => this.#transport.addReaction({ ...spot, emoji: toDiscordEmoji("eyes") }));
			this.#log.info("inbound_ack", { origin: originKey, id: spot.messageId });
		} catch (err) {
			this.#log.warn("ack_failed", { origin: originKey, id: spot.messageId, error: errorText(err) });
		}
	}

	/** Registers the thread before any await, so a delivery finishing it meanwhile waits for `setup`. `typing`: an owner
	 * message whose turn shows its status also gets the typing indicator (a peer's never does), both with its turn when
	 * the status comes `"later"`. */
	#beginStatus(
		threadRef: string,
		conversationId: string,
		root: string,
		spot: MessageSpot,
		originKey: string,
		options: { rowId: string; showStatus: StatusStart; typing?: boolean },
	): Promise<void> {
		const now = options.showStatus === true;
		const typing = now && options.typing === true ? this.#startTyping(threadRef, conversationId, root) : undefined;
		const status = now ? this.#threadStatus.set(threadRef, conversationId, root, "working") : undefined;
		const setup = this.#status.begin(threadRef, originKey, {
			channel: conversationId,
			root,
			reaction: spot,
			...options,
			setup: this.#acknowledge(spot, originKey),
		});
		return Promise.all([setup, typing, status]).then(() => undefined);
	}

	/** A message that waited behind an earlier turn of its thread now has a turn: it shows like a message that starts one. */
	turnStarted(threadRef: string, originKey: string, rowId: string): void {
		const opened = this.#status.turnStarted(threadRef, originKey, rowId);
		if (opened === undefined) return;
		if (opened.typing === true) {
			if (this.#typing.has(threadRef)) this.resumeTyping(threadRef);
			else void this.#startTyping(threadRef, opened.channel, opened.root);
		}
		void this.#threadStatus.set(threadRef, opened.channel, opened.root, "working");
	}

	// ---- typing indicator ----

	/**
	 * Types once at once, then every `TYPING_INTERVAL_MS` on the adapter's own timer, until the first answer, the turn's end,
	 * `TYPING_MAX_MS` or a failed call. One entry per thread: a second message of the same turn adds nothing, and a restart
	 * drain types nothing (the message waits for the next process).
	 */
	async #startTyping(threadRef: string, conversationId: string, root: string): Promise<void> {
		if (this.#typing.has(threadRef) || this.#core.isDraining?.() === true) return;
		const typing: TypingEntry = {
			channelId: undefined,
			startedAt: this.#clock.now(),
			handle: undefined,
			stopped: false,
		};
		this.#typing.set(threadRef, typing);
		try {
			typing.channelId = (await this.#port.destination(conversationId, root)).channelId;
		} catch (err) {
			this.#log.warn("discord_typing_failed", { thread: threadRef, error: errorText(err) });
			this.#haltTyping(typing);
			return;
		}
		if (typing.stopped) return;
		typing.handle = this.#typingTimers.set(() => this.#sendTyping(threadRef, typing), TYPING_INTERVAL_MS);
		await this.#sendTyping(threadRef, typing);
	}

	/**
	 * Types again after an answered card closed, while the thread's turn still has its entry (none after the turn's
	 * end). The old timer is cleared first so a call during typing leaves exactly one timer.
	 */
	resumeTyping(threadRef: string): void {
		const typing = this.#typing.get(threadRef);
		if (typing === undefined || typing.channelId === undefined || this.#core.isDraining?.() === true) return;
		this.#haltTyping(typing);
		typing.stopped = false;
		typing.startedAt = this.#clock.now();
		typing.handle = this.#typingTimers.set(() => this.#sendTyping(threadRef, typing), TYPING_INTERVAL_MS);
		void this.#sendTyping(threadRef, typing);
	}

	/** One typing call; a failure (429 included) is logged once and stops this thread's typing, nothing else. */
	async #sendTyping(threadRef: string, typing: TypingEntry): Promise<void> {
		const channelId = typing.channelId;
		if (typing.stopped || channelId === undefined) return;
		if (this.#clock.now() - typing.startedAt > TYPING_MAX_MS) {
			this.#haltTyping(typing);
			return;
		}
		// Another thread's 429 blocked the route: skip this beat without a call.
		if (this.#gate.isBlocked("typing")) return;
		try {
			await this.#call("typing", () => this.#transport.triggerTyping(channelId));
		} catch (err) {
			if (typing.stopped) return;
			this.#log.warn("discord_typing_failed", { thread: threadRef, error: errorText(err) });
			this.#haltTyping(typing);
		}
	}

	#haltTyping(typing: TypingEntry): void {
		typing.stopped = true;
		this.#typingTimers.clear(typing.handle);
		typing.handle = undefined;
	}

	/** Stops the thread's typing; `forget`: the turn is over, so the thread's next turn types again. */
	#stopTyping(threadRef: string, forget: boolean): void {
		const typing = this.#typing.get(threadRef);
		if (typing === undefined) return;
		this.#haltTyping(typing);
		if (forget) this.#typing.delete(threadRef);
	}

	async #createStatus(entry: StatusEntry, text: string): Promise<void> {
		return createStatusMessage(entry, this.#log, async () => {
			const destination = await this.#port.destination(entry.channel, entry.root);
			const posted = await this.#call(`post:${destination.channelId}`, () =>
				this.#transport.createMessage({
					channelId: destination.channelId,
					content: text,
					messageReference: destination.messageReference,
					allowedMentions: { parse: [] },
				}),
			);
			return { statusChannel: destination.channelId, statusId: posted.id };
		});
	}

	async tick(): Promise<void> {
		await Promise.all([this.#status.tick(), this.#threadStatus.tick()]);
	}
	async setStalled(threadRef: string, originKey: string, stalled: boolean): Promise<void> {
		await this.#status.setStalled(threadRef, originKey, stalled);
	}

	async setProgress(threadRef: string, originKey: string, progress: TurnProgress): Promise<void> {
		await this.#status.setProgress(threadRef, originKey, progress);
	}

	/** `true`: rate limited, the tracker retries on a later tick. A refusal is one warn line and `false`. */
	async #editStatus(entry: StatusEntry, text: string, final: boolean): Promise<boolean> {
		const { statusChannel, statusId } = entry;
		if (statusChannel === undefined || statusId === undefined) return false;
		return editStatusMessage(entry, final, {
			run: async () => {
				await this.#call("edit", () =>
					this.#transport.editMessage({
						channelId: statusChannel,
						messageId: statusId,
						content: text,
						allowedMentions: { parse: [] },
					}),
				);
				entry.messageClosed ||= final;
			},
			isRateLimited: (err) => err instanceof DiscordRateLimitedError,
			log: this.#log,
		});
	}

	/** `true`: rate limited, tick() deletes again. A refusal turns the finish into an update of the final label. */
	async #removeStatus(entry: StatusEntry): Promise<boolean> {
		const { statusChannel, statusId } = entry;
		if (statusChannel === undefined || statusId === undefined) return false;
		return removeStatusMessage(entry, {
			run: async () => {
				await this.#call("delete", () =>
					this.#transport.deleteMessage({ channelId: statusChannel, messageId: statusId }),
				);
				entry.messageClosed = true;
			},
			isRateLimited: (err) => err instanceof DiscordRateLimitedError,
			log: this.#log,
		});
	}

	/** A follow-up closed while no turn runs: see `ChatThreadStatus.settle`. */
	settleThread = (ref: string): Promise<void> => this.#threadStatus.settle(ref);

	/** Whether Discord says `threadId` is a thread of `parentId` (any parent when omitted): a 404 is not one. */
	isThread = async (threadId: string, parentId?: string): Promise<boolean> => {
		const info = await this.#port.channelInfo(threadId, false);
		return info !== undefined && isThreadChannel(info) && (parentId === undefined || info.parentId === parentId);
	};

	/** Marks the turn finished: the status message is deleted (`delete`: the answer carries the footer) or becomes
	 * ✅/⚠️ (`update`), 👀 is removed and the result mark added. Retried by tick() under a rate limit. Only `origin`'s turn,
	 * and only what `fateOf` says ended: beside a turn that goes on, its typing and title word stay. */
	async finishStatus(
		ref: string,
		origin: string,
		outcome: FinalOutcome,
		action: "delete" | "update",
		fateOf?: FateOf,
	): Promise<void> {
		const goesOn = this.#status.staysOpen(ref, origin, fateOf);
		if (!goesOn) this.#stopTyping(ref, true);
		await Promise.all([
			this.#status.finish(ref, origin, outcome, action, fateOf),
			goesOn ? undefined : this.#threadStatus.finish(ref),
		]);
	}

	/** True when the step must be retried later (rate limited); other errors (unknown reaction) are final. */
	async #swapReaction(channelId: string, fn: () => Promise<RateLimitInfo | undefined>): Promise<boolean> {
		return swapStatusReaction({
			run: () => this.#react(channelId, fn),
			isRateLimited: (err) => err instanceof DiscordRateLimitedError,
			log: this.#log,
		});
	}

	// ---- deliveries ----

	pumpDeliveries(): Promise<number> {
		return this.#pump.pump();
	}

	/** The messages an answer body posts as, from part `from` on. */
	async #renderParts(body: string, redelivered: boolean, footer?: string, from = 0) {
		// Mention tokens in the port's syntax, then thread-link tokens.
		const links = /\{\{thread-link:([0-9]+):([0-9]+)\}\}/g;
		const linked = await resolveThreadLinks(renderMentions(body, this.#port), links, this.#log, (id, root) =>
			this.#port.permalink({ platform: "discord", conversationId: id, messageId: root, threadId: root }),
		);
		const rendered = renderDiscordMessages(linked.body, redelivered, footer, from);
		// Links go in after the split, so a lookup that fails on a resume cannot move a part's boundaries.
		const fillEmbeds = (embeds: DiscordEmbed[]): DiscordEmbed[] =>
			JSON.parse(JSON.stringify(embeds), (_, value) => (typeof value === "string" ? linked.fill(value) : value));
		const parts: DiscordPart[] = rendered.map(({ content, embeds }) => ({
			content: linked.fill(content),
			...(embeds === undefined ? {} : { embeds: fillEmbeds(embeds) }),
		}));
		return { parts, linked, cardIssues: rendered.cardIssues };
	}

	async #send(delivery: DeliveryItem): Promise<DeliverySendResult> {
		const target = parseThreadRef(delivery.threadRef);
		if (target === undefined) return failedDelivery(`invalid thread_ref ${delivery.threadRef}`, 0, () => true);
		const topLevel = target.threadTs === TOP_LEVEL_TS;
		const rowFate = this.#rowFate;
		const fateOf = rowFate && ((rowId: string) => rowFate(delivery.deliveryId, rowId));
		const footer = answerFooter(delivery, (ref, origin, outcome) => this.#status.footer(ref, origin, outcome, fateOf));
		let sent = delivery.sentParts ?? 0;
		// A top-level answer is one message: parts 2+ reply to part 1 instead of standing alone.
		let replyTo = topLevel && sent > 0 ? (delivery.replyTs ?? undefined) : undefined;
		const deferred = (err: DiscordRateLimitedError, key: string): DeliverySendResult => {
			// Park the delivery key too: the pump checks `post:<threadTs>`, not the post's `post:<channel>`.
			if (!topLevel && key !== `post:${target.threadTs}`) this.#gate.park(`post:${target.threadTs}`, err.retryAfterMs);
			return {
				kind: "deferred",
				error: err,
				retry: {
					// `untilOf` may be already past: a retry scheduled there would be claimable at once and spin uncounted.
					at: Math.max(this.#gate.untilOf(key) ?? 0, this.#clock.now() + err.retryAfterMs),
					sentParts: sent,
					...(topLevel && replyTo !== undefined ? { replyTs: replyTo } : {}),
				},
			};
		};
		let parts: DiscordPart[], destination: Destination | undefined;
		try {
			const rendered = await this.#renderParts(delivery.body, delivery.redelivered, footer, sent);
			const linked = rendered.linked;
			parts = rendered.parts;
			const issues = rendered.cardIssues?.slice(0, 5).map((issue) => issue.slice(0, 200));
			if (issues !== undefined) this.#log.warn("card_spec_invalid", { id: delivery.deliveryId, issues });
			// A resume past every re-rendered part is held, never confirmed; every part already out confirms (no endless hold).
			if (sent > parts.length)
				return failedDelivery(`resume rendered ${parts.length} parts, ${sent} already sent`, parts.length);
			if (sent === parts.length && parts.length > 0) return { kind: "sent", parts: parts.length };
			// A known thread Discord no longer has is deleted (a restart lost the tombstone): fail before `destination()` replies in the parent.
			if (!topLevel) await throwIfThreadDeleted(this.#port, this.#core, target, delivery.originKey);
			if (!topLevel) await this.#peerThread(delivery, target, linked.fill(linked.body));
			destination = topLevel ? undefined : await this.#port.destination(target.channel, target.threadTs);
		} catch (err) {
			// Definitive only when nothing is out yet and Discord said so (4xx): a 5xx, or a resume with parts posted, holds.
			if (err instanceof DiscordRateLimitedError) return deferred(err, `post:${target.channel}`);
			return failedDelivery(err, sent, (e) => e instanceof DiscordCallError && e.kind === "definitive", replyTo);
		}
		try {
			for (let index = sent; index < parts.length; index++) {
				const part = parts[index];
				if (part === undefined) continue;
				const topRef = replyTo === undefined ? undefined : { messageId: replyTo };
				const channelId = destination?.channelId ?? target.channel;
				const messageReference = topLevel ? topRef : index === 0 ? destination?.messageReference : undefined;
				const attemptedAt = this.#clock.now();
				const botUserId = this.#botUserId;
				let posted: { id: string };
				try {
					posted = await this.#call(`post:${channelId}`, () =>
						this.#transport.createMessage({
							channelId,
							content: part.content,
							messageReference,
							allowedMentions: this.#port.allowedMentions(part.content, part.embeds),
							...(part.embeds === undefined ? {} : { embeds: part.embeds }),
							...(delivery.buttons === undefined || index < parts.length - 1
								? {}
								: { components: buttonRows(delivery.buttons) }),
							// A repost of the same delivery part (a restart's drain) carries the same nonce, so Discord drops it.
							nonce: deliveryNonce(`${delivery.deliveryId}:${index}`),
						}),
					);
				} catch (err) {
					if (err instanceof DiscordRateLimitedError) return deferred(err, `post:${channelId}`);
					const failed = failedDelivery(
						err,
						sent,
						(e) => e instanceof DiscordCallError && e.kind === "definitive",
						replyTo,
					);
					if (failed.outcome === "ambiguous") {
						// An earlier part may have gone out under the redelivered mark of its own resume: compare without the mark.
						const content = withoutRedeliveredMark(part.content);
						let priorSameContent = 0;
						for (let earlier = 0; earlier < sent; earlier++) {
							if (withoutRedeliveredMark(parts[earlier]?.content ?? "") === content) priorSameContent += 1;
						}
						failed.attempt = {
							channelId,
							content: part.content,
							...(part.embeds === undefined ? {} : { embeds: part.embeds }),
							...(messageReference === undefined ? {} : { replyToMessageId: messageReference.messageId }),
							parts: parts.length,
							attemptedAt,
							botUserId,
							topLevel,
							priorSameContent,
						};
					}
					return failed;
				}
				if (topLevel) replyTo ??= posted.id;
				this.#stopTyping(delivery.threadRef, false);
				sent += 1;
			}
			return { kind: "sent", parts: parts.length };
		} catch (err) {
			if (err instanceof DiscordRateLimitedError)
				return deferred(err, `post:${destination?.channelId ?? target.channel}`);
			// A first-message 4xx leaves nothing; any later failure may leave a partial answer, so never resend blindly.
			return failedDelivery(err, sent, (e) => e instanceof DiscordCallError && e.kind === "definitive", replyTo);
		}
	}

	/** After an ambiguous post failure: check this channel's history for the exact rendered part this bot tried to post. */
	async #resolveAmbiguous(
		delivery: DeliveryItem,
		failed: Extract<DeliverySendResult, { kind: "failed" }>,
	): Promise<DeliveryResolution> {
		const attempt = failed.attempt;
		if (attempt === undefined) return { kind: "unknown", reason: "no_attempt" };
		const botUserId = this.#botUserId;
		if (botUserId === undefined || attempt.botUserId === undefined || botUserId !== attempt.botUserId)
			return { kind: "unknown", reason: "bot_account" };
		if (!Number.isInteger(failed.sentParts) || failed.sentParts < 0 || failed.sentParts >= attempt.parts)
			return { kind: "unknown", reason: "invalid_attempt" };
		const lookup = await lookupPostedMessage(this.#transport, {
			channelId: attempt.channelId,
			content: attempt.content,
			embeds: attempt.embeds as readonly DiscordEmbed[] | undefined,
			replyToMessageId: attempt.replyToMessageId,
			botUserId,
			attemptedAt: attempt.attemptedAt,
			priorSameContent: attempt.priorSameContent ?? 0,
		});
		if (lookup.kind === "unknown") return { kind: "unknown", reason: lookup.reason };
		if (lookup.kind === "absent") return { kind: "absent" };
		if (await this.#confirmedEarlier(delivery, attempt)) return { kind: "unknown", reason: "prior_same_content" };
		const replyTs = attempt.topLevel && failed.sentParts === 0 ? lookup.messageId : failed.replyTs;
		return {
			kind: "posted",
			sentParts: failed.sentParts + 1,
			parts: attempt.parts,
			...(replyTs === undefined ? {} : { replyTs }),
		};
	}

	/** Whether another confirmed delivery in the history window carries this part's text: the match may be its message. */
	async #confirmedEarlier(delivery: DeliveryItem, attempt: DeliveryAttempt): Promise<boolean> {
		const target = parseThreadRef(delivery.threadRef);
		if (target === undefined) return false;
		// A post into the channel body (top level, inline reply, DM) shares its history with every thread ref of the channel.
		const bodies = this.#confirmedBodies?.(
			// Twice the skew: a row may be confirmed a while after it fell due.
			attempt.attemptedAt - 2 * CLOCK_SKEW_MS,
			target.channel,
			attempt.channelId === target.channel ? undefined : delivery.threadRef,
		);
		const part = { content: attempt.content, embeds: attempt.embeds as DiscordEmbed[] | undefined };
		for (const body of bodies ?? []) {
			if (holdsSameBody((await this.#renderParts(body, false)).parts, part)) return true;
		}
		return false;
	}

	/** After the confirm or once the answer is given up: the shared status finish over this adapter's statuses. */
	#finishDelivered(delivery: DeliveryItem, result: "sent" | "undelivered", deliveries: DeliverySource): Promise<void> {
		return finishDeliveryStatus(delivery, result, {
			finishStatus: (threadRef, originKey, outcome, action, fateOf) =>
				this.finishStatus(threadRef, originKey, outcome, action, fateOf),
			tracks: (threadRef, originKey) => this.#status.tracks(threadRef, originKey),
			hasHeld: deliveries.hasHeld,
			rowFate: this.#rowFate,
		});
	}
}
