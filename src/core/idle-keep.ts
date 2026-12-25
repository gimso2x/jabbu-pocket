// Idle keep-resident: a conversation child that rested past the idle time stays up
// unless its context use is high, the omp executable changed since it started, or the host is under session/memory
// pressure. The mailbox judges the first two for itself (`IdleKeeper`); the router judges pressure across mailboxes
// (`sweepIdleMailboxes`). Monitors, lanes and `idleKeepResident: false` keep the plain idle stop (`reason=legacy`).
// A child omp still has work in (a running tool, a background job) rests only in name: except in a monitor, it is kept
// for up to `TAIL_HOLD_MAX_MS` after the last activity, and only host pressure may take it, after every other one.

import { statSync } from "node:fs";
import type { JabbuConfig } from "../config";
import type { Logger } from "../log";
import { hasWorkLeft, type OmpState } from "../omp/driver";
import { TAIL_HOLD_MAX_MS } from "../omp/rpc-unsettled-tail";
import { type HostLoadReader, resolvedCeiling } from "../turn/host-resources";
import { startCapacity } from "../turn/start-capacity";
import { parseChatOrigin } from "./origin-key";
import { MONITOR_ORIGIN_PREFIX } from "./origin-prefixes";

/** A resting conversation child is stopped at or above this context use (percent). */
export const IDLE_CONTEXT_STOP_PERCENT = 50;

/** Default cap on resting (due) conversation children kept resident; oldest-rested beyond this are released. */
export const DEFAULT_IDLE_MAX_RESIDENT = 6;

/** Why an idle child was stopped (log `idle_stop` `reason`). */
export type IdleStopReason = "context" | "omp_changed" | "host_pressure" | "legacy";

/** The file an omp path points at (`dev`, `ino`, `size`, `mtimeMs`): a newer omp installed under the same path differs. */
export interface OmpFileIdentity {
	dev: number;
	ino: number;
	size: number;
	mtimeMs: number;
}

/** One idle sweep's judgment context, read once per sweep; `ompIdentity` is `undefined` when the file cannot be read. */
export interface IdleSweepContext {
	ompIdentity?: OmpFileIdentity | (() => OmpFileIdentity | undefined) | undefined;
	/** Not a judgment: host pressure takes this child now, work left or not (it must still be a candidate). */
	evenWithWork?: boolean;
}

/** The two host pressures that release resting conversation children; `undefined` = could not be read. */
export interface IdleHostPressure {
	sessionFull: boolean | undefined;
	memoryLow: boolean | undefined;
}

/** The omp child kept ready for the next new conversation (`standbyOmp`). */
export interface StandbyKeeper {
	/** Starts or renews it in the background. `originKey`: a conversation that just began, so where the next one is expected is judged again. */
	prepare(originKey?: string): void;
	/** Ends it to give the host its session slot and memory back; true when there was one. */
	release(): Promise<boolean>;
	/** While on (a drain), there is none and none is started. */
	hold(on: boolean): void;
	/** Ends it for good; resolves once its process is gone. */
	close(): Promise<void>;
}

/** What the daemon wires for idle keep-resident; absent (or `keepResident` false) = the plain idle stop. */
export interface IdleKeepOptions {
	keepResident: boolean;
	/** Cap on resting (due) conversation children kept resident; longest rested above this are released. */
	maxResident?: number;
	/** The omp executable's current identity (read when a child starts and once per sweep); absent = no omp-changed check. */
	ompIdentity?: () => OmpFileIdentity | undefined;
	/** Read fresh when resting children are weighed against the host (router only). */
	hostPressure?: () => IdleHostPressure;
	/** Renewed by every sweep, and the first to go under host pressure; absent = `standbyOmp` is off. */
	standby?: StandbyKeeper;
}

/** The identity of the file `path` points at; `undefined` when it cannot be stat'ed. */
export function ompFileIdentity(path: string): OmpFileIdentity | undefined {
	try {
		const { dev, ino, size, mtimeMs } = statSync(path);
		return { dev, ino, size, mtimeMs };
	} catch {
		return undefined;
	}
}

/**
 * The daemon's wiring; pressure is `startCapacity`'s two floors. An agy child is not an omp session: the host session
 * ceiling neither bounds how many rest nor falls when one stops, so agy keeps the plain idle stop by default and its
 * pressure is memory only. agy also has no executable whose replacement matters.
 */
export function idleKeepOptions(
	config: Pick<JabbuConfig, "idleKeepResident" | "agent" | "ompExecutable">,
	ceiling: number | undefined,
	hostLoad: Partial<HostLoadReader> | undefined,
	standby?: StandbyKeeper,
): IdleKeepOptions {
	const agy = config.agent === "agy";
	const keepResident = config.idleKeepResident ?? !agy;
	return {
		keepResident,
		...(standby === undefined ? {} : { standby }),
		...(keepResident ? { maxResident: DEFAULT_IDLE_MAX_RESIDENT } : {}),
		...(agy ? {} : { ompIdentity: () => ompFileIdentity(config.ompExecutable) }),
		hostPressure: () => {
			const { sessionFull, memoryLow } = startCapacity(hostLoad, [], { ceiling: resolvedCeiling(ceiling) });
			return { sessionFull: agy ? false : sessionFull, memoryLow };
		},
	};
}

