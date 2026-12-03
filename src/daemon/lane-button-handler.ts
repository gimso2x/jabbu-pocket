import { WEB_OWNER_USER_ID } from "../config-web";
import { type LaneAction, parseLaneActionId } from "../lanes/card";
import { consumeLaneStop, isStaleLaneCardAction, parseLaneStopActionId } from "../lanes/proof-card-guard";
import type { DaemonContext } from "./daemon-context";

export interface ButtonActionInput {
	actionId: string;
	userId: string;
	channel?: string;
	messageTs?: string;
	replyEphemeral?: (text: string) => void;
}

/** Defense-in-depth owner verification for lane and `[TASK]` card actions (`#473`). */
export function isOwnerAction(ctx: DaemonContext, channel: string | undefined, userId: string): boolean {
	const platform = channel === undefined ? undefined : ctx.channels.forConversation(channel)?.port.platform;
	const { discord, web } = ctx.options.config.channels;
	const expected =
		platform === "discord"
			? discord?.ownerUserId
			: platform === "web"
				? web?.enabled
					? WEB_OWNER_USER_ID
					: undefined
				: (discord?.ownerUserId ?? (web?.enabled ? WEB_OWNER_USER_ID : undefined));
	return expected !== undefined && userId === expected;
}

async function stripClickedButtons(
	ctx: DaemonContext,
	laneName: string,
	channel: string | undefined,
	messageTs: string | undefined,
	text: string,
): Promise<void> {
	const port = channel === undefined ? undefined : ctx.channels.forConversation(channel)?.port;
	if (port === undefined || channel === undefined || messageTs === undefined) return;
	await port
		.edit({ platform: port.platform, conversationId: channel, messageId: messageTs }, { text, buttons: [] })
		.catch((error: unknown) => ctx.log.warn("lane_card_edit_failed", { lane: laneName, error: String(error) }));
}

async function replyLaneThread(ctx: DaemonContext, name: string, text: string): Promise<void> {
	const lane = ctx.store?.getLane(name);
	const route = lane === undefined ? undefined : ctx.channels.forThreadRef(lane.threadRef);
	if (route === undefined) return;
	await route.port
		.post(route.target, { text })
		.catch((error: unknown) => ctx.log.warn("lane_button_reply_failed", { lane: name, error: String(error) }));
}

async function executeLaneAction(ctx: DaemonContext, action: LaneAction): Promise<void> {
	const lanes = ctx.lanes;
	if (lanes === undefined) return;
	const { kind, name } = action;
	const outcome =
		action.kind === "session"
			? await lanes.pickSession(name, action.index)
			: kind === "merge"
				? await lanes.requestLand(name, "owner")
				: kind === "discard"
					? await lanes.discard(name)
					: kind === "publish"
						? await lanes.requestPublish(name)
						: kind === "hold"
							? await lanes.hold(name)
							: kind === "pause"
								? await lanes.pause(name, "button")
								: await lanes.resume(name, "button");
	ctx.log.info(outcome.handled ? `lane_${kind}_requested` : `lane_${kind}_ignored`, { lane: name });
	if (kind === "pause" || kind === "resume" || kind === "session") {
		await replyLaneThread(ctx, name, outcome.text);
		return;
	}
	if (!outcome.handled) await replyLaneThread(ctx, name, `⚠️ ${outcome.text}`);
}

/**
 * Matches and handles `jabbu:lane:*` card/status/alert button clicks synchronously so non-matching IDs return
 * `undefined` and fall through to other action handlers.
 */
export function routeLaneButtonAction(ctx: DaemonContext, input: ButtonActionInput): Promise<void> | undefined {
	const stopAction = parseLaneStopActionId(input.actionId);
	const laneAction = stopAction === undefined ? parseLaneActionId(input.actionId) : undefined;
	if (stopAction === undefined && laneAction === undefined) return undefined;
	return handleMatchedLaneAction(ctx, input, stopAction, laneAction);
}

async function handleMatchedLaneAction(
	ctx: DaemonContext,
	input: ButtonActionInput,
	stopAction: ReturnType<typeof parseLaneStopActionId>,
	laneAction: LaneAction | undefined,
): Promise<void> {
	const name = stopAction?.name ?? laneAction?.name ?? "";
	const kind = stopAction !== undefined ? "stop" : (laneAction?.kind ?? "unknown");
	if (!isOwnerAction(ctx, input.channel, input.userId)) {
		ctx.log.info("lane_button_non_owner_ignored", { lane: name, kind, user: input.userId });
		input.replyEphemeral?.("오너만 이 버튼을 누를 수 있습니다.");
		return;
	}
	const lanes = ctx.lanes;
	const store = ctx.store;
	const lane = store?.getLane(name);
	if (lanes === undefined || store === undefined || lane === undefined) {
		ctx.log.info(`lane_${kind}_ignored`, { lane: name, reason: "not_found" });
		await stripClickedButtons(ctx, name, input.channel, input.messageTs, `⚠️ 이 레인을 찾을 수 없음 (${name})`);
		return;
	}
	if (stopAction !== undefined) {
		const consumed = consumeLaneStop(store, name, stopAction.runSeq);
		if (!consumed.ok) {
			ctx.log.info("lane_stop_ignored", { lane: name, runSeq: stopAction.runSeq, reason: consumed.reason });
			await stripClickedButtons(ctx, name, input.channel, input.messageTs, `⚠️ ${consumed.message}`);
			return;
		}
		const outcome = await lanes.pause(name, "button");
		ctx.log.info("lane_stop_requested", { lane: name, runSeq: stopAction.runSeq, handled: outcome.handled });
		await stripClickedButtons(ctx, name, input.channel, input.messageTs, `⏹ ${outcome.text}`);
		await replyLaneThread(ctx, name, outcome.text);
		return;
	}
	if (laneAction === undefined) return;
	const staleReason = isStaleLaneCardAction(lane, laneAction.kind, input.messageTs);
	if (staleReason !== undefined) {
		ctx.log.info(`lane_${laneAction.kind}_stale_ignored`, { lane: name, messageTs: input.messageTs });
		await stripClickedButtons(ctx, name, input.channel, input.messageTs, `⚠️ ${staleReason}`);
		return;
	}
	await executeLaneAction(ctx, laneAction);
}
