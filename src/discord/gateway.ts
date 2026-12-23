// Discord Gateway v10 client on Bun's global WebSocket (JSON encoding, one shard, no compression).
// Owns the reconnect skeleton too: generation counter, exponential backoff, guarded socket close, the first-start
// promise and the up/down+since connection state, next to the op codes, heartbeat ACKs, resume and fatal closes.

import { DiscordCallError, DiscordRateLimitedError } from "../channel/discord-errors";
import { record, usableDispatch } from "./gateway-frames";
import {
	type Frame,
	frameByteLength,
	HELLO_TIMEOUT_MS,
	IDENTIFY_SLOW_MS,
	IDENTIFY_SOFT_LIMIT,
	IDENTIFY_WINDOW_MS,
	MAX_GATEWAY_FRAME_BYTES,
	MAX_HEARTBEAT_MS,
	NEW_SESSION_CLOSE,
	oversizedFrameError,
	RATE_LIMITED_WAIT_MS,
	RESUMABLE_CLOSE,
	type ReconnectPlan,
	resumeGatewayError,
	STABLE_MS,
	skippedFrameSeq,
	withQuery,
} from "./gateway-guard";
import { DISCORD_INTENTS, OP } from "./gateway-op";
import {
	DiscordGatewayFatalError,
	type DiscordHandlers,
	type DiscordInteraction,
	type DiscordMessageEvent,
	type DiscordMessageUpdate,
	type DiscordRole,
	FATAL_CLOSE_CODES,
	parseChannelInfo,
} from "./transport";

