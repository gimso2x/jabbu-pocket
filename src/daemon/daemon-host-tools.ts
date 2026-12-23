import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseThreadRef, platformOfThreadRef } from "../core/normalize";
import { parseChatOrigin } from "../core/origin-key";
import { isLaneOrigin, isTaskOrigin } from "../core/origin-prefixes";
import { isPersonaOrigin } from "../core/persona-origin";
import type { OmpDialogAnswerer } from "../omp/driver";
import type { HostToolDef } from "../safety/host-tools";
import type { FloorsSurface } from "../safety/prompt";
import { offsetLabel } from "../time";
import { approvalOf, type DaemonContext } from "./daemon-context";
import { onboardingSurface, withOnboarding } from "./daemon-onboarding";
import { buildPresetTool } from "./daemon-preset-tool";
import { buildOpenThreadTool, isInlineChannelOrigin } from "./daemon-thread-handoff";

const lazy = <T>(id: string): T => require(id) as T;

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
		ctx.lanesAvailable &&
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

/** Host tools for `originKey` (reduced if a peer bot wrote here; non-reduced tools re-check at call time and wrap via `runHostTool`). */
export function hostToolsFor(ctx: DaemonContext, originKey: string): HostToolDef[] {
	if (isTaskOrigin(originKey)) return []; // a leftover task-worker origin runs no jabbu tools
	const reduced = hostToolSet(ctx, originKey, true);
	const allowed = new Set(reduced.map((tool) => tool.name));
	const tools = peerTouched(ctx, originKey)
		? reduced
		: hostToolSet(ctx, originKey, false).map((tool) =>
				allowed.has(tool.name) ? tool : peerGuarded(ctx, originKey, tool),
			);
	const { wrapHostTools } = lazy<typeof import("./host-tool-run")>("./host-tool-run");
	return wrapHostTools(tools, ctx.router?.mailbox(originKey), originKey, ctx.store);
}

