import { join } from "node:path";
import { errorFields, errorText, oneLine } from "../channel/text";
import { sessionToResume } from "../core/mailbox-types";
import { TOP_LEVEL_TS, threadRefOf } from "../core/normalize";
import { sessionDirFor } from "../core/origin";
import { monitorOrigin } from "../core/origin-prefixes";
import { proveToolFreeFailure, readSessionEntriesSince } from "../core/tool-free-recovery";
import { type MailboxClock, promptTextOf } from "../core/types";
import { countFiresBetween, firesBetween } from "../cron";
import type { Logger } from "../log";
import { FreezeLiftClock, type FreezeState, readUnfrozenAt, readUnfrozenFrom } from "../ops/freeze";
import { JumpGuardedClock } from "../ops/heartbeat-clock";
import type { Store } from "../store/db";
import type { InboundRow } from "../store/db-rows";
import { commandFailure } from "./command-failure";
import { DISABLED_MARK, type MonitorEventRow, type MonitorRow, toMonitor } from "./ledger";
import { buildMonitorPrompt, buildProcedureBlocks } from "./procedure-blocks";
import { runScript, type ScriptTimers } from "./script";
import { freshEpochIfIdle, SessionRoller } from "./session-roll";
import { parseAt, SCRIPT_TIMEOUT_MS } from "./spec";

/** A restart replays at most this many due cron slots (the newest) ... */
export const CATCHUP_MAX_SLOTS = 24;
/** ... and only those younger than this. Everything else is recorded as skipped. */
export const CATCHUP_MAX_AGE_MS = 24 * 60 * 60_000;
/** Bounds the work of recording skipped slots after a very long outage. */
const MAX_OLD_SKIPPED_RECORDED = 1000;
const MAX_RECENT_SLOTS = 2000;
/** Skipped slots recorded per monitor per tick: the rest carries over to the next tick (one transaction each). */
export const MAX_SKIPPED_RECORDED_PER_TICK = 256;
/** At most this many monitor turns run at once; further heads wait for the next tick. */
const MAX_MONITOR_TURNS = 4;
const MAX_MONITOR_SCRIPTS = MAX_MONITOR_TURNS, // script checks share the turn cap's count
	MAX_MONITOR_VERBATIM = MAX_MONITOR_TURNS; // verbatim settlements share the turn cap's count

export interface MonitorSchedulerDeps {
	store: Store;
	/** The scheduler records a prompt itself; its origin's mailbox sends the recorded `pending` rows. */
	router: {
		mailbox(originKey: string): { resumePending(): Promise<void> };
		/** Bumps the origin's session epoch when no turn runs; false keeps the current session (see `OriginRouter`). */
		newEpochIfIdle(originKey: string): Promise<boolean>;
	};
	clock: MailboxClock;
	/** Monotonic clock (ms) for the freeze-lift grace age; defaults to `performance.now()`. */
	monoNow?: (() => number) | undefined;
	log: Logger;
	/** `<home>/scripts`. */
	scriptsRoot: string;
	/** cwd of script checks. */
	workspaceDir: string;
	/** The bot home, handed to scripts as `JABBU_HOME`. */
	homeDir: string;
	/**
	 * Freeze switch (`<home>/FROZEN`). While it returns a state no monitor fires: due slots are recorded as skipped
	 * events with reason `frozen` (so unfreezing never replays a burst), queued events are skipped, script checks
	 * do not run, and a due one-shot `at` monitor is held (not claimed, still enabled) so it fires once after unfreeze.
	 */
	frozen?: (() => FreezeState | undefined) | undefined;
	/** Timers of every script and command run (`runScript`'s seam); real timers when absent. */
	scriptTimers?: ScriptTimers | undefined;
	/** True while the daemon drains for a restart: nothing is dispatched or skipped and the button starts nothing. */
	draining?: (() => boolean) | undefined;
}
/** What a click on the 새로고침 button came to. `started`: a manual event is queued (its answer follows as the monitor's post). */
export type RefreshOutcome =
	| { kind: "started" }
	| { kind: "unavailable" }
	| { kind: "disabled" }
	| { kind: "restarting" }
	| { kind: "busy" }
	| { kind: "retrying" }
	| { kind: "frozen" }
	| { kind: "suppressed" }
	| { kind: "changed" }
	| { kind: "unmet"; exitCode: number }
	| { kind: "check_failed"; reason: string };

export interface TickSummary {
	claimed: number;
	skippedOverlap: number;
	skippedCatchUp: number;
	/** Fires recorded as skipped (`frozen`) instead of claimed while the freeze switch is on. */
	skippedFrozen: number;
	dispatched: number;
}

/** Reason prefix of events a frozen tick records instead of firing. */
const FROZEN_SKIP = "frozen";

