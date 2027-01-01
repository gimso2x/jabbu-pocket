// The lanes' lander and reviewer are built at first use: they pull a large module graph (git hosts, review) that a home which runs no lanes never needs, so boot's static imports leave it out. `require` builds each on
// its first read, like `createLaneManager` in `daemon-lanes.ts`.
import type { JabbuConfig } from "../config";
import type * as HostModule from "../lanes/host";
import type { LaneHostOps } from "../lanes/host";
import type * as LandGateModule from "../lanes/land-gate";
import type { GatedLand } from "../lanes/land-gate";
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
	landLane: GatedLand | undefined;
	log: Logger;
}

/** The lane boundary pieces, each built on first access. */
export class LazyLaneRuntime {
	readonly #ctx: DaemonContext;
	readonly #deps: LaneRuntimeDeps;
	#lander: GatedLand | undefined;
	#reviewer: Omit<LaneReviewDeps, "headOf" | "now"> | undefined;
	#localOps: LaneHostOps | undefined;

	constructor(ctx: DaemonContext, deps: LaneRuntimeDeps) {
		this.#ctx = ctx;
		this.#deps = deps;
	}

	get #hostOps(): LaneHostOps {
		if (this.#localOps === undefined) {
			const { createLaneHostOps } = require("../lanes/host") as typeof HostModule;
			this.#localOps = createLaneHostOps({ warn: (event, fields) => this.#deps.log.warn(event, fields) });
		}
		return this.#localOps;
	}

	get reviewer(): Omit<LaneReviewDeps, "headOf" | "now"> {
		if (this.#reviewer === undefined) {
			const { reviewerDeps } = require("./daemon-reviewer") as typeof ReviewerModule;
			this.#reviewer = reviewerDeps(this.#deps.reviewerConfig(), this.#deps.log, this.#deps.laneReviewRun);
		}
		return this.#reviewer;
	}

	get lander(): GatedLand {
		if (this.#lander === undefined) {
			const { createGatedLander } = require("../lanes/land-gate") as typeof LandGateModule;
			this.#lander =
				this.#deps.landLane ?? createGatedLander({ removeWorktree: (input) => this.#hostOps.removeWorktree(input) });
		}
		return this.#lander;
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