/** What the keeper reads from and does to its mailbox (all called inside the mailbox's serial chain). */
export interface IdleHost {
	/** The child is up, no turn, question card or host tool runs, and the origin has been quiet for the idle time (0 disables). */
	due(): boolean;
	/** When the origin's last activity was: the start of the current idle stretch. */
	since(): number;
	state(): Promise<OmpState> | undefined;
	stop(): Promise<void>;
}

/** Per-mailbox idle judgment: the executable at spawn, the context read of this idle stretch, the kept log. */
export class IdleKeeper {
	readonly #originKey: string;
	readonly #keep: IdleKeepOptions | undefined;
	readonly #log: Logger;
	readonly #now: () => number;
	readonly #host: IdleHost;
	#spawned: OmpFileIdentity | undefined;
	#read: { since: number; percent: number | null } | undefined;
	#keptSince: number | undefined;

	constructor(deps: { originKey: string; log: Logger; clock: { now(): number } } & IdleKeepDeps, host: IdleHost) {
		this.#originKey = deps.originKey;
		this.#keep = deps.idleKeep;
		this.#log = deps.log;
		this.#now = () => deps.clock.now();
		this.#host = host;
	}

	/** The executable's identity now; read right before a child starts and handed to `spawned` once it is up. */
	identity(): OmpFileIdentity | undefined {
		return this.#keep?.ompIdentity?.();
	}

	spawned(identity: OmpFileIdentity | undefined): void {
		this.#spawned = identity;
	}

	/** Stops a due child that has a reason to go (see `judge`) and no work left; returns whether it stopped. */
	async sweep(ctx: IdleSweepContext): Promise<boolean> {
		if (ctx.evenWithWork === true) return this.#stop(this.#pressureReason());
		return this.#stopWithoutWork(this.#host.due() ? await this.#judge(ctx) : undefined);
	}

	/** `since` of a due conversation child that may be released under host pressure; `undefined` otherwise (a read). */
	candidate(): number | undefined {
		const resident = this.#keep?.keepResident === true && parseChatOrigin(this.#originKey) !== undefined;
		return resident && this.#host.due() ? this.#host.since() : undefined;
	}

	/** Stops a child that is still a candidate (a turn or message may have got there first) and has no work left. */
	pressureStop(): Promise<boolean> {
		return this.#stopWithoutWork(this.#pressureReason());
	}

