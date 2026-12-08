import { statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { errorFields, errorText } from "../channel/text";
import type { MailboxClock } from "../core/types";
import type { Logger } from "../log";
import { protectedDirs } from "../safety/forbidden-paths";
import type { Store } from "../store/db";
import { scanModifiedSince, WATCH_RESTORE_MAX_ENTRIES } from "./fs-watch-restore";
import { type FsWatchTrigger, resolveWatchRoot, type WatchGuard } from "./fs-watch-spec";
import type { MonitorRow } from "./ledger";
import { ChangeBatch, fsWatchStarter, type WatchHandle, type WatchStarter } from "./watch-batch";

/** A monitor fires at most this many times per rolling hour; further changes are held and merged into one fire. */
export const WATCH_MAX_FIRES_PER_HOUR = 6;
/** Watches open at once, daemon-wide. */
export const WATCH_MAX_ACTIVE = 8;
/** Directories one root may hold (a recursive watch costs about one inotify watch each). */
export const WATCH_MAX_DIRS = 4000;
/** A failed watch is started again no earlier than this (monotonic). */
export const WATCH_RETRY_MS = 60_000;
/** A watch start (count + open + re-validate + restore scan) that takes longer than this fails instead of wedging. */
export const WATCH_START_TIMEOUT_MS = 30_000;
const HOUR_MS = 3_600_000;

export interface WatchDeps {
	/** The user's home: roots must live strictly under it. */
	userHome: string;
	/** Protected directories, recomputed on every call so a config reload is seen. */
	protectedPaths: () => readonly string[];
	/** Test seam: opens the recursive watch (default `fsWatchStarter`). */
	starter?: WatchStarter | undefined;
	/** Test seam: bounds the async #start section (default `WATCH_START_TIMEOUT_MS`). */
	startTimeoutMs?: number | undefined;
	/** Test seam: the restart mtime restore scan (default `scanModifiedSince`). */
	restoreScan?: typeof scanModifiedSince | undefined;
}

type WatchConfig = { homeDir: string; workspaceDir: string; hostTools?: { extraForbiddenPaths?: string[] } };

/** Watch bounds from the bot config; a getter follows a config that a reload replaces. */
export function watchDepsOf(config: WatchConfig | (() => WatchConfig), userHome = homedir()): WatchDeps {
	return {
		userHome,
		protectedPaths: () => {
			const { homeDir, workspaceDir, hostTools } = typeof config === "function" ? config() : config;
			return protectedDirs(homeDir, userHome, hostTools?.extraForbiddenPaths ?? [], workspaceDir);
		},
	};
}

/** The scheduler deps a `WatchSet` reads. */
interface WatchSetDeps {
	store: Store;
	clock: MailboxClock;
	/** Monotonic clock (ms); defaults to `performance.now()`. */
	monoNow?: (() => number) | undefined;
	log: Logger;
	homeDir: string;
	workspaceDir: string;
	/** Defaults to the user's home and the bot's protected paths. */
	watch?: WatchDeps | undefined;
}

interface Ctx extends WatchSetDeps {
	monoNow: () => number;
	watch: WatchDeps;
}

/** The counters a tick reports; a subset of the scheduler's `TickSummary`. */
interface WatchSummary {
	claimed: number;
	skippedOverlap: number;
	skippedCatchUp: number;
	skippedFrozen: number;
}

interface Entry {
	trigger: FsWatchTrigger;
	/** Bumped by every start and stop: a callback or start of an older generation is discarded. */
	gen: number;
	batch: ChangeBatch;
	handle?: WatchHandle | undefined;
	/** The handle of a start still in progress: closed if the start fails or times out before it is accepted. */
	startingHandle?: WatchHandle | undefined;
	/** Resolved root and its identity at start; a different one later means the directory was replaced. */
	root: string;
	dev: number;
	ino: number;
	/** Protected paths as of the last tick: a config reload reaches the event filter without a restart. */
	protected: readonly string[];
	starting: boolean;
	retryAt: number;
	lastError?: string | undefined;
	/** Monotonic times of the fires of the last hour. */
	fires: number[];
	/** The throttle of the current window was logged; only a recorded fire clears it, a skip does not. */
	throttled: boolean;
	lastSlot?: number | undefined;
	/** A payload taken from the batch whose claim was a `duplicate` or an overlap skip: tried again next tick. */
	held?: string | undefined;
	/** Whether the initial restart mtime restore scan has completed for this entry. */
	restored: boolean;
}

const within = (path: string, dir: string): boolean => path === dir || path.startsWith(dir + sep);

/**
 * Counts directories under `root` without following symlinks. Every directory counts, including `.git`,
 * `node_modules` and protected subtrees: the recursive watch opens a watch on those too, so skipping them
 * here would let the real inotify count run past the limit unchecked. The event filter still drops
 * changes under those paths; only the count changed.
 */
async function countDirs(root: string, limit: number): Promise<number> {
	let count = 0;
	for (const stack = [root]; stack.length > 0 && count <= limit; ) {
		const dir = stack.pop() as string;
		count += 1;
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => []); // vanished or unreadable: not counted
		for (const entry of entries) {
			if (entry.isDirectory()) stack.push(join(dir, entry.name));
		}
	}
	return count;
}