/** `tool` refused at call time once a peer bot has written in `originKey`; the ledger is read at every call. */
function peerGuarded(ctx: DaemonContext, originKey: string, tool: HostToolDef): HostToolDef {
	return {
		...tool,
		execute: async (params, context) => {
			if (peerTouched(ctx, originKey)) {
				ctx.log.warn("host_tool_denied_peer", { origin: originKey, tool: tool.name });
				throw new Error(lazy<typeof import("../safety/host-tools")>("../safety/host-tools").PEER_TOOL_DENIED);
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
	const { buildHostTools } = lazy<typeof import("../safety/host-tools")>("../safety/host-tools");
	const { dispatchToolOf } = require("./daemon-dispatch-tool") as typeof import("./daemon-dispatch-tool");
	const turnOpRef = () => ctx.router?.mailbox(originKey).turnOpRef;
	const base = buildHostTools({
		originKey,
		channels: ctx.channels,
		broker: approvalOf(ctx),
		log: ctx.log,
		homeDir: config.homeDir,
		workspaceDir: config.workspaceDir,
		extraForbiddenPaths: () => ctx.options.config.hostTools?.extraForbiddenPaths ?? [],
		...(chatOrigin !== undefined ? { dispatchTool: dispatchToolOf(ctx, originKey) } : {}),
		...(channel === undefined ? {} : { channel }),
		// Resolved when the tool runs: the upload thread follows the origin's current conversation, not driver start.
		threadTs: () => uploadThreadTs(ctx, originKey, lane?.threadRef),
		turnOpRef,
	});
	const { lanes, store } = ctx;
	// Monitors are the owner-DM persona session's alone (`buildMonitorTools` refuses every other origin too); not
	// building them elsewhere keeps their schema off a channel or thread child's first call.
	const monitorTools =
		store && isPersonaOrigin(originKey)
			? lazy<typeof import("../monitors/tools")>("../monitors/tools").buildMonitorTools({
					originKey,
					ledger: store.monitors,
					scriptsRoot: join(config.homeDir, "scripts"),
					workspaceDir: config.workspaceDir,
					timezone: config.timezone,
					now: () => ctx.clock.now(),
					log: ctx.log,
				})
			: [];
	// A Discord chat conversation of a running daemon gets the extra tools below; another platform's the base set.
	const otherPlatform = chatOrigin !== undefined && chatOrigin.platform !== "discord";
	const laneChannel = laneChannelOf(ctx, originKey, channel);
	// The board is shared with the lanes: a context without them has no board to read or post to.
	const extra = !lanes
		? monitorTools
		: (() => {
				const lt = lazy<typeof import("../lanes/tools")>("../lanes/tools");
				const boardTools =
					store && (lane || chatOrigin)
						? lazy<typeof import("../lanes/board")>("../lanes/board").buildBoardTools(
								store,
								originKey,
								undefined,
								lanes.wakeForBoardMention.bind(lanes),
							)
						: [];
				if (lane) return [...lt.buildLaneTools(lanes, originKey), ...boardTools];
				if (channel === undefined) return [];
				const start =
					laneChannel === undefined
						? []
						: [lt.buildWorkStartTool(lanes, laneChannel, originKey, () => inlineBorrowThreadRef(ctx, originKey))];
				return [...start, ...monitorTools, ...boardTools, ...buildPresetTool(ctx, originKey)];
			})();
	const baseTools = peerTouched || otherPlatform ? base : [...base, ...extra, ...buildOpenThreadTool(ctx, originKey)];
	// The secret modal is offered to a clean Discord conversation and Discord work lanes alike (never the reduced set).
	const isDiscord =
		chatOrigin?.platform === "discord" || (lane !== undefined && platformOfThreadRef(lane.threadRef) === "discord");
	const secretTools: HostToolDef[] =
		!peerTouched && isDiscord && channel !== undefined
			? [
					lazy<typeof import("./daemon-secret-tool")>("./daemon-secret-tool").buildSecretTool(
						ctx,
						originKey,
						channel,
						() => uploadThreadTs(ctx, originKey, lane?.threadRef),
						turnOpRef,
					),
				]
			: [];
	return withOnboarding(ctx, originKey, peerTouched, [...baseTools, ...secretTools]);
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
		const { peerDialogRefusal, turnAutonomyOf } = lazy<typeof import("./host-tool-run")>("./host-tool-run");
		const refusal = peerDialogRefusal(ctx.store, mailbox, originKey, request);
		if (refusal !== undefined) return Promise.resolve(refusal);
		const opRef = mailbox?.turnOpRef;
		// Read before the flush: the turn that asked, not one that replaced it meanwhile.
		const noAutoPick = turnAutonomyOf(ctx.store, mailbox, originKey).autonomous;
		const asked = performance.now();
		const ask = async () => {
			const late = Promise.withResolvers<"late">();
			const timer = setTimeout(() => late.resolve("late"), DIALOG_FLUSH_MS);
			const flushed = await Promise.race([flush(), late.promise]);
			clearTimeout(timer);
			if (flushed === "late") ctx.log.warn("dialog_flush_late", { origin: originKey, ms: DIALOG_FLUSH_MS });
			const common = lazy<typeof import("../safety/choice-common")>("../safety/choice-common");
			const answered = lazy<typeof import("../safety/choice")>("../safety/choice").answerDialog(
				approvalOf(ctx),
				{
					originKey,
					channel,
					...(threadTs === undefined ? {} : { threadTs }),
					...(opRef === undefined ? {} : { opRef }),
					noAutoPick,
				},
				noAutoPick ? common.withElapsed(request, performance.now() - asked) : request,
				signal,
			);
			if (!noAutoPick) return answered;
			// A card that cannot be posted must not cancel the turn: omp aborts it on `cancelled`.
			return answered.catch((error: unknown) => {
				const held = common.noticeAnswer(request, common.HOLD_NOTICE);
				if (held === undefined) throw error;
				ctx.log.warn("dialog_card_failed", { origin: originKey, error: String(error) });
				return held;
			});
		};
		// Like host tools: the owner can take minutes, so stall alerts rest and `drain` counts the wait.
		return mailbox ? mailbox.trackHostTool(ask) : ask();
	};
}

/** Working directory of the omp child: the project of a work lane, the bot workspace otherwise. */
export function cwdFor(ctx: DaemonContext, originKey: string): string {
	const lane = isLaneOrigin(originKey) ? ctx.store?.getLaneByOrigin(originKey) : undefined;
	if (lane === undefined) return ctx.options.config.workspaceDir;
	if (existsSync(lane.cwd)) return lane.cwd;
	// An open lane without its worktree was damaged by hand: the live checkout must not be changed, so the child is refused.
	if (lane.status !== "closed") throw new Error(`lane_worktree_missing: ${lane.name} ${lane.cwd}`);
	// A landed or discarded lane has no worktree: its session answers later questions from the repository it was merged into.
	return lane.meta.repo ?? ctx.options.config.workspaceDir;
}
