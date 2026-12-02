import { join } from "node:path";
import { sweepMedia } from "../ops/media-prune";
import { MEDIA_SWEEP_INTERVAL_MS } from "./daemon-constants";
import type { DaemonContext } from "./daemon-context";

/** Hourly, not per-sweep: inbound attachments are context for one turn, kept 24h, then deleted. */
export class DaemonMediaSweep {
	readonly #ctx: DaemonContext;
	#lastSweepAt = 0;

	constructor(ctx: DaemonContext) {
		this.#ctx = ctx;
	}

	maybeSweep(): void {
		const now = this.#ctx.clock.now();
		if (now - this.#lastSweepAt < MEDIA_SWEEP_INTERVAL_MS) return;
		this.#lastSweepAt = now;
		try {
			const removed = sweepMedia(join(this.#ctx.options.config.homeDir, "media"), now, this.#ctx.store?.web);
			if (removed > 0) this.#ctx.log.info("media_pruned", { removed });
		} catch (error) {
			this.#ctx.log.warn("media_prune_failed", { error: String(error) });
		}
	}
}
