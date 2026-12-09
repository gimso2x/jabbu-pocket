import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseThreadRef, platformOfThreadRef } from "../core/normalize";
import { parseChatOrigin } from "../core/origin-key";
import { buildBoardTools } from "../lanes/board";
import { isLaneOrigin, isTaskOrigin } from "../lanes/status";
import { buildLaneTools, buildWorkStartTool } from "../lanes/tools";
import { buildMonitorTools, isPersonaOrigin } from "../monitors/tools";
import type { OmpDialogAnswerer } from "../omp/driver";
import { answerDialog } from "../safety/choice";
import { buildHostTools, type HostToolDef, PEER_TOOL_DENIED } from "../safety/host-tools";
import type { FloorsSurface } from "../safety/prompt";
import type { HerdrPromptInput } from "../store/db-rows";
import { offsetLabel } from "../time";
import { diskHeadroom, resolvedCeiling } from "../turn/host-resources";
import { approvalOf, type DaemonContext } from "./daemon-context";
import { onboardingSurface, withOnboarding } from "./daemon-onboarding";
import { taskMailboxPort, taskOfOrigin } from "./daemon-task-resume";
import { buildOpenThreadTool, isInlineChannelOrigin } from "./daemon-thread-handoff";
import { autonomousDialogAnswer, isAutonomousDialogRefused, wrapHostTools } from "./host-tool-run";
import { inlineBorrowThreadRef, laneChannelOf, uploadThreadTs } from "./thread-target";

/** Longest wait for the recorded deliveries before a dialog card goes out anyway. */
const DIALOG_FLUSH_MS = 10_000;

/**
 * A peer bot has written in this origin: a child started from now on gets the reduced host tool set (and is told so);
 * a running child keeps its list, and `hostToolsFor`'s call-time guard reads this at every call. Read from the ledger.
 */
export function peerTouched(ctx: DaemonContext, originKey: string): boolean {
	return ctx.store?.originHasPeerInbound(originKey) === true;
}

/**
 * What the floors prompt of `originKey` must know beyond the key: a lane session's thread platform (its upload
 * tool), whether a Discord DM is without lanes for want of `channels.discord.laneChannelId`, and the peer bots of a
 * chat origin's platform with their mention tokens.
 */
export function floorsSurfaceFor(ctx: DaemonContext, originKey: string): FloorsSurface {
	const lane = isLaneOrigin(originKey) ? ctx.store?.getLaneByOrigin(originKey) : undefined;
	const lanePlatform = lane === undefined ? undefined : platformOfThreadRef(lane.threadRef);
	if (lanePlatform !== undefined) return { lanePlatform, laneCwd: cwdFor(ctx, originKey) };
	// A persona session's monitor line quotes the bot's zone and the offset in force when it starts.
	const { config } = ctx.options;
	const timezone = isPersonaOrigin(originKey)
		? { timezone: { name: config.timezone, offset: offsetLabel(ctx.clock.now(), config.timezone) } }
		: {};
	const ref = parseChatOrigin(originKey);
	const noLaneChannel =
		ref?.platform === "discord" &&
		ctx.lanes !== undefined &&
		isPersonaOrigin(originKey) &&
		laneChannelOf(ctx, originKey, ref.conversationId) === undefined &&
		!peerTouched(ctx, originKey);
	// The peer bots of the conversation's platform in its mention syntax (Discord's `channels.discord.peerBots`; none elsewhere).
	const peerBots = ref?.platform === "discord" ? config.channels.discord?.peerBots : undefined;
	const port = ctx.options.channels.find((binding) => binding.port.platform === ref?.platform)?.port;
	const peers =
		peerBots === undefined || peerBots.length === 0 || port === undefined
			? {}
			: { peers: peerBots.map((peer) => ({ name: peer.name, mention: port.mentionUser(peer.userId) })) };
	const surface: FloorsSurface = { ...timezone, ...peers, ...onboardingSurface(ctx, originKey) };
	if (noLaneChannel) surface.noLaneChannel = true;
	if (isInlineChannelOrigin(ctx, originKey) && !peerTouched(ctx, originKey)) surface.inlineChannel = true;
	return surface;
}

/**
 * Host tools for the omp child of `originKey`, fixed for the child's life. A child started after a peer bot wrote
 * here gets the reduced set. A child started before keeps the full set (no restart, no prompt-cache rewrite), and
 * every tool missing from the reduced set re-reads the ledger when it runs: once a peer row exists it throws
 * instead of running. Each call runs through `runHostTool`: no stall alert while the child waits on the host (an
 * approval click can take minutes), `drain` counts it, and its process calls are audited under the running turn.
 */
