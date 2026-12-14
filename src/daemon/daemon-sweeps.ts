import type { Gate, GateState } from "../ops/gates";
import { collectGates, GATE_NAMES, gateOptionsFromConfig, LEDGER_GATE_NAMES } from "../ops/gates";
import { HeartbeatObserver, JumpGuardedClock } from "../ops/heartbeat-clock";
import { DEFAULT_GATE_SWEEP_MS, GATE_RESOLVE_CLOSED_SWEEPS, WINDOW_GATES } from "./daemon-constants";
import { type DaemonContext, ownerTarget } from "./daemon-context";
import { postOwnerNotice } from "./daemon-owner-post";
import { GateFlapTracker } from "./gate-flap";
import { formatGateClosedNotice, formatGateFlappingNotice, formatGateOpenNotice } from "./notices";

/** Moved to `./daemon-pending-sweep`: this file keeps the name so existing imports keep working. */
export { PendingDispatchSweep } from "./daemon-pending-sweep";

/** One gate's previous-sweep bookkeeping. */
type GateEntry = { state: GateState; alerted: boolean; closedSweeps: number; pendingResolve: boolean };

/** The gate transitions the sweep reports to the owner (the self-diagnosis loop of `jabbu-pocket gates`). */
export class GateSweep {
	readonly #ctx: DaemonContext;
	/** Gate states of the previous gate sweep (closed→open transitions and per-open "did we alert" bookkeeping). */
	readonly #gateStates = new Map<string, GateEntry>();
	/** Gates whose recovery the owner was already told for the current open period (one recovery per alerted open). */
	readonly #closeTold = new Set<string>();
	/** Per-gate open→close cycles: enough cycles in the window mark the gate flapping (r61 monitor-gates F1). */
	readonly #flap = new GateFlapTracker();
	readonly #heartbeatObserver = new HeartbeatObserver();
	readonly #jumpGuarded = new JumpGuardedClock();
	#lastGateSweepMono = Number.NEGATIVE_INFINITY;

	constructor(ctx: DaemonContext) {
		this.#ctx = ctx;
	}

	/**
	 * Self-diagnosis loop: runs `collectGates` every `gateSweepMs`, alerts once per 24h on open gates, and posts recovery notices (window gates close silently; `GATE_RESOLVE_CLOSED_SWEEPS` closed sweeps resolve incidents). Returns the gates it judged, so `status` serves that judgement (`undefined` when throttled or skipped). A gate whose open period freshly notifies `GATE_FLAP_CYCLES` times in the flap window is flapping: per-cycle notices stop, one flapping notice goes out, and the incident stays standing until a full quiet window ends the episode.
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
		// After a restart the map is empty: every known gate counts, so an alerted row of a gate this process never evaluates resolves.
		const unevaluated = new Set<string>(this.#gateStates.size === 0 ? GATE_NAMES : this.#gateStates.keys());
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
					// Flapping: suppress the per-cycle open notice; the incident stays standing.
					const flapping = this.#flap.isFlapping(gate.name, now);
					const posted =
						!flapping && (!incident.notify || (await postOwnerNotice(this.#ctx, owner, `gate:${gate.name}`, notice)));
					// A failed post leaves the owner unaware (the incident is resolved, the next sweep retries).
					const alerted =
						posted && (incident.notify || incident.standing || (previous?.state === "open" && previous.alerted));
					// A fresh open notice re-arms the recovery for the new period; a suppressed reopen does not.
					if (incident.notify && posted) this.#closeTold.delete(gate.name);
					this.#gateStates.set(gate.name, { state: "open", alerted, closedSweeps: 0, pendingResolve: false });
				} else if (previous?.state === "open") {
					// A close completes one open→close cycle; only a cycle whose open period freshly notified the
					// owner counts toward flapping (a suppressed reopen's close is already quiet — closeTold says so).
					const counts = !this.#closeTold.has(gate.name);
					const peek = this.#flap.peekClose(gate.name, now);
					const entered = counts && peek.entered;
					const flapping = entered || this.#flap.isFlapping(gate.name, now);
					if (entered && !WINDOW_GATES.has(gate.name)) {
						// One flapping notice instead of the per-cycle recovery DM; the incident stays standing.
						if (!(await owner.adapter.postNotice(owner.channel, formatGateFlappingNotice(gate, peek.cycles)))) {
							this.#ctx.log.warn("gate_flapping_notice_failed", { gate: gate.name });
							continue;
						}
						// The flapping episode re-arms the recovery: its end gets one recovery DM when the gate quiets.
						this.#closeTold.delete(gate.name);
					} else if (!flapping && previous.alerted && !WINDOW_GATES.has(gate.name) && !this.#closeTold.has(gate.name)) {
						if (!(await owner.adapter.postNotice(owner.channel, formatGateClosedNotice(gate)))) {
							this.#ctx.log.warn("gate_close_notice_failed", { gate: gate.name });
							continue;
						}
						this.#closeTold.add(gate.name);
					}
					if (counts) this.#flap.noteClose(gate.name, now);
					// A close after a quiet open stays quiet; after an alerted open it reports the recovery — except window gates (evidence aged out).
					// Either way the alerted incident resolves after the closed sweeps; a failed close notice keeps the entry open for a retry.
					const pendingResolve = !flapping && previous.alerted;
					this.#gateStates.set(gate.name, { state: "closed", alerted: false, closedSweeps: 1, pendingResolve });
				} else if (previous?.state === "closed") {
					previous.closedSweeps += 1;
					if (this.#flap.flapEnded(gate.name, now)) {
						// Quiet for a full window after flapping: the episode ends — one recovery DM, then the incident resolves.
						if (!WINDOW_GATES.has(gate.name) && !this.#closeTold.has(gate.name)) {
							if (!(await owner.adapter.postNotice(owner.channel, formatGateClosedNotice(gate)))) {
								this.#ctx.log.warn("gate_close_notice_failed", { gate: gate.name });
								continue;
							}
							this.#closeTold.add(gate.name);
						}
						previous.pendingResolve = true;
						this.#flap.forget(gate.name);
					}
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
			this.#flap.forget(name);
		}
		return gates;
	}
}
