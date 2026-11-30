import { isAutonomousRow } from "../core/mailbox";
import { collectGates, type GateState, gateOptionsFromConfig } from "../ops/gates";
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

/** A closed gate's entry (`pendingResolve` overridden when the close follows an alerted open). */
const CLOSED_GATE = { state: "closed" as GateState, alerted: false, closedSweeps: 1, pendingResolve: false };

/** The gate transitions the sweep reports to the owner (the self-diagnosis loop of `jabbu-pocket gates`). */
export class GateSweep {
	readonly #ctx: DaemonContext;
	/** Gate states of the previous gate sweep (closed→open transitions and per-open "did we alert" bookkeeping). */
	readonly #gateStates = new Map<string, GateEntry>();
	/** Gates whose recovery the owner was already told for the current open period (one recovery per alerted open). */
	readonly #closeTold = new Set<string>();
	#lastGateSweepAt = 0;

	constructor(ctx: DaemonContext) {
		this.#ctx = ctx;
	}

	/**
	 * Self-diagnosis loop: runs `collectGates` every `gateSweepMs`, alerts once per 24h on open gates, and posts
	 * recovery notices (window gates close silently; `GATE_RESOLVE_CLOSED_SWEEPS` closed sweeps resolve incidents).
	 */
	async sweep(): Promise<void> {
		const interval = this.#ctx.options.gateSweepMs ?? DEFAULT_GATE_SWEEP_MS;
		const store = this.#ctx.store;
		if (interval <= 0 || store === undefined) return;
		const owner = ownerTarget(this.#ctx, "gate_sweep");
		if (owner === undefined) return;
		const now = this.#ctx.clock.now();
		if (now - this.#lastGateSweepAt < interval) return;
		this.#lastGateSweepAt = now;
		const { config } = this.#ctx.options;
		for (const gate of collectGates({
			homeDir: config.homeDir,
			now,
			...gateOptionsFromConfig(config),
			...(this.#ctx.options.hostLoad === undefined ? {} : { hostLoad: this.#ctx.options.hostLoad }),
			...(this.#ctx.options.statfs === undefined ? {} : { statfs: this.#ctx.options.statfs }),
		})) {
			// The #ops panel owns `host_pressure` alerting from here on: hand the gate over instead of freezing it.
			// A hold alerted before the panel was enabled would otherwise stay `alerted` in the ledger indefinitely
			// (the panel never resolves the gate's incident), and a later un-skip would resume from the frozen entry and
			// post a stale recovery for pressure that cleared under the panel's watch. Resolving on every skip also covers
			// a restart with the panel already enabled, when the map is empty but the ledger still holds the stale row.
			if (gate.name === "host_pressure" && config.opsPanel !== undefined) {
				const handedOver = this.#gateStates.delete(gate.name);
				store.resolveAlertIncidents("gate:host_pressure");
				if (handedOver) this.#ctx.log.info("gate_incident_resolved", { gate: gate.name, reason: "ops_panel_handover" });
				continue;
			}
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
					// A close after a quiet open stays quiet; a close after an alerted open reports the recovery —
					// except the window gates, whose close only means the evidence aged out. Either way an alerted
					// incident is resolved after the closed sweeps, so a window gate's row does not stay alerted.
					// A failed close notice leaves the entry open so the next sweep retries instead of resolving.
					if (previous.alerted && !WINDOW_GATES.has(gate.name) && !this.#closeTold.has(gate.name)) {
						if (!(await owner.adapter.postNotice(owner.channel, formatGateClosedNotice(gate)))) {
							this.#ctx.log.warn("gate_close_notice_failed", { gate: gate.name });
							continue;
						}
						this.#closeTold.add(gate.name);
					}
					this.#gateStates.set(gate.name, { ...CLOSED_GATE, pendingResolve: previous.alerted });
				} else if (previous?.state === "closed") {
					previous.closedSweeps += 1;
					if (previous.pendingResolve && previous.closedSweeps >= GATE_RESOLVE_CLOSED_SWEEPS) {
						store.resolveAlertIncidents(`gate:${gate.name}`);
						previous.pendingResolve = false;
						this.#ctx.log.info("gate_incident_resolved", { gate: gate.name });
					}
				} else {
					// First observation after a restart is already closed: clear any leftover alerted row (no row = no-op).
					// A window gate too: it only closes once its evidence window passed without a recurrence.
					store.resolveAlertIncidents(`gate:${gate.name}`);
					this.#ctx.log.info("gate_incident_resolved", { gate: gate.name, reason: "closed_at_boot" });
					this.#gateStates.set(gate.name, { ...CLOSED_GATE });
				}
			} catch (error) {
				this.#ctx.log.warn("gate_report_failed", { gate: gate.name, error: String(error) });
			}
		}
	}
}

/** The sweep retry of stranded pending rows, and the origins a freeze held. */
export class PendingDispatchSweep {
	readonly #ctx: DaemonContext;
	/** Sweep-retry state per origin with stranded pending rows; progress deletes the entry. */
	readonly #pendingRetries = new Map<string, PendingRetryState>();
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
		// A restart drain holds pending rows on purpose (`resumePending` returns at once), so a retry would count a
		// deliberate wait as a failure and alert the owner; `setDraining(false)` dispatches them itself.
		if (router.draining) return;
		const now = this.#ctx.clock.now();
		const pending = store.listInbound({ state: "pending" });
		// The (cached) freeze probe is read only when a freeze could matter: an autonomous row waits or one was held.
		const held = this.frozenHeldOrigins.size > 0 || pending.some((row) => isAutonomousRow(row.originKey, row));
		const frozen = held && this.#ctx.frozen() !== undefined;
		// A freeze holds autonomous rows on purpose: no retry, no failure count, no `dispatch:` incident. The origins
		// that had any resume at once (no age wait) in the first sweep after the unfreeze.
		if (frozen) this.noteFrozenHeld(pending);
		const released = frozen ? new Set<string>() : new Set(this.frozenHeldOrigins);
		// Old enough (or released by the unfreeze), and not an autonomous row a freeze still holds.
		const oldEnough = (row: InboundRow) => now - row.createdAt >= interval || released.has(row.originKey);
		const stale = pending.filter((row) => oldEnough(row) && (!frozen || !isAutonomousRow(row.originKey, row)));
		if (!frozen) this.frozenHeldOrigins.clear();
		for (const originKey of new Set(stale.map((row) => row.originKey))) {
			if (router.mailbox(originKey).state.busy) continue;
			// A paused lane or [TASK] (or one blocked on the owner or quota recovery) holds its rows on purpose.
			if (
				store.getLaneByOrigin(originKey)?.status === "paused" ||
				taskHeld(store.tasks, originKey, true) ||
				this.#ctx.isQuotaHeld?.(originKey) === true
			)
				continue;
			const previous = this.#pendingRetries.get(originKey);
			if (previous !== undefined && now - previous.at < interval) continue;
			const oldest = stale
				.filter((row) => row.originKey === originKey)
				.reduce((a, b) => (a.createdAt <= b.createdAt ? a : b));
			const state: PendingRetryState = {
				at: now,
				oldestId: oldest.platformMessageId,
				failures: previous?.failures ?? 0,
				sign: previous?.sign ?? "",
			};
			this.#pendingRetries.set(originKey, state);
			router
				.mailbox(originKey)
				.resumePending()
				.catch((error: unknown) => {
					state.sign = String(error);
					this.#ctx.log.warn("pending_retry_failed", { origin: originKey, error: String(error) });
				})
				.then(() => this.#settlePendingRetry(originKey, state));
		}
	}

	/**
	 * Counts one retry outcome on the oldest stuck row: it leaving pending (answered, dispatched, discarded) is
	 * progress — the streak clears and a standing incident resolves — while a row still pending increments the
	 * streak and, from `PENDING_ALERT_AFTER`, records an owner incident (a notice only on its first occurrence or
	 * after the 24h repeat window).
	 */
	#settlePendingRetry(originKey: string, state: PendingRetryState): void {
		const store = this.#ctx.store;
		if (store === undefined) return;
		if (store.getInbound(state.oldestId)?.state !== "pending") {
			if (state.failures > 0) store.resolveAlertIncidents(`dispatch:${originKey}`);
			if (this.#pendingRetries.get(originKey) === state) this.#pendingRetries.delete(originKey);
			return;
		}
		state.failures += 1;
		if (state.failures < PENDING_ALERT_AFTER) return;
		const owner = ownerTarget(this.#ctx, "pending_dispatch");
		if (owner === undefined) return;
		const now = this.#ctx.clock.now();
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
		const oldest = store.getInbound(state.oldestId);
		void postOwnerNotice(
			this.#ctx,
			owner,
			`dispatch:${originKey}`,
			formatPendingDispatchNotice(originKey, now - (oldest?.createdAt ?? now), redact(sign), incident.count),
		);
	}
}