export function hostToolsFor(ctx: DaemonContext, originKey: string): HostToolDef[] {
	if (isTaskOrigin(originKey)) return []; // a [TASK] worker has no jabbu tools: its board is PROGRESS.md
	const reduced = hostToolSet(ctx, originKey, true);
	const allowed = new Set(reduced.map((tool) => tool.name));
	const tools = peerTouched(ctx, originKey)
		? reduced
		: hostToolSet(ctx, originKey, false).map((tool) =>
				allowed.has(tool.name) ? tool : peerGuarded(ctx, originKey, tool),
			);
	return wrapHostTools(tools, ctx.router?.mailbox(originKey), originKey, ctx.store);
}

/** `tool` refused at call time once a peer bot has written in `originKey`; the ledger is read at every call. */
function peerGuarded(ctx: DaemonContext, originKey: string, tool: HostToolDef): HostToolDef {
	return {
		...tool,
		execute: async (params, context) => {
			if (peerTouched(ctx, originKey)) {
				ctx.log.warn("host_tool_denied_peer", { origin: originKey, tool: tool.name });
				throw new Error(PEER_TOOL_DENIED);
			}
			return tool.execute(params, context);
		},
	};
}

/** The host tool set of `originKey`, with (`peerTouched`) or without a peer bot; `hostToolsFor` builds both from here. */
function hostToolSet(ctx: DaemonContext, originKey: string, peerTouched: boolean): HostToolDef[] {
	const { config } = ctx.options;
	const lane = isLaneOrigin(originKey) ? ctx.store?.getLaneByOrigin(originKey) : undefined;
	const chatOrigin = parseChatOrigin(originKey);
	const channel = lane ? parseThreadRef(lane.threadRef)?.channel : chatOrigin?.conversationId;
	// With a peer bot in the conversation only file upload, approval and dispatch remain (no lane or monitor tools).
	const base = buildHostTools({
		originKey,
		channels: ctx.channels,
		broker: approvalOf(ctx),
		log: ctx.log,
		homeDir: config.homeDir,
		workspaceDir: config.workspaceDir,
		extraForbiddenPaths: () => ctx.options.config.hostTools?.extraForbiddenPaths ?? [],
		...(chatOrigin !== undefined ? { ompExecutable: config.ompExecutable } : {}),
		...(config.promptLanguage === undefined ? {} : { promptLanguage: config.promptLanguage }),
		...(config.ompProfile === undefined ? {} : { ompProfile: config.ompProfile }),
		...(config.ompConfigOverlay === undefined ? {} : { ompConfigOverlay: config.ompConfigOverlay }),
		...(channel === undefined ? {} : { channel }),
		dispatchPool: () => ctx.options.config.dispatchPool,
		dispatchHosts: () => ctx.options.config.dispatchHosts,
		laneLand: () => ctx.options.config.lanes?.land,
		...(config.workerOmpArgs === undefined ? {} : { workerOmpArgs: config.workerOmpArgs }),
		// A live setting like the lane manager's: each new [TASK] reads the config the last reload left.
		laneModels: () => ctx.options.config.lanes?.models,
		workerAgy: () => ctx.options.config.workerAgy,
		...(config.herdrBoard === undefined ? {} : { herdrBoard: config.herdrBoard }),
		...(config.herdr === undefined ? {} : { herdr: config.herdr }),
		frozen: ctx.frozen,
		...(ctx.store === undefined
			? {}
			: {
					tasks: {
						ledger: ctx.store.tasks,
						threadRef: () =>
							ctx.router?.mailbox(originKey).state.threadRef ?? ctx.store?.latestInboundThread(originKey),
						rootText: (threadRef: string) => ctx.store?.getInbound(threadRef)?.textRef,
						channels: ctx.channels,
						headless: taskMailboxPort(ctx),
						now: () => ctx.clock.now(),
						timezone: config.timezone,
						...(config.promptLanguage === undefined ? {} : { promptLanguage: config.promptLanguage }),
						...(config.ompProfile === undefined ? {} : { ompProfile: config.ompProfile }),
						idStart: () => ctx.options.config.idStart, // live: each new [TASK] reads it
						...(config.recordsRepo === undefined ? {} : { recordsRepo: config.recordsRepo }),
						...(ctx.options.statfs === undefined
							? {}
							: { diskHeadroom: (path: string) => diskHeadroom(path, ctx.options.statfs) }),
						...(ctx.options.hostLoad === undefined ? {} : { hostLoad: ctx.options.hostLoad }),
						hostSessions: {
							ceiling: resolvedCeiling(ctx.options.config.hostSessionCeiling),
							onPressure: () => ctx.requestIdleSweep(),
						},
						...(ctx.quotaRefusal === undefined ? {} : { quotaRefusal: ctx.quotaRefusal }),
					},
					recordPrompt: (input: HerdrPromptInput) => ctx.store?.recordHerdrPrompt(input),
				}),
		// Resolved when the tool runs: the upload thread follows the origin's current conversation, not driver start.
		threadTs: () => uploadThreadTs(ctx, originKey, lane?.threadRef),
	});
	const { lanes, store } = ctx;
	const monitorTools = store
		? buildMonitorTools({
				originKey,
				ledger: store.monitors,
				scriptsRoot: join(config.homeDir, "scripts"),
				workspaceDir: config.workspaceDir,
				timezone: config.timezone,
				now: () => ctx.clock.now(),
				log: ctx.log,
			})
		: [];
	// Discord conversations get monitors (and lanes where a lane can open); another platform's the base set.
	const otherPlatform = chatOrigin !== undefined && chatOrigin.platform !== "discord";
	const laneChannel = laneChannelOf(ctx, originKey, channel);
	const boardTools =
		store && (lane || chatOrigin)
			? buildBoardTools(store, originKey, undefined, lanes?.wakeForBoardMention.bind(lanes))
			: [];
	const startTool =
		lanes && !lane && channel !== undefined && laneChannel !== undefined
			? [buildWorkStartTool(lanes, laneChannel, originKey, () => inlineBorrowThreadRef(ctx, originKey))]
			: [];
	const extra = !lanes
		? [...monitorTools, ...boardTools]
		: lane
			? [...buildLaneTools(lanes, originKey), ...boardTools]
			: channel === undefined
				? []
				: [...startTool, ...monitorTools, ...boardTools];
	const tools = peerTouched || otherPlatform ? base : [...base, ...extra, ...buildOpenThreadTool(ctx, originKey)];
	return withOnboarding(ctx, originKey, peerTouched, tools);
}

