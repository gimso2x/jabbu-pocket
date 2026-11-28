// Discord Gateway v10 client on Bun's global WebSocket (JSON encoding, one shard, no compression).
// The reconnect skeleton is shared (src/channel/socket-base.ts); here: op codes, heartbeat ACKs, resume, fatal closes.

import { SocketBase, type SocketTimers } from "../channel/socket-base";
import { OP } from "./gateway-op";
import {
	DISCORD_INTENTS,
	DiscordCallError,
	DiscordGatewayFatalError,
	type DiscordHandlers,
	type DiscordInteraction,
	type DiscordMessageEvent,
	type DiscordMessageUpdate,
	DiscordRateLimitedError,
	type DiscordRole,
	FATAL_CLOSE_CODES,
	parseChannelInfo,
} from "./transport";

/** Timer seam: the gateway's heartbeat, reconnect and backoff waits all go through it, so tests drive time by hand. */
export type GatewayTimers = SocketTimers;

export interface DiscordGatewayOptions {
	token: string;
	/** Gateway URL, or a resolver (`GET /gateway/bot`) called once and cached. Version/encoding query is added. */
	url: string | (() => Promise<string>);
	handlers: DiscordHandlers;
	intents?: number;
	timers?: GatewayTimers;
	/** 0–1; heartbeat jitter and the Invalid Session wait. */
	random?: () => number;
	now?: () => number;
	backoffBaseMs?: number;
	backoffMaxMs?: number;
	/** Least gap between two Identifies of a new session (Discord allows one per 5 s). Default 5000. */
	identifyGapMs?: number;
	/** Every Ready (`resumed: false`, a new session: events in between are lost) and Resumed (`resumed: true`). */
	onReady?: (info: { resumed: boolean }) => void;
	/** A non-retryable close (4004, 4010–4014): the gateway has stopped for good. */
	onFatal?: (error: DiscordGatewayFatalError) => void;
	/** Body-less errors only (never the token). */
	onError?: (error: Error) => void;
	/** Fired when a connection is being replaced (close, op 7, op 9, missing heartbeat ACK). */
	onReconnect?: (reason: string) => void;
}

/** No HELLO this long after connecting, or no READY/RESUMED this long after HELLO: closed, retried after the backoff. */
const HELLO_TIMEOUT_MS = 30_000;

/** A connection counts as stable once it was acknowledged and has been up this long since READY/RESUMED. */
const STABLE_MS = 60_000;

/** Wait after close 4008 (rate limited) before the next connection. */
const RATE_LIMITED_WAIT_MS = 60_000;

/** Client-side close code that keeps the session resumable (1000/1001 would end it). */
const RESUMABLE_CLOSE = 4900;

/** Close codes after which the session cannot be resumed: 4006 invalid session, 4007 invalid seq, 4009 session timed out. */
const NEW_SESSION_CLOSE: ReadonlySet<number> = new Set([4006, 4007, 4009]);

interface Frame {
	op?: number;
	d?: unknown;
	s?: number | null;
	t?: string | null;
}

interface ReconnectPlan {
	/** Drop the session and Identify anew instead of resuming. */
	newSession: boolean;
	/** `backoff`: exponential from `backoffBaseMs`; a number: that exact wait; 0: at once. */
	delay: number | "backoff";
	/** Wait that replaces an at-once reconnect when one already happened and no session came up since (default: backoff). */
	repeat?: number;
	/** The wait is at least this long. */
	minDelay?: number;
}

function withQuery(url: string): string {
	const parsed = new URL(url);
	if (!parsed.searchParams.has("v")) parsed.searchParams.set("v", "10");
	if (!parsed.searchParams.has("encoding")) parsed.searchParams.set("encoding", "json");
	return parsed.toString();
}

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function usableDispatch(type: string, d: Record<string, unknown>): boolean {
	if (type !== "MESSAGE_CREATE" && type !== "MESSAGE_UPDATE" && type !== "INTERACTION_CREATE") return true;
	if (type === "INTERACTION_CREATE") return typeof d.id === "string" && typeof d.token === "string";
	if (typeof d.id !== "string" || typeof d.channel_id !== "string") return false;
	return type !== "MESSAGE_CREATE" || (typeof record(d.author).id === "string" && typeof d.content === "string");
}

