import { isAutonomousRow } from "../core/mailbox";
import { collectGates, type Gate, type GateState, gateOptionsFromConfig, LEDGER_GATE_NAMES } from "../ops/gates";
import { HeartbeatObserver, JumpGuardedClock } from "../ops/heartbeat-clock";
import { redact } from "../redact";
import type { InboundRow } from "../store/db-rows";
import {
	DEFAULT_GATE_SWEEP_MS,
	GATE_RESOLVE_CLOSED_SWEEPS,
	PENDING_ALERT_AFTER,
	PENDING_RETRY_MS,
	WINDOW_GATES,
} from "./daemon-constants";
import { type DaemonContext, ownerTarget } from "./daemon-context";
import { postOwnerNotice } from "./daemon-owner-post";
import { taskHeld } from "./daemon-task-resume";
import type { PendingRetryState } from "./daemon-types";
import { formatGateClosedNotice, formatGateOpenNotice, formatPendingDispatchNotice } from "./notices";

/** One gate's previous-sweep bookkeeping. */
type GateEntry = { state: GateState; alerted: boolean; closedSweeps: number; pendingResolve: boolean };

/** The gate transitions the sweep reports to the owner (the self-diagnosis loop of `jabbu-pocket gates`). */
export class GateSweep {
	readonly #ctx: DaemonContext;
	/** Gate states of the previous gate sweep (closed→open transitions and per-open "did we alert" bookkeeping). */
	readonly #gateStates = new Map<string, GateEntry>();
	/** Gates whose recovery the owner was already told for the current open period (one recovery per alerted open). */
	readonly #closeTold = new Set<string>();
	readonly #heartbeatObserver = new HeartbeatObserver();
	readonly #jumpGuarded = new JumpGuardedClock();
	#lastGateSweepMono = Number.NEGATIVE_INFINITY;

	constructor(ctx: DaemonContext) {
		this.#ctx = ctx;
	}

