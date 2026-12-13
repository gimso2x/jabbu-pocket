import { JumpGuardedClock } from "../ops/heartbeat-clock";
import { redact } from "../redact";
import type { InboundRow } from "../store/db-rows";
import { PENDING_ALERT_AFTER, PENDING_RETRY_MS } from "./daemon-constants";
import { type DaemonContext, ownerTarget } from "./daemon-context";
import { postOwnerNotice } from "./daemon-owner-post";
import { taskHeld } from "./daemon-task-resume";
import type { PendingRetryState } from "./daemon-types";
import { formatPendingDispatchNotice } from "./notices";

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
		if (pending.length === 0) return;
		const { isAutonomousRow } = require("../core/mailbox") as typeof import("../core/mailbox");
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
		const isAutonomousRow =
			pending.length > 0 ? (require("../core/mailbox") as typeof import("../core/mailbox")).isAutonomousRow : undefined;
		// The (cached) freeze probe is read only when a freeze could matter: an autonomous row waits or one was held.
		const held =
			this.frozenHeldOrigins.size > 0 ||
			(isAutonomousRow !== undefined && pending.some((row) => isAutonomousRow(row.originKey, row)));
		const frozen = held && this.#ctx.frozen() !== undefined;
		// A freeze holds autonomous rows on purpose (no retry, count or incident); their origins resume at once after the unfreeze.
		if (frozen) this.noteFrozenHeld(pending);
		const released = frozen ? new Set<string>() : new Set(this.frozenHeldOrigins);
		// Old enough (or released by the unfreeze), and not an autonomous row a freeze still holds.
		const oldEnough = (row: InboundRow) => effective - row.createdAt >= interval || released.has(row.originKey);
		const stale = pending.filter((row) => oldEnough(row) && (!frozen || !isAutonomousRow?.(row.originKey, row)));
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
