// Coordinator feeding the daemon's two health surfaces: sweep-step failures go into the 5-minute readiness window
// (surfaced through `status`), and an adapter outage past 5 minutes goes to the owner as one down line and, after
// an announced outage, one recovery line. The verdicts live in ops/functional-readiness.ts and
// daemon/adapter-down-alert.ts; this class only wires them to the daemon context (adapters, clock, owner, log).

import { errorText, oneLine } from "../channel/text";
import type { ReadinessReport } from "../ops/functional-readiness";
import { FunctionalReadiness } from "../ops/functional-readiness";
import type { StatusReport } from "../ops/status";
import { redact } from "../redact";
import { AdapterDownAlert } from "./adapter-down-alert";
import type { AdapterLoss } from "./adapter-loss";
import { stampDiscordState } from "./adapter-loss";
import { type DaemonContext, ownerTarget } from "./daemon-context";

/**
 * One `sweep()` beat of the reliability loop: judges the heartbeat connection stamp and delivers the owed
 * down/recovery line to the owner target (the line falls back to the log while no owner is routable — the gates
 * stay the durable signal — and counts as delivered so a missing owner cannot re-alert it every beat).
 */
export class FeatureHealth {
	readonly #ctx: () => DaemonContext;
	readonly #detached: () => ReadonlyMap<string, AdapterLoss>;
	readonly #readiness = new FunctionalReadiness();
	readonly #down = new AdapterDownAlert();

	/** Deps are read lazily: daemon field initializers run before its constructor stores the context. */
	constructor(deps: { ctx: () => DaemonContext; detached: () => ReadonlyMap<string, AdapterLoss> }) {
		this.#ctx = deps.ctx;
		this.#detached = deps.detached;
	}

	/** Records a failed sweep step into the readiness window; the cause is a one-line redacted error text. */
	recordFailure(feature: string, error: unknown, now: number): void {
		this.#readiness.recordFailure(feature, redact(oneLine(errorText(error), 120)), now);
	}

	/** The readiness block for `status`; undefined while every feature is healthy. */
	readiness(now: number): ReadinessReport | undefined {
		return this.#readiness.report(now);
	}

	/** Attaches the readiness block to a `status` report in place; nothing is attached while all features are healthy. */
	attachReadiness(report: StatusReport, now: number): void {
		const readiness = this.#readiness.report(now);
		if (readiness === undefined) return;
		// StatusReport has no readiness field; the block rides along without widening the shared report type.
		const withReadiness = report as StatusReport & { readiness?: ReadinessReport };
		withReadiness.readiness = readiness;
	}

	async sweep(): Promise<void> {
		const ctx = this.#ctx();
		const stamp = stampDiscordState(ctx.adapters, this.#detached());
		if (stamp === undefined) return;
		const owed = this.#down.beats(stamp, ctx.clock.now());
		if (owed === undefined) return;
		const owner = ownerTarget(ctx, "adapter_down_alert");
		if (owner === undefined) {
			ctx.log.warn("adapter_down_notice_unroutable", { line: owed.text });
			this.#down.settle(owed.kind, true);
			return;
		}
		this.#down.settle(owed.kind, await owner.adapter.postNotice(owner.channel, owed.text));
	}
}