	#pressureReason(): IdleStopReason | undefined {
		return this.candidate() === undefined ? undefined : "host_pressure";
	}

	async #stopWithoutWork(reason: IdleStopReason | undefined): Promise<boolean> {
		if (reason === undefined || (await this.#working())) return false;
		// omp may have woken, or asked something, while its state was read.
		return this.#stop(this.#host.due() ? reason : undefined);
	}

	/** Logs `idle_stop` with its reason and stops the child; no reason = keep it. Returns whether it stopped. */
	async #stop(reason: IdleStopReason | undefined): Promise<boolean> {
		if (reason === undefined) return false;
		this.#log.info("idle_stop", { origin: this.#originKey, reason });
		await this.#host.stop();
		return true;
	}

	/** omp has work left, read right before a stop. A state that cannot be read, a monitor, or a rest past the cap: no. */
	async #working(): Promise<boolean> {
		if (this.#originKey.startsWith(MONITOR_ORIGIN_PREFIX)) return false;
		if (this.#now() - this.#host.since() >= TAIL_HOLD_MAX_MS) return false;
		try {
			const state = await this.#host.state();
			return state !== undefined && hasWorkLeft(state);
		} catch (error) {
			this.#log.warn("idle_state_failed", { origin: this.#originKey, error: String(error) });
			return false;
		}
	}

	/**
	 * Why a due child must stop now, or `undefined` to keep it. A failed or timed-out `state()` counts as unknown
	 * context use and warns once per idle stretch; the first read of a stretch is reused while the origin rests
	 * (nothing changes, so the 15-second sweep does not ask again).
	 */
	async #judge(ctx: IdleSweepContext): Promise<IdleStopReason | undefined> {
		const since = this.#host.since();
		if (this.candidate() === undefined) return "legacy";
		const identity = typeof ctx.ompIdentity === "function" ? ctx.ompIdentity() : ctx.ompIdentity;
		if (this.#spawned !== undefined && identity !== undefined && !sameFile(this.#spawned, identity))
			return "omp_changed";
		if (this.#read?.since !== since) {
			let percent: number | null = null;
			try {
				percent = (await this.#host.state())?.context?.percent ?? null;
			} catch (error) {
				this.#log.warn("idle_state_failed", { origin: this.#originKey, error: String(error) });
			}
			this.#read = { since, percent };
		}
		const percent = this.#read.percent;
		if (percent !== null && percent >= IDLE_CONTEXT_STOP_PERCENT) return "context";
		if (this.#keptSince !== since) {
			this.#keptSince = since;
			this.#log.info("idle_kept", { origin: this.#originKey, idleMs: this.#now() - since, percent });
		}
		return undefined;
	}
}

const sameFile = (a: OmpFileIdentity, b: OmpFileIdentity): boolean =>
	a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

/** The mailbox deps the daemon's idle wiring adds (`OriginRouterDeps` passes it through to every mailbox). */
export interface IdleKeepDeps {
	idleKeep?: IdleKeepOptions;
}

/** The mailbox side of a router sweep (structural, so this module needs no mailbox import). */
export interface IdleSweepable {
	sweepIdle(ctx: IdleSweepContext): Promise<boolean>;
	idleCandidate(): number | undefined;
	stopForPressure(): Promise<boolean>;
}

/** What mailbox eviction reads (structural, so this module needs no mailbox import). */
export interface EvictableMailbox {
	readonly turnPending: boolean;
	readonly state: { readonly driverRunning: boolean };
}

/**
 * Drops mailboxes whose origin row is gone (the GC freed it: `REMOVE_IDLE` only deletes an origin with no waiting
 * inbound rows) and nothing runs; a later message recreates the mailbox. Returns how many were dropped.
 */
export function evictGoneMailboxes(
	mailboxes: Map<string, EvictableMailbox>,
	isGone: (originKey: string) => boolean,
): number {
	let dropped = 0;
	for (const [key, mailbox] of mailboxes) {
		if (mailbox.turnPending || mailbox.state.driverRunning || !isGone(key)) continue;
		mailboxes.delete(key);
		dropped++;
	}
	return dropped;
}

/**
 * One router idle sweep over `[originKey, mailbox]` pairs; returns how many stopped. Every mailbox first judges itself
 * (legacy time, high context, a changed omp executable), each caught alone so one failing `state()` never stops the
 * others. Then host pressure releases resting conversation children, longest rested first: while the host session
 * count is at the ceiling, one at a time until it falls below; else, only when nothing was stopped in this sweep, one
 * child for low memory (RSS shows late, so memory never frees more than one per sweep). A child with work left goes
 * only when no other is left to release, and never for `maxResident`, though it counts toward that cap.
 */
export async function sweepIdleMailboxes(
	mailboxes: ReadonlyArray<readonly [string, IdleSweepable]>,
	keep: IdleKeepOptions | undefined,
	log: Logger,
): Promise<number> {
	let identityRead = false;
	let identity: OmpFileIdentity | undefined;
	const readIdentity = (): OmpFileIdentity | undefined => {
		if (!identityRead) {
			identityRead = true;
			identity = keep?.ompIdentity?.();
		}
		return identity;
	};
	const failed = (origin: string) => (error: unknown) => {
		log.warn("idle_sweep_failed", { origin, error: String(error) });
		return false;
	};
	const judged = await Promise.all(
		mailboxes.map(([origin, mailbox]) => mailbox.sweepIdle({ ompIdentity: readIdentity }).catch(failed(origin))),
	);
	let stopped = judged.filter(Boolean).length;
	const hostPressure = keep?.hostPressure;
	const maxResident = keep?.maxResident;
	// Before any resting conversation: the child nobody talks to yet goes first, and the pressure below is read after it.
	const pressed = keep?.standby === undefined ? undefined : hostPressure?.();
	if (pressed?.sessionFull === true || pressed?.memoryLow === true) await keep?.standby?.release();
	else keep?.standby?.prepare();
	if (hostPressure === undefined && maxResident === undefined) return stopped;
	const resting = mailboxes
		.flatMap(([origin, mailbox]) => {
			const since = mailbox.idleCandidate();
			return since === undefined ? [] : [{ origin, mailbox, since }];
		})
		.sort((a, b) => a.since - b.since);
	if (resting.length === 0) return stopped;
	/** Still candidates after refusing `stopForPressure`: omp has work left in them. */
	const working: typeof resting = [];
	const releaseIdle = async (): Promise<boolean> => {
		for (let next = resting.shift(); next !== undefined; next = resting.shift()) {
			if (await next.mailbox.stopForPressure().catch(failed(next.origin))) return true;
			if (next.mailbox.idleCandidate() !== undefined) working.push(next);
		}
		return false;
	};
	const release = async (): Promise<boolean> => {
		if (await releaseIdle()) return true;
		for (let next = working.shift(); next !== undefined; next = working.shift())
			if (await next.mailbox.sweepIdle({ evenWithWork: true }).catch(failed(next.origin))) return true;
		return false;
	};
	while (maxResident !== undefined && resting.length + working.length > maxResident && (await releaseIdle())) {
		stopped += 1;
	}
	if (hostPressure === undefined || resting.length + working.length === 0) return stopped;
	let pressure = hostPressure();
	while (pressure.sessionFull === true && (await release())) {
		stopped += 1;
		pressure = hostPressure();
	}
	if (stopped === 0 && pressure.memoryLow === true && (await release())) stopped += 1;
	return stopped;
}
