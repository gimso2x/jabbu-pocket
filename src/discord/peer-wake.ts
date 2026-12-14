// Peer bots that sleep when idle (`peerBots[].wakeCommand`): a live server post that mentions one runs its command, so
// the peer starts up and catches up on the channel itself. The judgment, the per-peer window, the running child and the
// timers live here; the adapter only calls `observe(event)` before its inbound guard and `stopAll()` on stop.

import type { PeerBotList } from "../channel/inbound";
import { errorText, oneLine } from "../channel/text";
import { isOwner } from "../core/normalize";
import type { Logger } from "../log";
import type { DiscordMessageEvent } from "./transport";

/** How a wake command is started: argv as configured, every stdio ignored (a pipe buffer must never hold it up). */
export interface PeerWakeSpawnOptions {
	stdin: "ignore";
	stdout: "ignore";
	stderr: "ignore";
}

/** A started wake command: `exited` settles with its exit code, `kill` sends it a signal. */
export interface PeerWakeChild {
	exited: Promise<number>;
	kill(signal: NodeJS.Signals): void;
}

/** Starts one wake command (tests pass a fake). Default: `Bun.spawn` with every stdio ignored. */
export type PeerWakeSpawn = (argv: readonly string[], options: PeerWakeSpawnOptions) => PeerWakeChild;

export interface PeerWakeDeps {
	/** Every configured peer bot: their ids are the authors a wake comes from, and the ones a wake may start. */
	peers: PeerBotList;
	ownerUserId: string;
	/** This bot's user id, read per event (the gateway names it at Ready). */
	botUserId: () => string | undefined;
	/** Guilds whose posts count, read per event so a reload applies; `undefined`: every guild. */
	guildIds: () => ReadonlySet<string> | undefined;
	/** The #log ledger channel: what is said there never wakes a peer. */
	logChannelId: string | undefined;
	/** `<@&role>` tokens of that bot user's managed roles (Discord's @ autocomplete often picks one). */
	roleTokensOf: (userId: string) => string[];
	log: Logger;
	spawn?: PeerWakeSpawn | undefined;
	now?: (() => number) | undefined;
	setTimer?: ((fn: () => void, ms: number) => unknown) | undefined;
	clearTimer?: ((handle: unknown) => void) | undefined;
	/** How long one wake command may run before SIGTERM (then SIGKILL past the grace). Default 180 s. */
	timeoutMs?: number | undefined;
	/** How long after a start the same peer is not woken again. Default 120 s. */
	debounceMs?: number | undefined;
	/** How long a killed command has to end before SIGKILL. Default 5 s. */
	killGraceMs?: number | undefined;
}

/** The seams an adapter overrides (`DiscordAdapterOptions.peerWake`): the spawn, the clock, the timers and the limits. */
export type PeerWakeOverrides = Partial<
	Pick<PeerWakeDeps, "spawn" | "now" | "setTimer" | "clearTimer" | "timeoutMs" | "debounceMs" | "killGraceMs">
>;

/** What the adapter itself knows: read through getters, so a config reload and the gateway's Ready apply. */
export type PeerWakeContext = Pick<
	PeerWakeDeps,
	"ownerUserId" | "botUserId" | "guildIds" | "logChannelId" | "roleTokensOf" | "log"
> & { overrides?: PeerWakeOverrides | undefined };

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_DEBOUNCE_MS = 120_000;
const DEFAULT_KILL_GRACE_MS = 5_000;
const STDIO: PeerWakeSpawnOptions = { stdin: "ignore", stdout: "ignore", stderr: "ignore" };

const spawnDefault: PeerWakeSpawn = (argv, options) => {
	const child = Bun.spawn([...argv], options);
	return { exited: child.exited, kill: (signal) => child.kill(signal) };
};

/** One peer's last start: when it began, whether it is over, and the timers that watch it. */
interface WakeRun {
	startedAt: number;
	child?: PeerWakeChild;
	/** The command ended or was given up on: its exit adds no second log, and no signal follows. */
	over: boolean;
	exited?: boolean;
	timeout?: unknown;
	grace?: unknown;
}

/** The peer bots a live post mentions, woken at most once per debounce window each. */
export class PeerWake {
	readonly #deps: PeerWakeDeps;
	readonly #spawn: PeerWakeSpawn;
	readonly #now: () => number;
	readonly #setTimer: (fn: () => void, ms: number) => unknown;
	readonly #clearTimer: (handle: unknown) => void;
	readonly #timeoutMs: number;
	readonly #debounceMs: number;
	readonly #killGraceMs: number;
	readonly #runs = new Map<string, WakeRun>();
	#stopped = false;

	constructor(deps: PeerWakeDeps) {
		this.#deps = deps;
		this.#spawn = deps.spawn ?? spawnDefault;
		this.#now = deps.now ?? Date.now;
		this.#setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref());
		this.#clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
		this.#timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.#debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
		this.#killGraceMs = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
	}

	/**
	 * Runs the wake commands of the peers this live server post mentions. Synchronous and never throwing: a hook failure
	 * must not reach the message's own path (whose `onInboundFailure` starts a recovery pass for it).
	 */
	observe(event: DiscordMessageEvent): void {
		try {
			this.#wake(event);
		} catch (err) {
			this.#deps.log.warn("peer_wake_failed", { reason: "observe", error: oneLine(errorText(err), 200) });
		}
	}