	/**
	 * Self-diagnosis loop: runs `collectGates` every `gateSweepMs`, alerts once per 24h on open gates, and posts recovery notices (window gates close silently; `GATE_RESOLVE_CLOSED_SWEEPS` closed sweeps resolve incidents). Returns the gates it judged, so `status` serves that judgement (`undefined` when throttled or skipped).
	 */
	async sweep(): Promise<Gate[] | undefined> {
		const interval = this.#ctx.options.gateSweepMs ?? DEFAULT_GATE_SWEEP_MS;
		const store = this.#ctx.store;
		if (interval <= 0 || store === undefined) return;
		const now = this.#ctx.clock.now();
		// Monotonic throttle + stamp: wall time as mono let a backward jump hide a dead sweep (r48 F1) and pause evaluation (r48 F2).
		// The throttle runs before the owner lookup, whose unroutable warn would otherwise flood the log every 15 s.
		const mono = this.#ctx.options.monoNow?.() ?? performance.now();
		if (mono - this.#lastGateSweepMono < interval) return;
		this.#lastGateSweepMono = mono;
		const owner = ownerTarget(this.#ctx, "gate_sweep");
		if (owner === undefined) return;
		const unevaluated = new Set(this.#gateStates.keys());
		const gates = collectGates({
			homeDir: this.#ctx.options.config.homeDir,
			now,
			windowNow: this.#jumpGuarded.guard(now, this.#ctx.clock, { monoNow: () => mono }).effective,
			...gateOptionsFromConfig(this.#ctx.options.config),
			heartbeatObserver: this.#heartbeatObserver,
			monoNow: mono,
			...(this.#ctx.options.hostLoad === undefined ? {} : { hostLoad: this.#ctx.options.hostLoad }),
			...(this.#ctx.options.statfs === undefined ? {} : { statfs: this.#ctx.options.statfs }),
		});
		for (const gate of gates) {
			for (const n of gate.name === "ledger_unreadable" ? LEDGER_GATE_NAMES : [gate.name]) unevaluated.delete(n);
			// Nothing to judge (stamp or ledger missing): keep the previous state untouched so a deleted stamp never reads as recovery.
			if (gate.state === "unknown") continue;
			const previous = this.#gateStates.get(gate.name);
			try {
				if (gate.state === "open") {
					const incident = store.recordAlertIncident(`gate:${gate.name}`, "open", now);
					// `standing` rebuilds the alerted flag after a restart (empty map); a quiet repeat inside 24h still counts as "the owner knows".
					const notice = formatGateOpenNotice(gate, incident.firstAt, now);
					const posted = !incident.notify || (await postOwnerNotice(this.#ctx, owner, `gate:${gate.name}`, notice));
					// A failed post leaves the owner unaware (the incident is resolved, the next sweep retries).
					const alerted =
						posted && (incident.notify || incident.standing || (previous?.state === "open" && previous.alerted));
					// A fresh open notice re-arms the recovery for the new period; a suppressed reopen does not.
					if (incident.notify && posted) this.#closeTold.delete(gate.name);
					this.#gateStates.set(gate.name, { state: "open", alerted, closedSweeps: 0, pendingResolve: false });
				} else if (previous?.state === "open") {
					// A close after a quiet open stays quiet; after an alerted open it reports the recovery — except window gates (evidence aged out).
					// Either way the alerted incident resolves after the closed sweeps; a failed close notice keeps the entry open for a retry.
					if (previous.alerted && !WINDOW_GATES.has(gate.name) && !this.#closeTold.has(gate.name)) {
						if (!(await owner.adapter.postNotice(owner.channel, formatGateClosedNotice(gate)))) {
							this.#ctx.log.warn("gate_close_notice_failed", { gate: gate.name });
							continue;
						}
						this.#closeTold.add(gate.name);
					}
					const pendingResolve = previous.alerted;
					this.#gateStates.set(gate.name, { state: "closed", alerted: false, closedSweeps: 1, pendingResolve });
				} else if (previous?.state === "closed") {
					previous.closedSweeps += 1;
					if (previous.pendingResolve && previous.closedSweeps >= GATE_RESOLVE_CLOSED_SWEEPS) {
						store.resolveAlertIncidents(`gate:${gate.name}`);
						previous.pendingResolve = false;
						this.#ctx.log.info("gate_incident_resolved", { gate: gate.name });
					}
				} else {
					// First observation after a restart is already closed (window gates too): clear any leftover alerted row (no row = no-op).
					store.resolveAlertIncidents(`gate:${gate.name}`);
					this.#ctx.log.info("gate_incident_resolved", { gate: gate.name, reason: "closed_at_boot" });
					this.#gateStates.set(gate.name, { state: "closed", alerted: false, closedSweeps: 1, pendingResolve: false });
				}
			} catch (error) {
				this.#ctx.log.warn("gate_report_failed", { gate: gate.name, error: String(error) });
			}
		}
		// A gate that stopped being evaluated leaves a dangling alerted incident: resolve it silently, no recovery DM.
		for (const name of unevaluated) {
			store.resolveAlertIncidents(`gate:${name}`);
			this.#gateStates.delete(name);
			this.#closeTold.delete(name);
		}
		return gates;
	}
}

/** The sweep retry of stranded pending rows, and the origins a freeze held. */
export class PendingDispatchSweep {
	readonly #ctx: DaemonContext;
	/** Sweep-retry state per origin with stranded pending rows; progress deletes the entry. */
	readonly #pendingRetries = new Map<string, PendingRetryState>();
	#guard = new JumpGuardedClock(); // jump-guarded effective now (row age) + mono (retry throttle), r50 F2
	/** Origins whose autonomous pending rows a freeze held: the first sweep after the unfreeze resumes them at once. */
	readonly frozenHeldOrigins = new Set<string>();

	constructor(ctx: DaemonContext) {
		this.#ctx = ctx;
	}

	noteFrozenHeld(pending: readonly InboundRow[]): void {
		const autonomous = pending.filter((row) => isAutonomousRow(row.originKey, row));
		// No autonomous row, no freeze probe: probing would cache "not frozen" for `FREEZE_CACHE_MS`, hiding a freeze written right after boot.
		if (autonomous.length === 0 || this.#ctx.frozen() === undefined) return;
		for (const row of autonomous) this.frozenHeldOrigins.add(row.originKey);
	}

	/**
	 * A pending row stranded by a `dispatch_pending_failed` drain throw or a failed steer has no retry path but the
	 * origin's next message or a restart, and a stuck row blocks the rows behind it (`#drain` breaks). Every sweep,
	 * origins whose oldest pending row is at least `pendingRetryMs` old get one `resumePending` re-run — the same
	 * drain the origin's next message runs, so the semantics are identical — gated on the origin being idle: a busy
	 * origin's pending rows are its normal queue and drain when the turn settles. `PENDING_ALERT_AFTER` failed
	 * retries in a row alert the owner once through the shared `recordAlertIncident` machine (24h repeat
	 * suppression), so a message cannot sit for hours unnoticed like in the 2026-10-24 outage.
	 */
	sweep(): void {
		const interval = this.#ctx.options.pendingRetryMs ?? PENDING_RETRY_MS;
		const store = this.#ctx.store;
		const router = this.#ctx.router;
		if (interval <= 0 || store === undefined || router === undefined) return;
		// A restart drain holds pending rows on purpose (a retry would alert on a deliberate wait); `setDraining(false)` dispatches them.
		if (router.draining) return;
		const now = this.#ctx.clock.now();
		const { effective, mono } = this.#guard.guard(now, this.#ctx.clock, this.#ctx.options);
		const pending = store.listInbound({ state: "pending" });
		// The (cached) freeze probe is read only when a freeze could matter: an autonomous row waits or one was held.
		const held = this.frozenHeldOrigins.size > 0 || pending.some((row) => isAutonomousRow(row.originKey, row));
		const frozen = held && this.#ctx.frozen() !== undefined;
		// A freeze holds autonomous rows on purpose (no retry, count or incident); their origins resume at once after the unfreeze.
		if (frozen) this.noteFrozenHeld(pending);
		const released = frozen ? new Set<string>() : new Set(this.frozenHeldOrigins);
		// Old enough (or released by the unfreeze), and not an autonomous row a freeze still holds.
		const oldEnough = (row: InboundRow) => effective - row.createdAt >= interval || released.has(row.originKey);
		const stale = pending.filter((row) => oldEnough(row) && (!frozen || !isAutonomousRow(row.originKey, row)));
		if (!frozen) this.frozenHeldOrigins.clear();
		for (const originKey of new Set(stale.map((row) => row.originKey))) {
			if (router.mailbox(originKey).state.busy) continue;
			// A paused lane or [TASK] (or one blocked on the owner or quota recovery) holds its rows on purpose.
			const lanePaused = store.getLaneByOrigin(originKey)?.status === "paused";
			if (lanePaused || taskHeld(store.tasks, originKey, true) || this.#ctx.isQuotaHeld?.(originKey) === true) continue;
			const previous = this.#pendingRetries.get(originKey);
			if (previous !== undefined && mono - previous.at < interval) continue;
			const rows = stale.filter((row) => row.originKey === originKey);
			const oldest = rows.reduce((a, b) => (a.createdAt <= b.createdAt ? a : b));
			const state = previous ?? { at: mono, oldestId: "", failures: 0, sign: "" };
			state.at = mono;
			state.oldestId = oldest.platformMessageId;
			this.#pendingRetries.set(originKey, state);
			router
				.mailbox(originKey)
				.resumePending()
				.catch((error: unknown) => {
					state.sign = String(error);
					this.#ctx.log.warn("pending_retry_failed", { origin: originKey, error: String(error) });
				})
				.then(() => this.#settlePendingRetry(originKey, state, now, effective));
		}
	}

	/**
	 * Counts one retry outcome on the oldest stuck row: it leaving pending (answered, dispatched, discarded) is
	 * progress — the streak clears and a standing incident resolves unconditionally: the streak is process memory,
	 * the incident durable — while a row still pending increments the streak and, from `PENDING_ALERT_AFTER`,
	 * records an owner incident (a notice only on its first occurrence or after the 24h repeat window).
	 */
	#settlePendingRetry(originKey: string, state: PendingRetryState, now: number, effective: number): void {
		const store = this.#ctx.store;
		if (store === undefined) return;
		const oldest = store.getInbound(state.oldestId);
		if (oldest?.state !== "pending") {
			store.resolveAlertIncidents(`dispatch:${originKey}`);
			if (this.#pendingRetries.get(originKey) === state) this.#pendingRetries.delete(originKey);
			return;
		}
		state.failures += 1;
		if (state.failures < PENDING_ALERT_AFTER) return;
		const owner = ownerTarget(this.#ctx, "pending_dispatch");
		if (owner === undefined) return;
		const sign = state.sign === "" ? "resume_pending_stuck" : state.sign;
		let incident = { notify: true, count: 1, firstAt: now };
		try {
			incident = store.recordAlertIncident(`dispatch:${originKey}`, sign, now);
		} catch (error) {
			this.#ctx.log.warn("pending_retry_incident_failed", { origin: originKey, error: String(error) });
			return;
		}
		if (!incident.notify) return;
		this.#ctx.log.warn("pending_dispatch_notified", {
			origin: originKey,
			failures: state.failures,
			count: incident.count,
		});
		const age = effective - (oldest?.createdAt ?? now); // sampled at retry start, not settle time (r50 F2)
		const notice = formatPendingDispatchNotice(originKey, age, redact(sign), incident.count);
		void postOwnerNotice(this.#ctx, owner, `dispatch:${originKey}`, notice);
	}
}
