import { join } from "node:path";
import { archivePathOf, monthlyArchivePathOf, rotateExperiments } from "../review/experiments-rotate";
import { maybeWriteWeeklyRepairDraft } from "../review/weekly-draft";
import type { DaemonContext } from "./daemon-context";

export const EXPERIMENTS_SWEEP_INTERVAL_MS = 60 * 60_000;

/** Hourly: moves settled entries from `experiments.md` to monthly archives (`experiments-archive-YYYY-MM.md` by
 * verdict date). */
export class DaemonExperimentsSweep {
	readonly #ctx: DaemonContext;
	#lastSweepAt: number | undefined;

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
				archivePath: archivePathOf(workspaceDir),
				archivePathFor: (entry) => monthlyArchivePathOf(workspaceDir, entry.settledOn),
				now,
				timeZone: timezone,
				onTailConflict: () => this.#ctx.log.warn("experiments_rotate_tail_rewrite", {}),
			});
			if (result.status === "conflict") this.#ctx.log.info("experiments_rotate_conflict", {});
			if (result.moved > 0)
				this.#ctx.log.info("experiments_rotated", { moved: result.moved, keptBytes: result.keptBytes });
			const draft = maybeWriteWeeklyRepairDraft({
				ledgerPath: join(workspaceDir, "candidates.jsonl"),
				outputDir: workspaceDir,
				now,
				timeZone: timezone,
			});
			if (draft.status === "written")
				this.#ctx.log.info("weekly_repair_draft_written", { path: draft.path, key: draft.key });
		} catch (error) {
			this.#ctx.log.warn("experiments_rotate_failed", { error: String(error) });
		}
	}
}
