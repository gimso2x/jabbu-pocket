import { join } from "node:path";
import { dateIn } from "../review/candidates";
import { EXPERIMENTS_CAP_BYTES, monthlyArchivePathOf, rotateExperiments } from "../review/experiments-rotate";
import type { DaemonContext } from "./daemon-context";

export const EXPERIMENTS_SWEEP_INTERVAL_MS = 60 * 60_000;

/** Hourly: keeps `experiments.md` under its cap by moving old entries to the archive; an unfixable overflow warns once a day. */
export class DaemonExperimentsSweep {
	readonly #ctx: DaemonContext;
	#lastSweepAt: number | undefined;
	#lastWarnDay = "";

	constructor(ctx: DaemonContext) {
		this.#ctx = ctx;
	}

	maybeSweep(): void {
		const now = this.#ctx.clock.now();
		if (this.#lastSweepAt !== undefined && now - this.#lastSweepAt < EXPERIMENTS_SWEEP_INTERVAL_MS) return;
		this.#lastSweepAt = now;
		const { workspaceDir, timezone } = this.#ctx.options.config;
		try {
			const result = rotateExperiments({
				path: join(workspaceDir, "experiments.md"),
				archivePath: monthlyArchivePathOf(workspaceDir, now, timezone),
				now,
				timeZone: timezone,
			});
			if (result.status === "conflict") this.#ctx.log.info("experiments_rotate_conflict", {});
			if (result.moved > 0)
				this.#ctx.log.info("experiments_rotated", { moved: result.moved, keptBytes: result.keptBytes });
			const today = dateIn(now, timezone);
			if (result.overCap && this.#lastWarnDay !== today) {
				this.#lastWarnDay = today;
				this.#ctx.log.warn("experiments_over_cap", { keptBytes: result.keptBytes, capBytes: EXPERIMENTS_CAP_BYTES });
			}
		} catch (error) {
			this.#ctx.log.warn("experiments_rotate_failed", { error: String(error) });
		}
	}
}