/**
 * The recursive directory watches of the `fswatch` monitors. The scheduler calls `tick` once per sweep with the enabled
 * rows: it reconciles watches with rows, restarts failed ones, and turns each quiet batch into one claimed slot.
 */
export class WatchSet {
	readonly #o: Ctx;
	readonly #track: (task: Promise<void>) => void;
	readonly #entries = new Map<string, Entry>();

	/** `track` registers an async start with the scheduler so its `idle()` waits for it. */
	constructor(deps: WatchSetDeps, track: (task: Promise<void>) => void) {
		this.#o = { ...deps, monoNow: deps.monoNow ?? (() => performance.now()), watch: deps.watch ?? watchDepsOf(deps) };
		this.#track = track;
	}

	/** Closes every watch; a late callback of a closed watch changes nothing. */
	close(): void {
		for (const entry of this.#entries.values()) this.#stop(entry);
		this.#entries.clear();
	}

	/** `rows`: the enabled monitors; `skip`: the freeze reason (a quiet batch is recorded as skipped, never replayed). */
	tick(rows: readonly MonitorRow[], skip: string | undefined, summary: WatchSummary): void {
		const live = new Map<string, FsWatchTrigger>();
		for (const row of rows) if (row.trigger.kind === "fswatch") live.set(row.id, row.trigger);
		for (const [id, entry] of this.#entries) {
			const trigger = live.get(id);
			if (trigger?.root !== entry.trigger.root || trigger.debounceMs !== entry.trigger.debounceMs)
				this.#drop(id, entry);
		}
		for (const row of rows) {
			const trigger = live.get(row.id);
			if (trigger === undefined) continue;
			try {
				this.#visit(row, trigger, skip, summary);
			} catch (error) {
				this.#o.log.error("monitor_tick_failed", { monitor: row.id, ...errorFields(error) });
			}
		}
	}

	#visit(row: MonitorRow, trigger: FsWatchTrigger, skip: string | undefined, summary: WatchSummary): void {
		let entry = this.#entries.get(row.id);
		if (entry === undefined) {
			const batch = new ChangeBatch({ debounceMs: trigger.debounceMs, monoNow: this.#o.monoNow });
			entry = {
				trigger,
				gen: 0,
				batch,
				root: "",
				dev: 0,
				ino: 0,
				protected: [],
				starting: false,
				retryAt: 0,
				fires: this.#seedFires(row.id),
				throttled: false,
				restored: false,
			};
			this.#entries.set(row.id, entry);
		}
		entry.protected = this.#o.watch.protectedPaths(); // per tick, never per fs event: each call resolves real paths
		if (entry.handle !== undefined) {
			const guardError = this.#rootGuardError(entry);
			if (guardError !== undefined) {
				this.#fail(row.id, entry, guardError);
				return;
			}
		}
		if (entry.handle !== undefined && !this.#intact(entry))
			this.#fail(row.id, entry, "watch root is gone or was replaced");
		if (entry.handle === undefined && !entry.starting && this.#o.monoNow() >= entry.retryAt)
			this.#start(row.id, entry, row.cursorAt);
		if (entry.handle !== undefined) this.#fire(row, entry, skip, summary);
	}

	/** Fires of the last hour, from the ledger: the cap must survive a daemon restart. Wall times become monotonic ones via the wall/mono offset, which is stable while both clocks run. */
	#seedFires(monitorId: string): number[] {
		const { store, clock, monoNow } = this.#o;
		const now = clock.now();
		return store.monitors.recentFireTimes(monitorId, now - HOUR_MS).map((at) => monoNow() - (now - at));
	}

	#intact(entry: Entry): boolean {
		try {
			const info = statSync(entry.root);
			return info.dev === entry.dev && info.ino === entry.ino;
		} catch {
			return false;
		}
	}

	/** The live guard for a root: rebuilt per call so a config reload is seen. */
	#guard(): WatchGuard {
		const { watch, homeDir, workspaceDir } = this.#o;
		return { userHome: watch.userHome, botHome: homeDir, workspaceDir, protectedPaths: watch.protectedPaths };
	}

	/** Re-checks a running root against the live guard: a root the guard now refuses stops the watch loudly. */
	#rootGuardError(entry: Entry): string | undefined {
		try {
			const root = resolveWatchRoot(entry.trigger.root, this.#guard());
			return root === entry.root ? undefined : "watch root is gone or was replaced";
		} catch (error) {
			return `watch root is no longer allowed: ${errorText(error)}`;
		}
	}

	#stop(entry: Entry): void {
		entry.gen += 1;
		entry.handle?.close();
		entry.startingHandle?.close();
		entry.handle = undefined;
		entry.startingHandle = undefined;
	}