/** Hello → heartbeat → Identify, or Resume when a session exists. Ready keeps `session_id`, `resume_gateway_url` and
 * every Dispatch's `s`; a lost connection resumes on the resume URL. A beat whose predecessor got no ACK marks a
 * zombie connection (closed, resumed). Reconnect (op 7) resumes at once; Invalid Session (op 9) resumes when `d` is
 * true. Only one at-once reconnect per session; a repeat waits the backoff. Fatal close codes stop the client. */
export class DiscordGateway extends SocketBase<{ botUserId: string; applicationId: string }> {
	readonly #opts: DiscordGatewayOptions;
	readonly #random: () => number;
	readonly #intents: number;
	readonly #identifyGapMs: number;
	/** At-once reconnects of this session (one is allowed until it is dropped or a connection proved stable). */
	#immediate = 0;
	/** Consecutive reconnects whose connection never reached Ready (a dead gateway host). */
	#unreadyReconnects = 0;
	#baseUrl: string | undefined;
	#sessionId: string | undefined;
	#resumeUrl: string | undefined;
	#seq: number | undefined;
	#heartbeatTimer: unknown;
	#helloTimer: unknown;
	#awaitingAck = false;
	/** When the live connection came up (Ready/Resumed) and whether a heartbeat was acknowledged since. */
	#upSince: number | undefined;
	#acked = false;
	/** When the last Identify of a new session was sent. */
	#lastIdentifyAt = Number.NEGATIVE_INFINITY;

	constructor(options: DiscordGatewayOptions) {
		super({
			backoffBaseMs: options.backoffBaseMs ?? 1_000,
			backoffMaxMs: options.backoffMaxMs ?? 60_000,
			...(options.now === undefined ? {} : { now: options.now }),
			...(options.timers === undefined ? {} : { timers: options.timers }),
			onError: options.onError,
			onReconnect: options.onReconnect,
		});
		this.#opts = options;
		this.#random = options.random ?? Math.random;
		this.#intents = options.intents ?? DISCORD_INTENTS;
		this.#identifyGapMs = options.identifyGapMs ?? 5_000;
	}

	/** Resolves on the first Ready. Rejects on a fatal close or a refused gateway URL lookup; other failures retry. */
	start(): Promise<{ botUserId: string; applicationId: string }> {
		if (!this.stopped) return Promise.reject(new Error("discord gateway already started"));
		const ready = this.beginStart();
		void this.connect();
		return ready;
	}

	stop(): void {
		this.#clearHeartbeat();
		this.#clearHello();
		this.#upSince = undefined;
		this.#acked = false;
		this.halt(new Error("discord gateway stopped before ready"), 1000);
		// A later start() identifies anew: resuming a stale session would never answer Ready, so start() never settled.
		this.#dropSession();
	}

	#clearHeartbeat(): void {
		this.timers.clear(this.#heartbeatTimer);
		this.#heartbeatTimer = undefined;
	}

	#clearHello(): void {
		this.timers.clear(this.#helloTimer);
		this.#helloTimer = undefined;
	}

	/** What a resume needs: the session, its resume URL and the last Dispatch sequence. */
	session(): { sessionId: string | undefined; resumeUrl: string | undefined; seq: number | undefined } {
		return { sessionId: this.#sessionId, resumeUrl: this.#resumeUrl, seq: this.#seq };
	}

	async #resolveBaseUrl(): Promise<string> {
		const url = this.#opts.url;
		this.#baseUrl ??= typeof url === "string" ? url : await url();
		return this.#baseUrl;
	}