/**
 * Drives monitors from the daemon sweep: claims due slots once, runs script checks, dispatches each admitted event to
 * `monitor/<id>` through the router, and reconciles deliveries; an idle origin starts a fresh session per fire.
 */
export class MonitorScheduler {
	readonly #deps: MonitorSchedulerDeps;
	#tickTail: Promise<unknown> = Promise.resolve();
	readonly #background = new Set<Promise<void>>();
	readonly #scriptsRunning = new Set<string>();
	readonly #unroutableWarned = new Set<number>(); // events held for lack of an owner home, warned once each
	readonly #unroutableSkippedWarned = new Set<string>(); // monitors warned about skipping slots while unroutable
	readonly #heldAt = new Set<string>(); // due `at` monitors already logged as held during the current freeze
	/** Monotonic clock for the freeze-lift grace age (r50 F6); observes the frozen→unfrozen transition. */
	readonly #liftClock: FreezeLiftClock;
	readonly #commands = new Set<AbortController>(); // aborts of the cron commands running now; `stop()` fires them all
	#guard = new JumpGuardedClock(); // time really passed since a check, for the script interval gate (r50 F3a)
	#stopping = false; // set by `stop()`: no new cron command starts, so the daemon's shutdown never waits for one
	readonly #rolls = new SessionRoller(); // idle-fenced rolls for oversized / failure-streaked sessions (session-roll)

	constructor(deps: MonitorSchedulerDeps) {
		this.#deps = deps;
		this.#liftClock = new FreezeLiftClock(deps.monoNow);
	}

	/**
	 * Daemon shutdown: starts no further cron command and kills the running ones.
	 * Their events stay `dispatched`, so the next process's `start()` runs them again.
	 */
	stop(): void {
		this.#stopping = true;
		for (const command of this.#commands) command.abort();
	}

	/** Startup: events whose prompt never reached the ledger (or whose command was cut off) are admitted again; a dispatched event whose inbound row parked `uncertain` or was `discarded` is failed instead — the row is never re-sent and no notice exists for monitor origins, so leaving it would head-block its monitor (and one dispatch slot) forever. */
	start(): number {
		this.#stopping = false;
		const requeued = this.#deps.store.monitors.reconcileDispatched();
		if (requeued > 0) this.#deps.log.info("monitor_requeued", { count: requeued });
		this.#discardDisabledPrompts();
		this.#failInterruptedDispatches();
		return requeued;
	}

	/** Unsent prompts of turned-off monitors that older builds left pending are discarded before the daemon re-sends. */
	#discardDisabledPrompts(): void {
		const { store } = this.#deps;
		for (const event of store.monitors.listEvents({ stage: "dispatched" })) {
			if (event.error !== DISABLED_MARK || event.inboundId === null) continue;
			if (store.getInbound(event.inboundId)?.state !== "pending") continue;
			store.discard(event.inboundId);
			store.monitors.skipDisabledDispatch(event.eventId);
		}
	}