	#drop(id: string, entry: Entry): void {
		this.#stop(entry);
		this.#entries.delete(id);
	}

	/** Stops the watch, records the error (logged once per distinct message) and backs off before the next start. */
	#fail(id: string, entry: Entry, message: string): void {
		this.#stop(entry);
		entry.starting = false; // a start that failed (or timed out) is no longer starting: the next tick may retry
		entry.restored = false; // the next start re-runs the restore scan for the dead window
		entry.retryAt = this.#o.monoNow() + WATCH_RETRY_MS;
		if (message !== entry.lastError) this.#o.log.warn("monitor_watch_error", { monitor: id, error: message });
		entry.lastError = message;
		// The ledger write must not throw out of the error path: #fail runs inside the tracked watch start, and a
		// rejection there is unhandled, which the daemon's fatal handler turns into a process exit (one failing
		// watch would take the daemon down). A store fault (SQLITE_BUSY past busy_timeout, SQLITE_FULL, a closed
		// DB) is logged and the 60 s retry above still stands.
		try {
			this.#o.store.monitors.recordCheckError(id, message);
		} catch (error) {
			this.#o.log.error("monitor_watch_store_failed", { monitor: id, ...errorFields(error) });
		}
	}

	#start(id: string, entry: Entry, cursorAt: number): void {
		const { watch, store } = this.#o;
		const active = [...this.#entries.values()].filter((e) => e.handle !== undefined || e.starting).length;
		if (active >= WATCH_MAX_ACTIVE) {
			this.#fail(id, entry, `too many active watches (max ${WATCH_MAX_ACTIVE})`);
			return;
		}
		entry.gen += 1;
		const gen = entry.gen;
		const current = () => this.#entries.get(id) === entry && entry.gen === gen;
		entry.starting = true;
		const work = (async () => {
			let handle: WatchHandle | undefined;
			try {
				const root = resolveWatchRoot(entry.trigger.root, this.#guard());
				const before = statSync(root); // identity at validation time, before the slow count
				if ((await countDirs(root, WATCH_MAX_DIRS)) > WATCH_MAX_DIRS)
					throw new Error(`watch root has more than ${WATCH_MAX_DIRS} directories`);
				if (!current()) return;
				const onChange = (rel: string) => {
					if (current() && !entry.protected.some((p) => within(join(root, rel), p))) entry.batch.add(rel);
				};
				const onError = (error: unknown) => {
					if (current()) this.#fail(id, entry, `watch error: ${errorText(error)}`);
				};
				handle = (watch.starter ?? fsWatchStarter)(root, onChange, onError);
				entry.startingHandle = handle;
				// The root may have been swapped while starting: re-validate before accepting the handle.
				const rootNow = resolveWatchRoot(entry.trigger.root, this.#guard());
				const info = await stat(rootNow);
				if (!current()) return handle.close(); // closed, edited or failed while starting: discard the result
				if (rootNow !== root || info.dev !== before.dev || info.ino !== before.ino) {
					handle.close();
					throw new Error("watch root changed while starting");
				}
				let restoredCapped = false;
				if (!entry.restored) {
					// The greatest slot, not the whole slot history: slot rows are never pruned, so
					// reading them all on every (re)start grows with the monitor's age for one value.
					const since = Math.max(cursorAt, store.monitors.maxSlotAt(id));
					const restored = await (watch.restoreScan ?? scanModifiedSince)(root, since, watch.protectedPaths());
					if (!current()) return handle.close();
					for (const rel of restored.paths) entry.batch.add(rel);
					if (restored.capped) {
						// Mark the cap even with no paths: the batch then fires the cap note on its own
						// so the owner sees the scan was partial instead of hearing nothing at all.
						entry.batch.markRestoreCapped();
						if (restored.paths.length === 0)
							this.#o.log.warn("monitor_watch_restore_capped", { monitor: id, limit: WATCH_RESTORE_MAX_ENTRIES });
					}
					// A capped scan leaves `restored` unset: the next (re)start scans again, so a tree
					// that shrank below the cap is fully restored then. One scan per start, as a failed
					// first start already re-scans on retry — no re-scan loop within a run.
					restoredCapped = restored.capped;
				}
				if (!current()) return handle.close();
				Object.assign(entry, {
					handle,
					root,
					dev: info.dev,
					ino: info.ino,
					lastError: undefined,
					restored: !restoredCapped,
					startingHandle: undefined,
				});
				store.monitors.clearCheckError(id);
			} catch (error) {
				handle?.close();
				if (current()) this.#fail(id, entry, `watch start failed: ${errorText(error)}`);
			} finally {
				// Only this generation clears `starting`: a timed-out start's late completion must not clear the
				// flag of a retry that has since begun (the #fail path already cleared it for this generation).
				if (current()) entry.starting = false;
			}
		})();
		this.#track(this.#startTimed(id, entry, current, work, watch.startTimeoutMs ?? WATCH_START_TIMEOUT_MS));
	}

	/**
	 * Races the async start against a timeout: a hung count/stat/restore scan takes the #fail path (60 s retry +
	 * streak) instead of wedging the entry with `starting` set forever. The timed-out work keeps running in the
	 * background, but its generation checks discard the late result.
	 */
	async #startTimed(
		id: string,
		entry: Entry,
		current: () => boolean,
		work: Promise<void>,
		timeoutMs: number,
	): Promise<void> {
		const timeout = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => timeout.resolve(true), timeoutMs);
		const timedOut = await Promise.race([work.then(() => false), timeout.promise]);
		clearTimeout(timer);
		if (timedOut && current()) this.#fail(id, entry, `watch start timed out after ${timeoutMs} ms`);
	}

	/** One quiet batch becomes one claimed slot: skipped while frozen or unroutable, held while over the hourly cap. */
	#fire(row: MonitorRow, entry: Entry, skip: string | undefined, summary: WatchSummary): void {
		const { store, clock, log, monoNow } = this.#o;
		if (entry.held === undefined && !entry.batch.ready()) return;
		const routable = (row.channel ?? store.ownerHome()?.conversationId) !== undefined;
		const reason = skip ?? (routable ? undefined : "unroutable");
		const mono = monoNow();
		entry.fires = entry.fires.filter((at) => mono - at < HOUR_MS);
		if (reason === undefined && entry.fires.length >= WATCH_MAX_FIRES_PER_HOUR) {
			if (!entry.throttled) log.warn("monitor_watch_throttled", { monitor: row.id, held: entry.batch.size });
			entry.throttled = true;
			return;
		}
		entry.held ??= entry.batch.take();
		entry.lastSlot ??= store.monitors.maxSlotAt(row.id);
		entry.lastSlot = Math.max(clock.now(), entry.lastSlot + 1);
		const slotAt = entry.lastSlot;
		const payload = entry.held;
		const claim = store.monitors.claimSlot({ monitorId: row.id, slotAt, payload, forceSkipReason: reason });
		if (claim.status === "duplicate") return; // the payload stays held for the next tick
		if (claim.status === "skipped_overlap" && reason === undefined) {
			// An overlap skip is not a fire: the held payload stays for the next tick (like a duplicate) and the
			// hourly cap is not spent. The payload string itself is retried verbatim, so no raw-path bookkeeping
			// is needed. A forced skip (frozen/unroutable) still drops the payload below.
			summary.skippedOverlap += 1;
			return;
		}
		entry.held = undefined;
		if (claim.status === "disabled" || claim.status === "missing") {
			this.#drop(row.id, entry);
			return;
		}
		if (claim.status === "admitted") {
			entry.fires.push(mono);
			entry.throttled = false; // only a recorded fire ends a throttle window: a frozen or unroutable skip does not
		}
		if (claim.status === "admitted") summary.claimed += 1;
		else if (skip !== undefined) summary.skippedFrozen += 1;
		else summary[reason === undefined ? "skippedOverlap" : "skippedCatchUp"] += 1;
	}
}
