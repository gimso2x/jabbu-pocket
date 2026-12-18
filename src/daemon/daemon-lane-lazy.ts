// The lanes' lander, reviewer and QA slot are built at first use: they pull a large module graph (git hosts, review,
// QA) that a home which runs no lanes never needs, so boot's static imports leave it out. `require` builds each on
// its first read, like `createLaneManager` in `daemon-lanes.ts`.
import type { JabbuConfig } from "../config";
import type * as HostModule from "../lanes/host";
import type { LaneHostOps } from "../lanes/host";
import type * as LandModule from "../lanes/land";
import type { LandLane } from "../lanes/land";
import type * as QaModule from "../lanes/qa";
import type { GateSlot } from "../lanes/qa";
import type { LaneReviewDeps } from "../lanes/review";
import type * as MissingModule from "../lanes/worktree-missing";
import type { LaneWorktreeMissingInfo } from "../lanes/worktree-missing";
import type { Logger } from "../log";
import type { ProcessRunner } from "../omp/process-runner-types";
import type { DaemonContext } from "./daemon-context";
import type * as ReviewerModule from "./daemon-reviewer";
import type { DaemonStore } from "./daemon-store";

/** What the daemon hands the lane boundary: values and callbacks that already exist at boot. */
export interface LaneRuntimeDeps {
	store: DaemonStore;
	reviewerConfig: () => JabbuConfig;
	laneReviewRun: ProcessRunner | undefined;
	/** `DaemonOptions.landLane`: a test seam replacing the real lander. */
	landLane: LandLane | undefined;
	log: Logger;
}

/** The lane boundary pieces, each built on first access. */
export class LazyLaneRuntime {
	readonly #ctx: DaemonContext;
	readonly #deps: LaneRuntimeDeps;
	#lander: LandLane | undefined;
	#slot: GateSlot | undefined;
	#reviewer: Omit<LaneReviewDeps, "headOf" | "now"> | undefined;
	#localOps: LaneHostOps | undefined;

	constructor(ctx: DaemonContext, deps: LaneRuntimeDeps) {
		this.#ctx = ctx;
		this.#deps = deps;
	}

	get #hostOps(): LaneHostOps {
		if (this.#localOps === undefined) {
			const { resolveLaneHost } = require("../lanes/host") as typeof HostModule;
			this.#localOps = resolveLaneHost(null, undefined);
		}
		return this.#localOps;
	}

	get reviewer(): Omit<LaneReviewDeps, "headOf" | "now"> {
		if (this.#reviewer === undefined) {
			const { reviewerDeps } = require("./daemon-reviewer") as typeof ReviewerModule;
			this.#reviewer = reviewerDeps(this.#deps.reviewerConfig, this.#deps.log, this.#deps.laneReviewRun);
		}
		return this.#reviewer;
	}

	get lander(): LandLane {
		if (this.#lander === undefined) {
			const { createLaneLander } = require("../lanes/land") as typeof LandModule;
			this.#lander =
				this.#deps.landLane ?? createLaneLander({ removeWorktree: (input) => this.#hostOps.removeWorktree(input) });
		}
		return this.#lander;
	}

	/** The one-at-a-time QA slot (it clears every copy in qa-worktrees). */
	get qaSlot(): GateSlot {
		if (this.#slot === undefined) {
			this.#slot = (require("../lanes/qa") as typeof QaModule).createGateSlot();
		}
		return this.#slot;
	}

	/** The notice of a dispatch failure of a lane whose worktree is gone (`worktree-missing`). */
	handleWorktreeMissing(
		info: LaneWorktreeMissingInfo,
	): Promise<{ notice?: string; suppressNotice?: boolean } | undefined> {
		const { handleLaneWorktreeMissing } = require("../lanes/worktree-missing") as typeof MissingModule;
		const { store, log } = this.#deps;
		return handleLaneWorktreeMissing({ store, channels: this.#ctx.channels, clock: this.#ctx.clock, log }, info);
	}
}