	/** Fails every dispatched event whose inbound row is `uncertain` or `discarded`; shared by `start()` and each dispatch pass, so a runtime transition never leaves its monitor head-blocked. An `uncertain` one is retried only when its turn is proven tool-free. */
	#failInterruptedDispatches(): void {
		const { store } = this.#deps;
		for (const event of store.monitors.listEvents({ stage: "dispatched" })) {
			const row = store.getInbound(event.inboundId ?? "");
			if (row?.state !== "uncertain" && row?.state !== "discarded") continue;
			// A discarded prompt was never sent or was closed as tool-free; an uncertain one may have run tools.
			const options = row.state === "uncertain" && !this.#provenToolFree(row) ? { toolsMayHaveRun: true } : {};
			store.failMonitorEvent(event.eventId, "[turn failed] send_interrupted", options);
		}
	}

	/** Whether the session record shows this row's turn ended in failure without a tool call. The mailbox stops the child before it parks a timed-out prompt, so nothing adds to that record. */
	#provenToolFree(row: InboundRow): boolean {
		try {
			const origin = this.#deps.store.getOrigin(row.originKey);
			const file = origin === undefined ? undefined : sessionToResume(origin);
			const entries = file === undefined ? undefined : readSessionEntriesSince(file, row.entryCursor);
			return entries !== undefined && proveToolFreeFailure(entries, promptTextOf(row.textRef)) !== undefined;
		} catch (error) {
			this.#deps.log.warn("monitor_tool_free_probe_failed", { id: row.platformMessageId, ...errorFields(error) });
			return false;
		}
	}

	/** Routes the ready events without waiting for the next sweep; a failure is logged, never thrown. */
	kick(): number {
		try {
			return this.#dispatchReady();
		} catch (error) {
			this.#deps.log.error("monitor_kick_failed", { ...errorFields(error) });
			return 0;
		}
	}

	/**
	 * The 새로고침 button: fires `monitorId` by hand with `JABBU_MONITOR_REFRESH=1` — the manual event `monitors test`
	 * makes, so overlap, edge and `suppressUnchanged` never hold it back. A script trigger runs its check here and applies
	 * it with `recordManualCheck`, as `monitors test` does; a cron command runs at dispatch, told by the event's `refresh`.
	 * Refused while the monitor still owes an event or its check runs (the owner is told it is already running).
	 */
	async refresh(monitorId: string): Promise<RefreshOutcome> {
		const { store, log } = this.#deps;
		const monitor = store.monitors.getMonitor(monitorId);
		if (monitor === undefined || !monitor.refreshButton || monitor.trigger.kind === "unsupported")
			return { kind: "unavailable" };
		if (this.#stopping || this.#deps.draining?.() === true) return { kind: "restarting" };
		if (!monitor.enabled) return { kind: "disabled" };
		if (this.#deps.frozen?.() !== undefined) return { kind: "frozen" };
		const owedHead = store.monitors.owedHeadStage(monitor.id);
		if (owedHead === "failed") return { kind: "retrying" };
		if (this.#scriptsRunning.has(monitor.id) || owedHead !== undefined) return { kind: "busy" };
		let event: MonitorEventRow;
		if (monitor.trigger.kind === "script") {
			this.#scriptsRunning.add(monitor.id);
			const controller = new AbortController();
			this.#commands.add(controller);
			try {
				const result = await runScript(monitor.trigger.command, {
					scriptsRoot: this.#deps.scriptsRoot,
					cwd: this.#deps.workspaceDir,
					monitorId: monitor.id,
					refresh: true,
					homeDir: this.#deps.homeDir,
					signal: controller.signal,
					timers: this.#deps.scriptTimers,
				});
				// Cut off by shutdown: the owner clicks again once the daemon is back; nothing to log or report as a failure.
				if (result.aborted === true || this.#stopping) return { kind: "restarting" };
				// Frozen while it ran: its event would be skipped unseen, so nothing is recorded and the edge stays armed.
				if (this.#deps.frozen?.() !== undefined) return { kind: "frozen" };
				// A clean non-zero exit is the check saying "condition not met" (as in `#kickScript`), not a failure.
				const unmet = !result.fired && result.exitCode !== null && !result.timedOut && result.error === undefined;
				if (!result.fired && !unmet) {
					const reason = result.error ?? (result.timedOut ? "timed out" : "killed before exiting");
					log.warn("monitor_refresh_check_failed", { monitor: monitor.id, reason });
					return { kind: "check_failed", reason };
				}
				// `refreshButton` is verbatim only, and an empty verbatim payload is never posted.
				const empty = result.stdout.trim() === "" ? "empty" : undefined;
				const recorded = store.monitors.recordManualCheck({
					ran: monitor,
					outcome: unmet ? "unmet" : "met",
					payload: result.stdout,
					hash: result.outputHash,
					refresh: true,
					unseen: result.wakeOff ? "wake_gate" : empty,
				});
				if (recorded.status === "changed") {
					const current = store.monitors.getMonitor(monitor.id);
					log.info("monitor_refresh_dropped", { monitor: monitor.id });
					if (current === undefined) return { kind: "unavailable" };
					return { kind: current.enabled ? "changed" : "disabled" };
				}
				if (unmet) return { kind: "unmet", exitCode: result.exitCode as number };
				if (recorded.status === "quiet") return { kind: "suppressed" };
				event = recorded.event;
			} finally {
				this.#commands.delete(controller);
				this.#scriptsRunning.delete(monitor.id);
			}
		} else event = store.monitors.admitManual(monitor.id, undefined, { refresh: true });
		log.info("monitor_refresh", { monitor: monitor.id, event: event.eventId });
		this.kick();
		return { kind: "started" };
	}

	tick(): Promise<TickSummary> {
		const run = this.#tickTail.then(() => this.#tick());
		this.#tickTail = run.catch(() => undefined);
		return run;
	}

	/** Resolves when no script check or dispatch started by earlier ticks is still running. */
	async idle(): Promise<void> {
		while (this.#background.size > 0) await Promise.allSettled([...this.#background]);
	}

	#track(task: Promise<void>): void {
		// Defence in depth: a tracked task that rejects anyway is logged here, never an unhandled rejection.
		const tracked = task
			.finally(() => this.#background.delete(tracked))
			.catch((error: unknown) => {
				this.#deps.log.error("monitor_tracked_failed", { ...errorFields(error) });
			});
		this.#background.add(tracked);
	}

	async #tick(): Promise<TickSummary> {
		const { store, clock } = this.#deps;
		const now = clock.now();
		const summary: TickSummary = { claimed: 0, skippedOverlap: 0, skippedCatchUp: 0, skippedFrozen: 0, dispatched: 0 };
		// The freeze records skipped events and never replays them: `frozen` when the switch is on, else nothing holds.
		const skip = this.#deps.frozen?.() === undefined ? undefined : FROZEN_SKIP;
		this.#liftClock.observe(skip === FROZEN_SKIP);
		const rawMonitors = store.monitors.listMonitorRows();
		if (rawMonitors.length === 0) {
			// The events table has a cascading FK to monitors: a home with no monitors has no events to reconcile or dispatch.
			if (skip !== FROZEN_SKIP) this.#heldAt.clear();
			return summary;
		}
		store.monitors.reconcileDeliveries((eventId) => store.failMonitorEvent(eventId, "delivery_expired"));
		const monitors: MonitorRow[] = []; // parsed rows only: a corrupt row never reaches the sweep below
		for (const raw of rawMonitors) {
			if (raw.enabled !== 1) continue;
			try {
				const monitor = toMonitor(raw); // a corrupt row fails here: logged below, the rest still tick
				monitors.push(monitor);
				if (monitor.trigger.kind === "cron") this.#claimCron(monitor, monitor.trigger, now, summary, skip);
				else if (monitor.trigger.kind === "at") this.#claimAt(monitor, monitor.trigger.at, now, summary, skip);
				else if (monitor.trigger.kind === "script" && skip === undefined)
					this.#kickScript(monitor, monitor.trigger, now);
				// A row of a no longer supported kind (`unsupported`) never fires.
			} catch (error) {
				this.#deps.log.error("monitor_tick_failed", { monitor: raw.id, ...errorFields(error) });
			}
		}
		if (skip !== FROZEN_SKIP) this.#heldAt.clear(); // held one-shots are consumed by the first unfrozen pass (#claimAt)
		summary.dispatched = this.#dispatchReady();
		await this.#rolls.sweep(monitors, this.#deps);
		return summary;
	}

	/** Claims one slot and counts it in the summary; a claim made while held counts as held back, not claimed. */
	#claim(monitor: MonitorRow, slotAt: number, summary: TickSummary, skip: string | undefined, holdOnOverlap = false) {
		const { monitors } = this.#deps.store;
		const claim = monitors.claimSlot({ monitorId: monitor.id, slotAt, forceSkipReason: skip, holdOnOverlap });
		if (claim.status === "held") summary.skippedOverlap += 1;
		else if (claim.status === "skipped_overlap") summary[skip === undefined ? "skippedOverlap" : "skippedFrozen"] += 1;
		else if (skip === undefined && claim.status === "admitted") summary.claimed += 1;
		return claim.status;
	}

	#claimCron(
		monitor: MonitorRow,
		trigger: { schedule: string; timezone: string },
		now: number,
		summary: TickSummary,
		skip: string | undefined,
	): void {
		const { store, log } = this.#deps;
		const cron = store.monitors.cron(trigger.schedule);
		const windowStart = now - CATCHUP_MAX_AGE_MS;
		// Drain resume state: each section resumes from its own recorded watermark, not a global count (r72 F2).
		const { limitMark, ageCount, already } = store.monitors.skippedResume(monitor.id, monitor.cursorAt);
		const tooOld = firesBetween(cron, trigger.timezone, monitor.cursorAt, windowStart - 1, MAX_OLD_SKIPPED_RECORDED);
		// Count beyond the 1000-row cap only on the first sighting; drain ticks report nothing new.
		let tooOldCount = tooOld.length;
		if (already === 0 && tooOld.length >= MAX_OLD_SKIPPED_RECORDED)
			tooOldCount += countFiresBetween(cron, trigger.timezone, tooOld.at(-1) ?? monitor.cursorAt, windowStart - 1);
		const from = Math.max(monitor.cursorAt, windowStart - 1);
		const recent = firesBetween(cron, trigger.timezone, from, now, MAX_RECENT_SLOTS);
		const run = recent.slice(-CATCHUP_MAX_SLOTS);
		const overLimit = recent.slice(0, recent.length - run.length);
		// No channel and no owner home yet: claiming would queue an event behind a head that can never dispatch, so a
		// recurring monitor grows an admitted backlog that replays every stale fire once the owner writes. Skip the
		// slots instead; the next slot fires once routable. One-shot `at` monitors still wait (AC-A3).
		const unroutable = skip === undefined && (monitor.channel ?? store.ownerHome()?.conversationId) === undefined;
		// Skipped slots are recorded in one transaction, capped per tick: a long outage's backlog drains over the
		// following ticks. The over-limit section drains first (its rows leave the rebuilt list as `windowStart`
		// slides); each section resumes from its own recorded watermark (r72 F2). The cursor stays at the outage's start.
		const limitOwed = overLimit.filter((slotAt) => slotAt > limitMark);
		const skippedSlots: Array<{ slotAt: number; reason: string }> = [];
		for (const slotAt of limitOwed) skippedSlots.push({ slotAt, reason: "catchup_limit" });
		for (const slotAt of tooOld.slice(ageCount)) skippedSlots.push({ slotAt, reason: "catchup_age" });
		if (unroutable) for (const slotAt of run) skippedSlots.push({ slotAt, reason: "unroutable" });
		const recorded = skippedSlots.slice(0, MAX_SKIPPED_RECORDED_PER_TICK);
		const carried = skippedSlots.slice(MAX_SKIPPED_RECORDED_PER_TICK);
		if (recorded.length > 0) store.monitors.recordSkippedSlots(monitor.id, recorded);
		for (const slot of run) if (!unroutable) this.#claim(monitor, slot, summary, skip);
		// A span with no slot needs no cursor move: the next fire after the old cursor and after `now` is the same.
		// Only a finished drain moves the cursor to `now`; until then it stays at the outage's start.
		if (tooOld.length + recent.length > 0 && carried.length === 0)
			store.monitors.setCursor(monitor.id, now, monitor.cursorAt);
		const skipped = already > 0 ? 0 : tooOldCount + overLimit.length + (unroutable ? run.length : 0);
		summary.skippedCatchUp += skipped;
		if (!unroutable && skipped > 0)
			log.warn("monitor_slots_skipped", { monitor: monitor.id, count: skipped, replayed: run.length });
		if (unroutable && run.length > 0 && !this.#unroutableSkippedWarned.has(monitor.id)) {
			this.#unroutableSkippedWarned.add(monitor.id);
			log.warn("monitor_slots_skipped", { monitor: monitor.id, count: run.length, replayed: 0, reason: "unroutable" });
		} else if (!unroutable) this.#unroutableSkippedWarned.delete(monitor.id);
	}

	#claimAt(monitor: MonitorRow, at: string, now: number, summary: TickSummary, skip: string | undefined): void {
		const { store, log } = this.#deps;
		// A stored `at` is always a UTC ISO string (`…Z`), so the fallback zone is never consulted.
		const slotAt = parseAt(at, "UTC");
		if (slotAt > now) return;
		if (skip === FROZEN_SKIP) {
			// Not claimed and not disabled, however old: the freeze delayed it, so it is held to fire once after unfreeze.
			summary.skippedFrozen += 1;
			if (!this.#heldAt.has(monitor.id)) log.info("monitor_at_held_frozen", { monitor: monitor.id });
			this.#heldAt.add(monitor.id);
			return;
		}
		// A freeze lifted while the daemon was down leaves no in-memory hold; the lift stamp is the durable evidence. A
		// slot due during the freeze came due at the lift, so the catch-up age runs from there (a day at most). A slot
		// stale from before the freeze was never held by it, so the grace also needs the freeze's start stamp.
		// A one-shot held by its own queue has its cursor parked on the slot (below): it waited, so it is never stale.
		const waited = monitor.cursorAt === slotAt;
		const stale = now - slotAt > CATCHUP_MAX_AGE_MS && !waited && !this.#heldAt.has(monitor.id);
		const unfrozenAt = stale ? readUnfrozenAt(this.#deps.homeDir) : undefined;
		const frozenSince = unfrozenAt === undefined ? undefined : readUnfrozenFrom(this.#deps.homeDir);
		const liftIsRecent = this.#liftClock.ageMs(unfrozenAt, now) <= CATCHUP_MAX_AGE_MS;
		const grace = liftIsRecent && unfrozenAt !== undefined && slotAt <= unfrozenAt && monitor.createdAt <= unfrozenAt;
		if (stale && (!grace || frozenSince === undefined || slotAt < frozenSince)) {
			store.monitors.recordSkippedSlot(monitor.id, slotAt, "catchup_age");
			summary.skippedCatchUp += 1;
			log.warn("monitor_slots_skipped", { monitor: monitor.id, count: 1, replayed: 0 });
		} else {
			const status = this.#claim(monitor, slotAt, summary, skip, true);
			if (status === "held") {
				// Held like the frozen one-shot: an owed predecessor (`skip`) or a full backlog (`queue`) would consume the slot as
				// skipped, and disabling would lose the only fire. An `at` monitor has no other use for its cursor, so parking it
				// on the slot is the wait's durable evidence: it outlives a restart, and a new time or re-enable resets it.
				if (!waited) {
					store.monitors.setCursor(monitor.id, slotAt, monitor.cursorAt);
					log.info("monitor_at_held_backlog", { monitor: monitor.id });
				}
				return;
			}
			if (status === "duplicate") log.info("monitor_at_already_fired", { monitor: monitor.id });
		}
		// One-shot: done whether it ran or was too late.
		store.monitors.setEnabled(monitor.id, false);
	}

	#kickScript(monitor: MonitorRow, trigger: { command: string[]; intervalMs: number }, now: number): void {
		const { elapsed } = this.#guard.guard(now, this.#deps.clock);
		if (this.#scriptsRunning.has(monitor.id) || this.#stopping) return;
		if (elapsed.since(monitor.cursorAt) < trigger.intervalMs) return; // judged in time that really passed (r50 F3a)
		if (this.#scriptsRunning.size >= MAX_MONITOR_SCRIPTS) return; // global cap: the due check waits for the next tick
		const { store, log } = this.#deps;
		// The cursor moves before the run, so a crash mid-check never causes an immediate rerun.
		store.monitors.setCursor(monitor.id, now, monitor.cursorAt);
		this.#scriptsRunning.add(monitor.id);
		const controller = new AbortController();
		this.#commands.add(controller);
		this.#track(
			(async () => {
				try {
					const result = await runScript(trigger.command, {
						scriptsRoot: this.#deps.scriptsRoot,
						cwd: this.#deps.workspaceDir,
						monitorId: monitor.id,
						homeDir: this.#deps.homeDir,
						signal: controller.signal,
						timers: this.#deps.scriptTimers,
					});
					// Killed by shutdown (ours, or a signal to the whole unit): no claim — the next tick re-runs the check.
					// The cursor moved before the run, so it is restored here (CAS on this run's start time), else the
					// interval gate would refuse the re-run for a full interval. A crash mid-check never reaches this line.
					if (result.aborted === true || this.#stopping) {
						store.monitors.setCursor(monitor.id, monitor.cursorAt, now);
						log.info("monitor_script_aborted", { monitor: monitor.id, exit: result.exitCode });
						return;
					}
					let outcome: "met" | "unmet" | "error" = "error";
					if (result.fired) outcome = "met";
					else if (result.exitCode !== null && !result.timedOut && result.error === undefined) outcome = "unmet";
					const suppressReason = result.fired && result.wakeOff ? "wake_gate" : undefined;
					const checkError = result.error ?? (result.timedOut ? "timed out" : "killed before exiting");
					const claim = store.monitors.recordScriptCheck({
						monitorId: monitor.id,
						ranTrigger: monitor.trigger,
						outcome,
						...(outcome === "error" ? { error: checkError } : {}),
						slotAt: now,
						payload: result.stdout,
						...(result.fired ? { hash: result.outputHash } : {}),
						...(suppressReason === undefined ? {} : { suppressReason }),
						noOwnerHome: store.ownerHome() === undefined,
					});
					const unroutable = claim?.status === "unroutable";
					if (!unroutable && claim !== undefined) this.#unroutableSkippedWarned.delete(monitor.id);
					else if (unroutable && !this.#unroutableSkippedWarned.has(monitor.id)) {
						this.#unroutableSkippedWarned.add(monitor.id);
						log.warn("monitor_slots_skipped", { monitor: monitor.id, count: 1, replayed: 0, reason: "unroutable" });
					}
					// An unchanged, quiet check is the steady state, not logged. A met check counts as fired only when it
					// claimed an event; `lastScriptState` is the tick-time snapshot (the claim above already moved it).
					const logIt =
						(result.fired && claim !== undefined && !unroutable) ||
						outcome !== monitor.lastScriptState ||
						result.timedOut ||
						result.error !== undefined ||
						result.stderr !== "";
					if (logIt)
						log.info("monitor_script", {
							monitor: monitor.id,
							fired: result.fired,
							exit: result.exitCode,
							timed_out: result.timedOut,
							...(result.error === undefined ? {} : { error: result.error }),
							...(result.stderr === "" ? {} : { tail: result.stderr }),
						});
					if (suppressReason !== undefined && claim !== undefined)
						log.info("monitor_suppressed", { monitor: monitor.id, reason: suppressReason });
					if (claim) this.#dispatchReady();
				} catch (error) {
					log.error("monitor_script_failed", { monitor: monitor.id, ...errorFields(error) });
				} finally {
					this.#commands.delete(controller);
					this.#scriptsRunning.delete(monitor.id);
				}
			})(),
		);
	}

	/**
	 * Marks and routes the next free event of every monitor (synchronous marking, so ticks never double-dispatch);
	 * a verbatim event settles here and frees the next, so the pass repeats; one failure does not hold back the rest.
	 */
	#dispatchReady(): number {
		// Stopping: a tick may still claim (the event stays admitted for the next boot), but nothing is marked dispatched
		// or routed once shutdown has begun, else `idle()` is defeated by a turn that never runs and the owner sees a
		// `monitor_dispatch` for a fire that never ran. Draining: what waits runs after the restart.
		if (this.#stopping || this.#deps.draining?.() === true) return 0;
		let dispatched = 0;
		for (let pass = this.#dispatchPass(0); ; pass = this.#dispatchPass(pass.verbatimSettled)) {
			dispatched += pass.dispatched;
			if (!pass.settledVerbatim) return dispatched;
		}
	}

	#dispatchPass(verbatimSettled: number): { dispatched: number; settledVerbatim: boolean; verbatimSettled: number } {
		const { store, router, clock, log } = this.#deps;
		let dispatched = 0,
			settledVerbatim = false;
		// Warn-once entries for settled events would stay forever; a still-owing event keeps its entry.
		for (const eventId of [...this.#unroutableWarned])
			if (!["admitted", "dispatched", "failed"].includes(store.monitors.getEvent(eventId)?.stage ?? ""))
				this.#unroutableWarned.delete(eventId);
		const skip = this.#deps.frozen?.() === undefined ? undefined : FROZEN_SKIP;
		this.#failInterruptedDispatches();
		for (const event of store.monitors.dispatchable(clock.now())) {
			const monitor = store.monitors.getMonitor(event.monitorId);
			if (!monitor) continue;
			try {
				if (monitor.trigger.kind === "unsupported") {
					// A removed trigger kind (watcher/webhook) never fires: a leftover event is settled, not routed.
					if (store.monitors.skipEvent(event.eventId, "unsupported_trigger")) {
						log.info("monitor_unsupported_skip", { monitor: monitor.id, event: event.eventId });
						settledVerbatim = true;
					}
					continue;
				}
				if (skip !== undefined) {
					// Held back for good: an event kept queued would fire as a burst the moment the hold is lifted.
					if (store.monitors.skipEvent(event.eventId, skip)) {
						log.info("monitor_frozen_skip", { monitor: monitor.id, event: event.eventId });
						settledVerbatim = true;
					}
					continue;
				}
				// No channel and no owner home yet (nobody to post to): the event stays queued for a later tick instead of
				// running into a report with a broken `:-` thread ref.
				const destination = monitor.channel ?? store.ownerHome()?.conversationId;
				if (destination === undefined) {
					if (!this.#unroutableWarned.has(event.eventId))
						log.warn("owner_notice_unroutable", { monitor: monitor.id, event: event.eventId, action: "deferred" });
					this.#unroutableWarned.add(event.eventId);
					continue;
				}
				const trigger = monitor.trigger;
				// At a cap the head stays admitted for the next tick; commands and turns are capped apart (no shared slots).
				if (monitor.deliver === "verbatim" && trigger.kind === "cron" && trigger.command !== undefined) {
					if (store.monitors.countDispatched(true) >= MAX_MONITOR_TURNS) continue;
					if (this.#runCommand(monitor, trigger.command, trigger.timeoutMs, event)) dispatched += 1;
					continue;
				}
				if (monitor.deliver === "verbatim") {
					const delivered = verbatimSettled < MAX_MONITOR_VERBATIM && this.#deliverVerbatim(monitor, event);
					if (delivered) dispatched += 1;
					if (delivered) verbatimSettled += 1;
					if (delivered) settledVerbatim = true;
					continue;
				}
				const inboundId = `monitor:${monitor.id}:${event.eventId}:${event.attempts + 1}`;
				if (store.monitors.countDispatched(false) >= MAX_MONITOR_TURNS) continue;
				if (!store.monitors.markDispatched(event.eventId, inboundId)) continue;
				dispatched += 1;
				log.info("monitor_dispatch", { monitor: monitor.id, event: event.eventId, attempt: event.attempts + 1 });
				const procedures = buildProcedureBlocks(monitor.procedureFiles, {
					workspaceDir: this.#deps.workspaceDir,
					scriptsRoot: this.#deps.scriptsRoot,
				});
				this.#track(
					(async () => {
						// Every fire would otherwise pay the session's whole accumulated context again, and monitor
						// directives keep their state in files and script output, not in the session: when idle, each
						// fire starts a fresh session (`/new`'s mechanism). A fire queued behind a running turn stays.
						const originKey = monitorOrigin(monitor.id);
						const staleSession = !(await freshEpochIfIdle(router, originKey, log, monitor.id));
						try {
							store.ensureOrigin(originKey, sessionDirFor(join(this.#deps.homeDir, "sessions"), originKey, 1));
							const recorded = store.monitors.recordPrompt(event.eventId, inboundId, () => {
								store.recordInbound({
									originKey,
									platformMessageId: inboundId,
									textRef: buildMonitorPrompt(monitor, event, procedures, staleSession),
									threadRef: threadRefOf(destination, TOP_LEVEL_TS),
								});
							});
							if (recorded) await router.mailbox(originKey).resumePending();
						} catch (error) {
							log.error("monitor_route_failed", { monitor: monitor.id, event: event.eventId, ...errorFields(error) });
							store.failMonitorEvent(event.eventId, `[turn failed] route_error: ${oneLine(errorText(error), 120)}`);
						}
					})(),
				);
			} catch (error) {
				log.error("monitor_dispatch_failed", { monitor: monitor.id, event: event.eventId, error: String(error) });
			}
		}
		return { dispatched, settledVerbatim, verbatimSettled };
	}

	/**
	 * Runs a cron command for one event of its monitor and posts the stdout as the answer (no router, no inbound row, no
	 * omp child). The event is `dispatched` while it runs, which holds the monitor's next event back. A failure ends the
	 * event as failed_no_retry with one owner notice; a run cut off by `stop()` leaves it `dispatched` for the next
	 * `start()`. Returns true when it started.
	 */
	#runCommand(
		monitor: MonitorRow,
		command: readonly string[],
		triggerTimeoutMs: number | undefined,
		event: MonitorEventRow,
	): boolean {
		if (this.#stopping) return false;
		const { store, log } = this.#deps;
		const attempt = event.attempts + 1;
		const opRef = `monitor:${monitor.id}:${event.eventId}:${attempt}:verbatim`;
		if (!store.monitors.markDispatched(event.eventId, opRef)) return false;
		log.info("monitor_command", { monitor: monitor.id, event: event.eventId, attempt });
		const timeoutMs = triggerTimeoutMs ?? SCRIPT_TIMEOUT_MS;
		const controller = new AbortController();
		this.#commands.add(controller);
		this.#track(
			(async () => {
				try {
					const result = await runScript(command, {
						scriptsRoot: this.#deps.scriptsRoot,
						cwd: this.#deps.workspaceDir,
						monitorId: monitor.id,
						refresh: event.refresh,
						homeDir: this.#deps.homeDir,
						timeoutMs,
						signal: controller.signal,
						timers: this.#deps.scriptTimers,
					});
					// Only a killed run is aborted (no exit code); a non-zero exit failed on its own, even if a stop raced it.
					if (result.aborted === true && result.exitCode === null) {
						log.info("monitor_command_aborted", { monitor: monitor.id, event: event.eventId, exit: result.exitCode });
						return;
					}
					if (result.exitCode === 0 && !result.timedOut && result.error === undefined) {
						// `{"wakeAgent": false}` as the last line: the check ran and has nothing to say.
						if (store.deliverMonitorVerbatim(event.eventId, opRef, result.wakeOff ? "" : result.stdout))
							log.info("monitor_verbatim", { monitor: monitor.id, event: event.eventId, attempt, exit: 0 });
						return;
					}
					log.warn("monitor_command_failed", {
						monitor: monitor.id,
						event: event.eventId,
						exit: result.exitCode,
						timed_out: result.timedOut,
						...(result.error === undefined ? {} : { error: result.error }),
						...(result.stderr === "" ? {} : { tail: result.stderr }),
					});
					store.failMonitorEvent(event.eventId, `[command failed] ${commandFailure(result, timeoutMs)}`, {
						retry: false,
					});
				} catch (error) {
					// Never rethrown: a rejection here would take the daemon down and rerun the command on every boot.
					log.error("monitor_command_failed", { monitor: monitor.id, event: event.eventId, ...errorFields(error) });
					try {
						store.failMonitorEvent(event.eventId, `[command failed] ${String(error)}`, { retry: false });
					} catch (settleError) {
						log.error("monitor_command_settle_failed", {
							monitor: monitor.id,
							event: event.eventId,
							...errorFields(settleError),
						});
					}
				} finally {
					this.#commands.delete(controller);
					// The finished command frees the monitor's next queued event.
					if (!this.#stopping) this.kick();
				}
			})(),
		);
		return true;
	}

	/**
	 * Posts the payload of a `verbatim` monitor's event as its answer (no router, no inbound row, no omp child). A failed
	 * settlement counts as a failed attempt on the usual retry and final-notice path. Returns true when it settled.
	 */
	#deliverVerbatim(monitor: MonitorRow, event: MonitorEventRow): boolean {
		const { store, log } = this.#deps;
		const attempt = event.attempts + 1;
		const opRef = `monitor:${monitor.id}:${event.eventId}:${attempt}:verbatim`;
		try {
			if (!store.deliverMonitorVerbatim(event.eventId, opRef)) return false;
			log.info("monitor_verbatim", { monitor: monitor.id, event: event.eventId, attempt });
			return true;
		} catch (error) {
			log.error("monitor_verbatim_failed", { monitor: monitor.id, event: event.eventId, ...errorFields(error) });
			if (store.monitors.markDispatched(event.eventId, opRef))
				store.failMonitorEvent(event.eventId, `[verbatim failed] ${String(error)}`);
			return false;
		}
	}
}