	protected override async connect(): Promise<void> {
		if (this.stopped) return;
		const gen = this.bumpGeneration();
		const resumeUrl = this.#sessionId === undefined ? undefined : this.#resumeUrl;
		let url: string;
		try {
			url = resumeUrl ?? (await this.#resolveBaseUrl());
		} catch (err) {
			if (gen !== this.generation) return;
			this.report(err);
			if (err instanceof DiscordCallError && err.kind === "definitive") {
				// The gateway URL lookup was refused (bad token): retrying will not help.
				const first = this.takeFirst();
				if (first !== undefined) {
					this.stop();
					first.reject(err);
					return;
				}
			}
			// A parked /gateway/bot bucket: wait out retry_after instead of the gateway's own backoff.
			const parked = err instanceof DiscordRateLimitedError ? err.retryAfterMs : 0;
			this.scheduleConnect(Math.max(this.nextBackoff(), parked));
			return;
		}
		if (gen !== this.generation) return;

		let ws: WebSocket;
		try {
			ws = new WebSocket(withQuery(url));
		} catch (err) {
			// A gateway URL that is no URL: forget it (the lookup runs again), and a bad resume URL drops the session.
			this.report(new Error(`discord gateway url unusable: ${err instanceof Error ? err.message : String(err)}`));
			if (resumeUrl === undefined) this.#baseUrl = undefined;
			else this.#dropSession();
			this.scheduleConnect(this.nextBackoff());
			return;
		}
		this.ws = ws;
		this.#clearHello();
		this.#helloTimer = this.timers.set(() => {
			if (gen === this.generation) this.#reconnect("hello timeout", { newSession: false, delay: "backoff" });
		}, HELLO_TIMEOUT_MS);
		const resuming = resumeUrl !== undefined;
		const current = (): boolean => this.isCurrent(gen, ws);
		ws.addEventListener("message", (ev) => {
			if (current()) this.#onFrame(gen, ev.data, resuming);
		});
		ws.addEventListener("error", () => {
			if (current()) this.report(new Error("discord gateway websocket error"));
		});
		ws.addEventListener("close", (ev) => {
			if (current()) this.#onClose(ev.code, ev.reason);
		});
	}

	#send(payload: { op: number; d: unknown }): void {
		const ws = this.ws;
		if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
	}

	#onFrame(gen: number, data: unknown, resuming: boolean): void {
		let frame: Frame;
		try {
			frame = JSON.parse(typeof data === "string" ? data : String(data)) as Frame;
		} catch {
			this.report(new Error("unparseable discord gateway frame"));
			return;
		}
		if (typeof frame !== "object" || frame === null || Array.isArray(frame)) {
			this.report(new Error("non-object discord gateway frame"));
			return;
		}
		if (typeof frame.s === "number") this.#seq = frame.s;
		switch (frame.op) {
			case OP.HELLO: {
				this.#clearHello();
				// HELLO alone proves nothing: the session must come up (Ready/Resumed) within the same wait.
				this.#helloTimer = this.timers.set(() => {
					if (gen === this.generation) this.#reconnect("ready timeout", { newSession: false, delay: "backoff" });
				}, HELLO_TIMEOUT_MS);
				const interval = record(frame.d).heartbeat_interval;
				if (typeof interval !== "number" || !(interval > 0)) {
					this.report(new Error("discord hello without heartbeat_interval"));
					this.#reconnect("bad hello", { newSession: false, delay: "backoff" });
					return;
				}
				this.#awaitingAck = false;
				this.#clearHeartbeat();
				this.#heartbeatTimer = this.timers.set(() => this.#beat(gen, interval), interval * this.#random());
				if (resuming && this.#sessionId !== undefined) {
					this.#send({
						op: OP.RESUME,
						d: { token: this.#opts.token, session_id: this.#sessionId, seq: this.#seq ?? null },
					});
				} else {
					this.#lastIdentifyAt = this.now();
					this.#send({
						op: OP.IDENTIFY,
						d: {
							token: this.#opts.token,
							intents: this.#intents,
							properties: { os: process.platform, browser: "jabbu", device: "jabbu" },
							// Without a presence the bot shows offline in the member list; a resume keeps the session's.
							presence: { status: "online", since: null, activities: [], afk: false },
						},
					});
				}
				return;
			}
			case OP.HEARTBEAT_ACK:
				this.#awaitingAck = false;
				if (this.#upSince !== undefined) this.#acked = true;
				return;
			case OP.HEARTBEAT:
				this.#send({ op: OP.HEARTBEAT, d: this.#seq ?? null });
				return;
			case OP.RECONNECT:
				this.#reconnect("reconnect requested", { newSession: false, delay: 0 });
				return;
			case OP.INVALID_SESSION: {
				// Discord asks for 1-5 s before the next Identify; a resumable one goes at once the first time only.
				const wait = Math.round(1_000 + this.#random() * 4_000);
				if (frame.d === true)
					this.#reconnect("invalid session (resumable)", { newSession: false, delay: 0, repeat: wait });
				else this.#reconnect("invalid session", { newSession: true, delay: wait });
				return;
			}
			case OP.DISPATCH:
				this.#dispatch(frame.t ?? "", frame.d);
				return;
			default:
				this.report(new Error(`unknown discord gateway op ${frame.op}`));
		}
	}

	#beat(gen: number, interval: number): void {
		if (gen !== this.generation) return;
		if (this.#awaitingAck) {
			this.#reconnect("heartbeat ack missing", { newSession: false, delay: 0 });
			return;
		}
		this.#awaitingAck = true;
		this.#send({ op: OP.HEARTBEAT, d: this.#seq ?? null });
		this.#heartbeatTimer = this.timers.set(() => this.#beat(gen, interval), interval);
	}

	#dispatch(type: string, data: unknown): void {
		const d = record(data);
		const handlers = this.#opts.handlers;
		if (!usableDispatch(type, d)) {
			this.report(new Error(`discord ${type} without the fields the adapter reads`));
			return;
		}
		const guildId = typeof d.guild_id === "string" ? d.guild_id : typeof d.id === "string" ? d.id : undefined;
		switch (type) {
			case "READY": {
				const user = record(d.user);
				const application = record(d.application);
				if ([d.session_id, d.resume_gateway_url, user.id, application.id].some((id) => typeof id !== "string")) {
					this.report(new Error("discord ready without session or ids"));
					this.#reconnect("bad ready", { newSession: true, delay: "backoff" });
					return;
				}
				this.#sessionId = d.session_id as string;
				this.#resumeUrl = d.resume_gateway_url as string;
				this.#up();
				this.#run(() => this.#opts.onReady?.({ resumed: false }));
				this.resolveFirst({ botUserId: user.id as string, applicationId: application.id as string });
				return;
			}
			case "RESUMED":
				this.#up();
				this.#run(() => this.#opts.onReady?.({ resumed: true }));
				return;
			// Handlers start in arrival order; each runs on its own so a slow one does not hold the socket.
			case "MESSAGE_CREATE":
				this.#run(() => handlers.message(data as DiscordMessageEvent));
				return;
			case "MESSAGE_UPDATE":
				this.#run(() => handlers.messageUpdate?.(data as DiscordMessageUpdate));
				return;
			case "INTERACTION_CREATE":
				this.#run(() => handlers.interaction(data as DiscordInteraction));
				return;
			case "GUILD_CREATE": {
				// A full snapshot: entries absent from it were deleted while the gateway was down.
				const roles = Array.isArray(d.roles) ? (d.roles as DiscordRole[]) : [];
				const roleIds: string[] = [];
				for (const role of roles)
					if (typeof role === "object" && role !== null && typeof role.id === "string") roleIds.push(role.id);
				if (Array.isArray(d.roles)) this.#run(() => handlers.roles?.(guildId, roles));
				const channelIds: string[] = [];
				// The entries may lack `guild_id`: the guild itself is their parent (an absent one reads as a DM).
				for (const list of [d.channels, d.threads]) {
					if (!Array.isArray(list)) continue;
					for (const entry of list) {
						const info = parseChannelInfo(entry, guildId);
						if (info === undefined) continue;
						channelIds.push(info.id);
						this.#run(() => handlers.channel?.(info));
					}
				}
				this.#run(() => handlers.guildSnapshot?.(guildId, channelIds, roleIds));
				return;
			}
			case "CHANNEL_UPDATE":
			case "THREAD_CREATE":
			case "THREAD_UPDATE": {
				const info = parseChannelInfo(data);
				if (info !== undefined) this.#run(() => handlers.channel?.(info));
				return;
			}
			case "CHANNEL_DELETE":
			case "THREAD_DELETE":
				if (typeof d.id === "string") this.#run(() => handlers.channelGone?.(d.id as string));
				return;
			case "GUILD_ROLE_CREATE":
			case "GUILD_ROLE_UPDATE":
				if (d.role !== undefined) this.#run(() => handlers.roles?.(guildId, [d.role as DiscordRole]));
		}
	}

	/** Ready/Resumed: the connection is up and the HELLO wait is over. Neither the backoff nor the at-once allowance
	 * resets here (a connection that drops right after Ready would reconnect at the base interval forever); `#reconnect`
	 * resets them once a connection proved stable. */
	#up(): void {
		this.#clearHello();
		this.#upSince = this.now();
		this.#acked = false;
		this.#unreadyReconnects = 0;
		this.setUp();
	}

	#run(handler: () => Promise<void> | void): void {
		try {
			Promise.resolve(handler()).catch((err: unknown) => this.report(err));
		} catch (err) {
			this.report(err);
		}
	}

	#onClose(code: number, reason: string): void {
		if (FATAL_CLOSE_CODES.has(code)) {
			const error = new DiscordGatewayFatalError(code, reason);
			const first = this.takeFirst();
			this.stop();
			first?.reject(error);
			this.#run(() => this.#opts.onFatal?.(error));
			return;
		}
		const plan: ReconnectPlan = { newSession: NEW_SESSION_CLOSE.has(code), delay: "backoff" };
		if (code === 4008) plan.minDelay = RATE_LIMITED_WAIT_MS;
		this.#reconnect(`closed ${code}`, plan);
	}

	#reconnect(reason: string, plan: ReconnectPlan): void {
		if (this.stopped) return;
		this.#clearHeartbeat();
		this.#clearHello();
		if (plan.newSession) this.#dropSession();
		this.replaceConnection(reason, plan.newSession ? 1000 : RESUMABLE_CLOSE);
		const stable = this.#acked && this.#upSince !== undefined && this.now() - this.#upSince >= STABLE_MS;
		if (stable) this.resetBackoff();
		// A gateway host that never comes up (dead host, retired endpoint): after a few such connections,
		// forget the cached URL so the next connect re-runs the GET /gateway/bot lookup.
		if (this.#upSince === undefined && ++this.#unreadyReconnects >= 3) {
			this.#unreadyReconnects = 0;
			this.#baseUrl = undefined;
		}
		this.#upSince = undefined;
		this.#acked = false;
		let delay = plan.delay === "backoff" ? this.nextBackoff() : plan.delay;
		// One at-once reconnect per session: a gateway or proxy replaying Reconnect frames gets backed off, not stormed.
		if (delay === 0 && this.#immediate > 0 && !stable) delay = plan.repeat ?? this.nextBackoff();
		else if (delay === 0) this.#immediate += 1;
		delay = Math.max(delay, plan.minDelay ?? 0);
		// Without a session the next connection Identifies, which Discord rations: keep the gap since the last one.
		if (this.#sessionId === undefined)
			delay = Math.max(delay, this.#identifyGapMs - (this.now() - this.#lastIdentifyAt));
		void (delay === 0 ? this.connect() : this.scheduleConnect(delay));
	}

	#dropSession(): void {
		this.#immediate = 0;
		this.#sessionId = undefined;
		this.#resumeUrl = undefined;
		this.#seq = undefined;
	}
}