/** Timer seam: the gateway's heartbeat, reconnect and backoff waits all go through it, so tests drive time by hand. */
export interface GatewayTimers {
	set(fn: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

const REAL_TIMERS: GatewayTimers = {
	set: (fn, ms) => setTimeout(fn, ms),
	clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Socket up/down rule. Starts `down` at construction; `connected` goes up; `reconnecting` goes down only from up (while
 * already down `since` is kept, so a long outage ages instead of resetting on each backoff). Errors never change the
 * state: the client reports handler and parse errors on a live socket and on every reconnect backoff.
 */
export class SocketConnectionState {
	#state: "up" | "down" = "down";
	#since: number;

	constructor(now: number) {
		this.#since = now;
	}

	on(event: "connected" | "reconnecting" | "error", now: number): void {
		if (event === "connected" && this.#state !== "up") {
			this.#state = "up";
			this.#since = now;
		} else if (event === "reconnecting" && this.#state === "up") {
			this.#state = "down";
			this.#since = now;
		}
	}

	snapshot(): { state: "up" | "down"; since: number } {
		return { state: this.#state, since: this.#since };
	}
}

type GatewayReady = { botUserId: string; applicationId: string };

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

/** Hello → heartbeat → Identify, or Resume when a session exists. Ready keeps `session_id`, `resume_gateway_url` and
 * every Dispatch's `s`; a lost connection resumes on the resume URL. A beat whose predecessor got no ACK marks a
 * zombie connection (closed, resumed). Reconnect (op 7) resumes at once; Invalid Session (op 9) resumes when `d` is
 * true. Only one at-once reconnect per session; a repeat waits the backoff. Fatal close codes stop the client. */
export class DiscordGateway {
	readonly #opts: DiscordGatewayOptions;
	readonly #timers: GatewayTimers;
	readonly #now: () => number;
	#ws: WebSocket | undefined;
	#stopped = true;
	/** Bumped whenever a socket is replaced; callbacks of older sockets compare against it and bail. */
	#generation = 0;
	/** Reconnect backoff step: `Math.min(backoffMaxMs, backoffBaseMs * 2 ** attempt++)`, reset on success. */
	#attempt = 0;
	#reconnectTimer: unknown;
	#first: PromiseWithResolvers<GatewayReady> | undefined;
	readonly #connection: SocketConnectionState;
	readonly #random: () => number;
	readonly #intents: number;
	readonly #identifyGapMs: number;
	/** At-once reconnects of this session (one is allowed until it is dropped or a connection proved stable). */
	#immediate = 0;
	/** Consecutive reconnects whose connection never reached Ready (a dead gateway host). */
	#unreadyReconnects = 0;
	#definitiveLookupFailures = 0; // consecutive definitive `/gateway/bot` refusals since the last success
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
	/** When each Identify of the last 24 h was sent, oldest first (in memory; kept across stop/start). */
	#identifies: number[] = [];

	constructor(options: DiscordGatewayOptions) {
		this.#opts = options;
		this.#timers = options.timers ?? REAL_TIMERS;
		this.#now = options.now ?? Date.now;
		this.#connection = new SocketConnectionState(this.#now());
		this.#random = options.random ?? Math.random;
		this.#intents = options.intents ?? DISCORD_INTENTS;
		this.#identifyGapMs = options.identifyGapMs ?? 5_000;
	}

	/** Resolves on the first Ready. Rejects on a fatal close or a refused gateway URL lookup; other failures retry. */
	start(): Promise<GatewayReady> {
		if (!this.#stopped) return Promise.reject(new Error("discord gateway already started"));
		this.#stopped = false;
		this.#attempt = 0;
		const first = Promise.withResolvers<GatewayReady>();
		this.#first = first;
		void this.#connect();
		return first.promise;
	}

	/** Up from Ready/Resumed until the connection is lost. */
	connectionState(): { state: "up" | "down"; since: number } {
		return this.#connection.snapshot();
	}

	stop(): void {
		this.#clearHeartbeat();
		this.#clearHello();
		this.#upSince = undefined;
		this.#acked = false;
		this.#stopped = true;
		this.#generation++;
		this.#clearReconnectTimer();
		this.#closeSocket(1000);
		this.#connection.on("reconnecting", this.#now());
		this.#first?.reject(new Error("discord gateway stopped before ready"));
		this.#first = undefined;
		// A later start() identifies anew: resuming a stale session would never answer Ready, so start() never settled.
		this.#dropSession();
	}

	#clearHeartbeat(): void {
		this.#timers.clear(this.#heartbeatTimer);
		this.#heartbeatTimer = undefined;
	}

	#clearHello(): void {
		this.#timers.clear(this.#helloTimer);
		this.#helloTimer = undefined;
	}

	/** What a resume needs: the session, its resume URL and the last Dispatch sequence. */
	session(): { sessionId: string | undefined; resumeUrl: string | undefined; seq: number | undefined } {
		return { sessionId: this.#sessionId, resumeUrl: this.#resumeUrl, seq: this.#seq };
	}

	async #resolveBaseUrl(): Promise<string> {
		this.#baseUrl ??= typeof this.#opts.url === "string" ? this.#opts.url : await this.#opts.url();
		this.#definitiveLookupFailures = 0;
		return this.#baseUrl;
	}

	async #connect(): Promise<void> {
		if (this.#stopped) return;
		const gen = ++this.#generation;
		const resumeUrl = this.#sessionId === undefined ? undefined : this.#resumeUrl;
		let url: string;
		try {
			url = resumeUrl ?? (await this.#resolveBaseUrl());
		} catch (err) {
			if (gen !== this.#generation) return;
			this.#report(err);
			if (err instanceof DiscordCallError && err.kind === "definitive") {
				// The gateway URL lookup was refused (bad token): retrying will not help — after start the same refusal is fatal on the third, so the daemon surfaces it instead of retrying forever.
				const first = this.#first;
				this.#first = undefined;
				if (first !== undefined || ++this.#definitiveLookupFailures >= 3) {
					this.stop();
					if (first !== undefined) first.reject(err);
					else this.#run(() => this.#opts.onFatal?.(new DiscordGatewayFatalError(4004, "gateway lookup refused")));
					return;
				}
			}
			// A parked /gateway/bot bucket: wait out retry_after instead of the gateway's own backoff.
			const parked = err instanceof DiscordRateLimitedError ? err.retryAfterMs : 0;
			this.#scheduleConnect(Math.max(this.#nextBackoff(), parked));
			return;
		}
		if (gen !== this.#generation) return;

		let ws: WebSocket;
		try {
			ws = new WebSocket(withQuery(url));
		} catch (err) {
			// A gateway URL that is no URL: forget it (the lookup runs again), and a bad resume URL drops the session.
			this.#report(new Error(`discord gateway url unusable: ${err instanceof Error ? err.message : String(err)}`));
			if (resumeUrl === undefined) this.#baseUrl = undefined;
			else this.#dropSession();
			this.#scheduleConnect(this.#nextBackoff());
			return;
		}
		this.#ws = ws;
		// No hello-timer clear here: every path into connect() already cleared it, and a stale callback bails on the generation check.
		this.#helloTimer = this.#timers.set(() => {
			if (gen === this.#generation) this.#reconnect("hello timeout", { newSession: false, delay: "backoff" });
		}, HELLO_TIMEOUT_MS);
		const resuming = resumeUrl !== undefined;
		const current = (): boolean => gen === this.#generation && this.#ws === ws;
		ws.addEventListener("message", (ev) => {
			if (current()) this.#onFrame(gen, ev.data, resuming);
		});
		ws.addEventListener("error", () => {
			if (current()) this.#report(new Error("discord gateway websocket error"));
		});
		ws.addEventListener("close", (ev) => {
			if (current()) this.#onClose(ev.code, ev.reason);
		});
	}

	#send(payload: { op: number; d: unknown }): void {
		const ws = this.#ws;
		if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
	}

	#onFrame(gen: number, data: unknown, resuming: boolean): void {
		const bytes = frameByteLength(data);
		if (bytes !== undefined && bytes > MAX_GATEWAY_FRAME_BYTES) {
			this.#seq = skippedFrameSeq(data, this.#seq);
			this.#report(new Error(oversizedFrameError(bytes)));
			this.#reconnect("oversized frame", { newSession: false, delay: 0 });
			return;
		}
		let frame: Frame;
		try {
			frame = JSON.parse(typeof data === "string" ? data : String(data)) as Frame;
		} catch {
			this.#report(new Error("unparseable discord gateway frame"));
			return;
		}
		if (typeof frame !== "object" || frame === null || Array.isArray(frame)) {
			this.#report(new Error("non-object discord gateway frame"));
			return;
		}
		if (typeof frame.s === "number" && this.#seq !== undefined && frame.s > this.#seq + 1)
			return void this.#reconnect("sequence gap", { newSession: false, delay: 0 });
		if (typeof frame.s === "number") this.#seq = frame.s;
		switch (frame.op) {
			case OP.HELLO: {
				// 같은 소켓의 반복 HELLO는 무시한다(하트비트 타이머가 있으면 이미 받았다): 다시 Identify/Resume하지 않고,
				// 처음 건 하트비트 타이머 하나와 READY 대기 시간도 그대로 둔다.
				if (this.#heartbeatTimer !== undefined) return;
				this.#clearHello();
				// HELLO alone proves nothing: the session must come up (Ready/Resumed) within the same wait.
				this.#helloTimer = this.#timers.set(() => {
					if (gen === this.#generation) this.#reconnect("ready timeout", { newSession: false, delay: "backoff" });
				}, HELLO_TIMEOUT_MS);
				const interval = record(frame.d).heartbeat_interval;
				if (typeof interval !== "number" || !(interval > 0) || interval > MAX_HEARTBEAT_MS) {
					this.#report(new Error("discord hello with an unusable heartbeat_interval"));
					this.#reconnect("bad hello", { newSession: false, delay: "backoff" });
					return;
				}
				this.#awaitingAck = false;
				this.#clearHeartbeat();
				this.#heartbeatTimer = this.#timers.set(() => this.#beat(gen, interval), interval * this.#random());
				if (resuming && this.#sessionId !== undefined) {
					this.#send({
						op: OP.RESUME,
						d: { token: this.#opts.token, session_id: this.#sessionId, seq: this.#seq ?? null },
					});
				} else {
					this.#identifies.push(this.#now());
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
				this.#report(new Error(`unknown discord gateway op ${frame.op}`));
		}
	}

	#beat(gen: number, interval: number): void {
		if (gen !== this.#generation) return;
		if (this.#awaitingAck) {
			this.#reconnect("heartbeat ack missing", { newSession: false, delay: 0 });
			return;
		}
		this.#awaitingAck = true;
		this.#send({ op: OP.HEARTBEAT, d: this.#seq ?? null });
		this.#heartbeatTimer = this.#timers.set(() => this.#beat(gen, interval), interval);
	}

	#dispatch(type: string, data: unknown): void {
		const d = record(data);
		const handlers = this.#opts.handlers;
		if (!usableDispatch(type, d)) {
			this.#report(new Error(`discord ${type} without the fields the adapter reads`));
			return;
		}
		const guildId = typeof d.guild_id === "string" ? d.guild_id : typeof d.id === "string" ? d.id : undefined;
		switch (type) {
			case "READY": {
				const user = record(d.user);
				const application = record(d.application);
				if ([d.session_id, d.resume_gateway_url, user.id, application.id].some((id) => typeof id !== "string")) {
					this.#report(new Error("discord ready without session or ids"));
					this.#reconnect("bad ready", { newSession: true, delay: "backoff" });
					return;
				}
				this.#sessionId = d.session_id as string;
				this.#resumeUrl = d.resume_gateway_url as string;
				const resumeError = resumeGatewayError(this.#resumeUrl, this.#baseUrl);
				if (resumeError !== undefined) {
					this.#report(new Error(resumeError));
					this.#reconnect("resume gateway refused", { newSession: true, delay: "backoff" });
					return;
				}
				this.#up();
				this.#run(() => this.#opts.onReady?.({ resumed: false }));
				const first = this.#first;
				this.#first = undefined;
				first?.resolve({ botUserId: user.id as string, applicationId: application.id as string });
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
		this.#upSince = this.#now();
		this.#acked = false;
		this.#unreadyReconnects = 0;
		this.#connection.on("connected", this.#now());
	}

	#run(handler: () => Promise<void> | void): void {
		try {
			Promise.resolve(handler()).catch((err: unknown) => this.#report(err));
		} catch (err) {
			this.#report(err);
		}
	}

	#onClose(code: number, reason: string): void {
		if (FATAL_CLOSE_CODES.has(code)) {
			const error = new DiscordGatewayFatalError(code, reason);
			const first = this.#first;
			this.#first = undefined;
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
		if (this.#stopped) return;
		this.#clearHeartbeat();
		this.#clearHello();
		if (plan.newSession) this.#dropSession();
		this.#generation++;
		this.#closeSocket(plan.newSession ? 1000 : RESUMABLE_CLOSE);
		this.#connection.on("reconnecting", this.#now());
		try {
			this.#opts.onReconnect?.(reason);
		} catch (err) {
			this.#report(err);
		}
		const stable = this.#acked && this.#upSince !== undefined && this.#now() - this.#upSince >= STABLE_MS;
		if (stable) this.#attempt = 0;
		if (stable) this.#immediate = 0;
		// A gateway host that never comes up (dead host, retired endpoint): after a few such connections,
		// forget the cached URL so the next connect re-runs the GET /gateway/bot lookup. A session held on a dead resume
		// host goes too: the next connect Identifies on the base URL instead of resuming on the same dead host again.
		if (this.#upSince === undefined && ++this.#unreadyReconnects >= 3) {
			this.#unreadyReconnects = 0;
			this.#baseUrl = undefined;
			this.#dropSession();
		}
		this.#upSince = undefined;
		this.#acked = false;
		let step: number | undefined; // one backoff step per reconnect, however many rules below ask for it
		const backoff = (): number => {
			step ??= this.#nextBackoff();
			return step;
		};
		let delay = plan.delay === "backoff" ? backoff() : plan.delay;
		// One at-once reconnect per session: a gateway or proxy replaying Reconnect frames gets backed off, not stormed.
		if (delay === 0 && this.#immediate > 0 && !stable) delay = plan.repeat ?? backoff();
		else if (delay === 0) this.#immediate += 1;
		delay = Math.max(delay, plan.minDelay ?? 0);
		// Without a session the next connection Identifies, which Discord rations: every such path backs off.
		if (this.#sessionId === undefined) delay = Math.max(delay, backoff(), this.#identifyWait());
		void (delay === 0 ? this.#connect() : this.#scheduleConnect(delay));
	}

	/** How long the next Identify must wait: the gap since the last one, or the slow pace near the daily limit. */
	#identifyWait(): number {
		const now = this.#now();
		while ((this.#identifies[0] ?? now) <= now - IDENTIFY_WINDOW_MS) this.#identifies.shift();
		const last = this.#identifies.at(-1) ?? Number.NEGATIVE_INFINITY;
		if (this.#identifies.length < IDENTIFY_SOFT_LIMIT) return this.#identifyGapMs - (now - last);
		this.#report(
			new Error(`discord identify sent ${this.#identifies.length} times in 24h: next attempt in ${IDENTIFY_SLOW_MS}ms`),
		);
		return IDENTIFY_SLOW_MS;
	}

	#dropSession(): void {
		this.#immediate = 0;
		this.#sessionId = undefined;
		this.#resumeUrl = undefined;
		this.#seq = undefined;
	}

	#report(err: unknown): void {
		this.#opts.onError?.(err instanceof Error ? err : new Error(String(err)));
	}

	#nextBackoff(): number {
		return Math.min(this.#opts.backoffMaxMs ?? 60_000, (this.#opts.backoffBaseMs ?? 1_000) * 2 ** this.#attempt++);
	}

	#closeSocket(code: number): void {
		const ws = this.#ws;
		this.#ws = undefined;
		try {
			ws?.close(code);
		} catch {
			// already closed
		}
	}

	#scheduleConnect(delayMs: number): void {
		if (this.#stopped) return;
		this.#clearReconnectTimer();
		this.#reconnectTimer = this.#timers.set(() => {
			this.#reconnectTimer = undefined;
			void this.#connect();
		}, delayMs);
	}

	#clearReconnectTimer(): void {
		this.#timers.clear(this.#reconnectTimer);
		this.#reconnectTimer = undefined;
	}
}