	/** Adapter stop: a running command gets SIGTERM (SIGKILL past the grace), its timers go, and later posts do nothing. */
	stopAll(): void {
		this.#stopped = true;
		for (const run of this.#runs.values()) {
			if (run.over) continue;
			run.over = true;
			this.#clear(run);
			this.#signal(run, "SIGTERM");
			run.grace = this.#setTimer(() => this.#graceOver(run), this.#killGraceMs);
		}
	}

	#wake(event: DiscordMessageEvent): void {
		if (this.#stopped) return;
		const woken = this.#deps.peers.filter((peer) => (peer.wakeCommand?.length ?? 0) > 0);
		if (woken.length === 0) return;
		if (event.guild_id === undefined) return;
		const guilds = this.#deps.guildIds();
		if (guilds !== undefined && !guilds.has(event.guild_id)) return;
		if (event.channel_id === this.#deps.logChannelId) return;
		if (!this.#mayWake(event.author.id)) return;
		for (const peer of woken) {
			if (peer.userId === event.author.id) continue;
			if (!mentionsPeer(event, peer.userId, this.#deps.roleTokensOf(peer.userId))) continue;
			this.#start(peer.name, peer.userId, peer.wakeCommand ?? []);
		}
	}

	/** The authors whose post may wake a peer: the owner, this bot and a registered peer (the inputs I8 allows). */
	#mayWake(authorId: string): boolean {
		return (
			isOwner(authorId, this.#deps.ownerUserId) ||
			authorId === this.#deps.botUserId() ||
			this.#deps.peers.some((peer) => peer.userId === authorId)
		);
	}

	#start(peer: string, userId: string, argv: readonly string[]): void {
		const startedAt = this.#now();
		const last = this.#runs.get(userId);
		if (last !== undefined) {
			// The skipped mention moves nothing: the window still runs from the start it skipped on.
			if (startedAt - last.startedAt < this.#debounceMs) {
				this.#deps.log.info("peer_wake_skipped", { peer, reason: "debounce", ms: startedAt - last.startedAt });
				return;
			}
			if (!last.over) {
				this.#deps.log.info("peer_wake_skipped", { peer, reason: "running", ms: startedAt - last.startedAt });
				return;
			}
		}
		const run: WakeRun = { startedAt, over: false };
		this.#runs.set(userId, run);
		try {
			run.child = this.#spawn(argv, STDIO);
		} catch (err) {
			run.over = true;
			this.#deps.log.warn("peer_wake_failed", { peer, reason: "spawn", error: oneLine(errorText(err), 200) });
			return;
		}
		this.#deps.log.info("peer_wake_started", { peer });
		run.timeout = this.#setTimer(() => this.#timedOut(peer, run), this.#timeoutMs);
		run.child.exited.then(
			(code) => {
				run.exited = true;
				this.#ended(peer, run, code);
			},
			(err: unknown) => {
				run.exited = true;
				this.#failed(peer, run, err);
			},
		);
	}

	/** A command that outlived its timeout: SIGTERM, then SIGKILL if the grace passes with it still alive, one log. */
	#timedOut(peer: string, run: WakeRun): void {
		if (run.over) return;
		run.over = true;
		run.timeout = undefined;
		this.#deps.log.warn("peer_wake_failed", { peer, reason: "timeout", ms: this.#now() - run.startedAt });
		this.#signal(run, "SIGTERM");
		run.grace = this.#setTimer(() => this.#graceOver(run), this.#killGraceMs);
	}

	#graceOver(run: WakeRun): void {
		run.grace = undefined;
		if (!run.exited) this.#signal(run, "SIGKILL");
	}

	#ended(peer: string, run: WakeRun, code: number): void {
		if (run.over) return;
		run.over = true;
		this.#clear(run);
		const ms = this.#now() - run.startedAt;
		if (code === 0) this.#deps.log.info("peer_wake_done", { peer, ms });
		else this.#deps.log.warn("peer_wake_failed", { peer, code, ms });
	}

	#failed(peer: string, run: WakeRun, err: unknown): void {
		if (run.over) return;
		run.over = true;
		this.#clear(run);
		this.#deps.log.warn("peer_wake_failed", { peer, reason: "exit", error: oneLine(errorText(err), 200) });
	}

	#signal(run: WakeRun, signal: NodeJS.Signals): void {
		try {
			run.child?.kill(signal);
		} catch (err) {
			this.#deps.log.warn("peer_wake_kill_failed", { signal, error: oneLine(errorText(err), 200) });
		}
	}

	#clear(run: WakeRun): void {
		if (run.timeout !== undefined) this.#clearTimer(run.timeout);
		if (run.grace !== undefined) this.#clearTimer(run.grace);
		run.timeout = undefined;
		run.grace = undefined;
	}
}

/** A `PeerWake` wired to an adapter's peers, owner, live getters and logger. */
export function peerWakeFor(peers: PeerBotList, context: PeerWakeContext): PeerWake {
	return new PeerWake({ peers, ...context, ...context.overrides });
}

/** A peer is mentioned by `<@id>`, `<@!id>`, a managed role token, or Discord's own `mentions` list. */
function mentionsPeer(event: DiscordMessageEvent, userId: string, roleTokens: readonly string[]): boolean {
	const body = event.content;
	return (
		body.includes(`<@${userId}>`) ||
		body.includes(`<@!${userId}>`) ||
		roleTokens.some((token) => body.includes(token)) ||
		(event.mentions?.some((user) => user.id === userId) ?? false)
	);
}
