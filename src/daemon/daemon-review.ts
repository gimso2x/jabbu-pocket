import { existsSync } from "node:fs";
import { join } from "node:path";
import { compactLedger } from "../review/ledger";
import { DEFAULT_GATE_SWEEP_MS } from "./daemon-constants";
import type { DaemonContext } from "./daemon-context";
import { refreshSkillMap } from "./daemon-skillmap";

/** Days of `seen` lines the ledger keeps whole: the window the self-retro reads repeats in. */
const LEDGER_WINDOW_DAYS = 14;

/** The sweep's upkeep of what the self-retro reads: the daily skill map and the improvement-candidate ledger. */
export class DaemonReviewSweep {
	readonly #ctx: DaemonContext;
	#stopped = false; // set at shutdown: nothing is written after it
	#lastCompactedAt = 0;

	constructor(ctx: DaemonContext) {
		this.#ctx = ctx;
	}

	stop(): void {
		this.#stopped = true;
	}

	/**
	 * Refreshes the skill map, then every `DEFAULT_GATE_SWEEP_MS` folds `<workspace>/candidates.jsonl` (`compactLedger`) so
	 * the append-only file stays small. Skipped while frozen or draining. The daemon raises nothing from the ledger.
	 */
	maybeSweep(): void {
		refreshSkillMap(this.#ctx, this.#stopped);
		if (this.#stopped || this.#ctx.frozen() !== undefined || this.#ctx.router?.draining === true) return;
		const now = this.#ctx.clock.now();
		if (now - this.#lastCompactedAt < DEFAULT_GATE_SWEEP_MS) return;
		this.#lastCompactedAt = now;
		const path = join(this.#ctx.options.config.workspaceDir, "candidates.jsonl");
		try {
			if (existsSync(path)) compactLedger(path, now, { windowDays: LEDGER_WINDOW_DAYS }, this.#ctx.log);
		} catch (error) {
			this.#ctx.log.warn("candidate_pass_failed", { error: String(error) });
		}
	}
}
