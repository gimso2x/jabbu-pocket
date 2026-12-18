import { join } from "node:path";
import type { JabbuConfig } from "../config";
import { sessionDirFor } from "../core/origin";
import { resolveOriginPreset } from "../core/presets";
import type { LaneManager } from "../lanes/manager";
import type { LaneManagerDeps } from "../lanes/manager-types";
import { readAutoLandHold } from "../ops/apply";
import { gateOptionsFromConfig } from "../ops/gates";
import { OWNER_SILENCE_MINUTES } from "../owner-silence";
import { resolvedCeiling } from "../turn/host-resources";
import type { WikiNotes } from "../wiki/notes";
import { approvalOf, autoLandPolicy, type DaemonContext, startedStore } from "./daemon-context";

/** What the lane subsystem needs from the daemon that the live context does not carry. */
export interface LaneWiring {
	config: JabbuConfig;
	sessionsRoot: string;
	wikiNotes: WikiNotes;
	/** The one lander of lanes and [TASK]s (already built by boot: a lander of its own would race it). */
	lander: LaneManagerDeps["land"];
	reviewer: LaneManagerDeps["reviewer"];
	/** The one-at-a-time QA slot the [TASK] gate shares. */
	qaSlot: LaneManagerDeps["qaSlot"];
	qaWorktreesDir: string;
	quotaRefusal: (model: string | undefined, originKey?: string) => string | undefined;
}

/**
 * The lane manager, built on the first lane use: the manager and every host it pulls in (worktrees, review, PR
 * landing, QA) are a large module graph, and a home that runs no lanes never needs any of it. `require` keeps that
 * graph out of boot's import work, which is why this lives beside `daemon.ts` instead of inside it.
 */
export function createLaneManager(ctx: DaemonContext, wiring: LaneWiring): LaneManager {
	const router = ctx.router;
	if (router === undefined) throw new Error("daemon not started");
	const { config } = wiring;
	const { LaneManager: Manager } = require("../lanes/manager") as typeof import("../lanes/manager");
	return new Manager({
		wikiNotes: wiring.wikiNotes,
		recordsRepo: () => ctx.options.config.recordsRepo,
		idStart: () => ctx.options.config.idStart,
		laneForumId: () => ctx.options.config.channels.discord?.laneForumId,
		landMode: (repo) =>
			(require("../lanes/manager-pr-land") as typeof import("../lanes/manager-pr-land")).landModeOf(
				ctx.options.config,
				repo,
			),
		store: startedStore(ctx),
		channels: ctx.channels,
		clock: ctx.clock,
		timezone: config.timezone,
		log: ctx.log,
		sessionsRoot: wiring.sessionsRoot,
		route: (record) => router.route(record),
		stopWhenIdle: (originKey) => router.mailbox(originKey).stopWhenIdle(),
		pauseTurn: (originKey) => router.mailbox(originKey).pauseTurn(),
		resumePending: (originKey) => router.mailbox(originKey).resumePending(),
		sessionDirFor: (originKey) => sessionDirFor(wiring.sessionsRoot, originKey, 1),
		session: router.sessionOps(),
		...(ctx.options.pidAlive === undefined ? {} : { pidAlive: ctx.options.pidAlive }),
		...(ctx.options.attachStartedAt === undefined ? {} : { attachStartedAt: ctx.options.attachStartedAt }),
		frozen: ctx.frozen,
		// An external PR's approval goes through `ask` with the lane thread as origin (escalation channel, pointer).
		requestApproval: ({ channel, summary, detail, origin, signal }) =>
			approvalOf(ctx).ask(channel, summary, { signal, detail, origin }),
		// taskAutoLand is a live setting (`jabbu-pocket reload`); an apply code rollback holds auto-merge (`<home>/autoland.hold`).
		autoLandPolicy: () => autoLandPolicy(ctx),
		autoLandHold: () => readAutoLandHold(config.homeDir),
		// Cards mention the owner on the platform of the lane's thread.
		ownerUserId: (platform) => (platform === "discord" ? config.channels.discord?.ownerUserId : undefined),
		// A turn still starting counts as busy: `state.busy` is set only once the prompt resolves.
		laneBusy: (originKey) => router.mailbox(originKey).turnPending,
		// Like a [TASK] dispatch: the starting conversation's preset tiers win over `lanes.models`.
		laneModels: (origin) =>
			(origin === undefined || ctx.store === undefined
				? undefined
				: resolveOriginPreset(ctx.store, ctx.options.config.presets, origin)?.preset.laneModels) ??
			ctx.options.config.lanes?.models,
		ownerSilenceMinutes: () => OWNER_SILENCE_MINUTES,
		// A merged lane's non-blocking leftovers (`leftovers`) go to followups.jsonl; a closing lane's file evidence to lanes/.
		followupsFile: join(config.homeDir, "followups.jsonl"),
		lanesDir: join(config.homeDir, "lanes"),
		reviewer: wiring.reviewer,
		// The run QA (`taskAutoLand.qa`) runs in detached copies here, under the reviewer's omp setup.
		qaWorktreesDir: wiring.qaWorktreesDir,
		// Two reviews at once; the QA keeps the one-at-a-time slot it shares with the [TASK] gate.
		gateSlot: (require("../lanes/qa") as typeof import("../lanes/qa")).createGateSlot(2),
		qaSlot: wiring.qaSlot,
		// Live like `lanes.models`: a reload changes the cap for the next start (the `maxLanes` option is a test seam).
		maxLanes: () => ctx.options.maxLanes ?? ctx.options.config.lanes?.maxConcurrent,
		hostSessions: {
			ceiling: resolvedCeiling(gateOptionsFromConfig(config).hostSessionCeiling),
			onPressure: () => ctx.requestIdleSweep(),
		},
		quotaRefusal: wiring.quotaRefusal,
		extraDenyCommands: () => ctx.options.config.hostTools?.extraDenyCommands,
		...(ctx.options.hostLoad === undefined ? {} : { hostLoad: ctx.options.hostLoad }),
		...(ctx.options.statfs === undefined ? {} : { statfs: ctx.options.statfs }),
		...(ctx.options.verifyClaim === undefined ? {} : { verify: ctx.options.verifyClaim }),
		land: wiring.lander,
	});
}