/** Dialogs (select/confirm/input/editor/ask) as thread cards; `flush` runs first up to `DIALOG_FLUSH_MS`. */
export function answerDialogsFor(
	ctx: DaemonContext,
	originKey: string,
	flush: () => Promise<void>,
): OmpDialogAnswerer | undefined {
	const lane = isLaneOrigin(originKey) ? ctx.store?.getLaneByOrigin(originKey) : undefined;
	const channel = lane ? parseThreadRef(lane.threadRef)?.channel : parseChatOrigin(originKey)?.conversationId;
	if (channel === undefined) return undefined;
	return (request, signal) => {
		const threadTs = uploadThreadTs(ctx, originKey, lane?.threadRef);
		const mailbox = ctx.router?.mailbox(originKey);
		if (isAutonomousDialogRefused(ctx.store, mailbox, originKey, request.method)) {
			ctx.log.info("dialog_refused_autonomous", { origin: originKey, method: request.method });
			return Promise.resolve(autonomousDialogAnswer(request));
		}
		const opRef = mailbox?.turnOpRef;
		const ask = async () => {
			const late = Promise.withResolvers<"late">();
			const timer = setTimeout(() => late.resolve("late"), DIALOG_FLUSH_MS);
			const flushed = await Promise.race([flush(), late.promise]);
			clearTimeout(timer);
			if (flushed === "late") ctx.log.warn("dialog_flush_late", { origin: originKey, ms: DIALOG_FLUSH_MS });
			return answerDialog(
				approvalOf(ctx),
				{
					originKey,
					channel,
					...(threadTs === undefined ? {} : { threadTs }),
					...(opRef === undefined ? {} : { opRef }),
				},
				request,
				signal,
			);
		};
		// Like host tools: the owner can take minutes, so stall alerts rest and `drain` counts the wait.
		return mailbox ? mailbox.trackHostTool(ask) : ask();
	};
}

/** Working directory of the omp child: a [TASK] worker's worktree, the project of a work lane, the bot workspace otherwise. */
export function cwdFor(ctx: DaemonContext, originKey: string): string {
	const task = taskOfOrigin(ctx.store?.tasks, originKey);
	if (task !== undefined) return task.worktree;
	const lane = isLaneOrigin(originKey) ? ctx.store?.getLaneByOrigin(originKey) : undefined;
	if (lane === undefined) return ctx.options.config.workspaceDir;
	if (existsSync(lane.cwd)) return lane.cwd;
	// An open lane without its worktree was damaged by hand: the live checkout must not be changed, so the child is refused.
	if (lane.status !== "closed") throw new Error(`lane_worktree_missing: ${lane.name} ${lane.cwd}`);
	// A landed or discarded lane has no worktree: its session answers later questions from the repository it was merged into.
	return lane.meta.repo ?? ctx.options.config.workspaceDir;
}
