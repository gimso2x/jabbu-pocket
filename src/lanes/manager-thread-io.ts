import type { ActionButton, MessageRef } from "../channel/port";
import { parseThreadRef, platformOfThreadRef } from "../core/normalize";
import { typicalLaneDuration } from "../store/turn-duration";
import { cardMessage } from "../tasks/notify";
import { buildLaneOutcomeCard, type LaneCardView } from "./card";
import { laneCost } from "./cost";
import type { LaneManagerDeps } from "./manager-types";
import { uncertainCount } from "./send-fence";
import type { LaneRow } from "./status";

/** Stateless thread and card input/output of the lane manager: reads `deps` only, logs failures, never throws. */

/** Archives the thread started from `ref` where the platform has such a state; a failure is logged, never thrown. */
export async function archiveThreadOf(deps: LaneManagerDeps, ref: MessageRef, lane: string): Promise<void> {
	const { channels, log } = deps;
	try {
		const port = channels.portFor(ref.conversationId);
		await port.archiveThread?.(ref);
	} catch (error) {
		log.warn("lane_thread_archive_failed", { lane, error: String(error) });
	}
}

/**
 * Archives a closed forum lane's post once its landing is final (`landed`/`discarded`) and its result card is up.
 * Not in `#close`: an archived thread blocks the Outcome card's buttons, and the card post after `#close` would
 * auto-unarchive it; and not before the follow-ups are recorded, for the same reason. A lane whose final card
 * never posted stays visible instead of being hidden. Failures are logged by `archiveThreadOf`, never thrown.
 */
export async function archiveForumPost(deps: LaneManagerDeps, lane: LaneRow): Promise<void> {
	const current = deps.store.getLane(lane.name) ?? lane;
	if (current.meta.forumPost !== true) return;
	const state = current.meta.land?.state;
	if (state !== "landed" && state !== "discarded") return;
	if (current.meta.land?.cardTs === undefined) return;
	const parsed = parseThreadRef(current.threadRef);
	if (parsed === undefined) return;
	await archiveThreadOf(
		deps,
		{
			platform: deps.channels.portFor(parsed.channel).platform,
			conversationId: parsed.channel,
			messageId: parsed.threadTs,
		},
		lane.name,
	);
}

/** A message with buttons in the lane's thread; a failure is logged, never thrown. */
export async function postInThreadWith(
	deps: LaneManagerDeps,
	lane: LaneRow,
	message: { text: string; buttons: readonly ActionButton[] },
): Promise<void> {
	const route = deps.channels.forThreadRef(lane.threadRef);
	if (route === undefined) return;
	try {
		await route.port.post(route.target, message);
	} catch (error) {
		deps.log.warn("lane_thread_post_failed", { lane: lane.name, error: String(error) });
	}
}

/** One plain line in the lane's thread (warnings); `true` when it went up, `false` with no route or on failure (logged). */
export async function postInThread(deps: LaneManagerDeps, lane: LaneRow, text: string): Promise<boolean> {
	const route = deps.channels.forThreadRef(lane.threadRef);
	if (route === undefined) return false;
	try {
		await route.port.post(route.target, { text });
		return true;
	} catch (error) {
		deps.log.warn("lane_thread_post_failed", { lane: lane.name, error: String(error) });
		return false;
	}
}

/** The owner to mention on the lane's cards: the one configured for the platform of the lane's thread. */
export function ownerOf(deps: LaneManagerDeps, lane: LaneRow): string | undefined {
	return ownerOfThread(deps, lane.threadRef);
}

export function ownerOfThread(deps: LaneManagerDeps, threadRef: string): string | undefined {
	const owner = deps.ownerUserId;
	if (typeof owner !== "function") return owner;
	const platform = platformOfThreadRef(threadRef);
	return platform === undefined ? undefined : owner(platform);
}

/**
 * Link to the lane's thread where it is not the conversation the lane was asked from (a platform whose threads are
 * opened apart, Discord); `undefined` when the platform has none or when the lookup fails (logged).
 */
export async function threadLink(deps: LaneManagerDeps, lane: LaneRow): Promise<string | undefined> {
	const parsed = parseThreadRef(lane.threadRef);
	const route = parsed === undefined ? undefined : deps.channels.forConversation(parsed.channel);
	if (parsed === undefined || route?.port.openThread === undefined) return undefined;
	try {
		return await route.port.permalink({
			platform: route.port.platform,
			conversationId: parsed.channel,
			messageId: parsed.threadTs,
			threadId: parsed.threadTs,
		});
	} catch (error) {
		deps.log.warn("lane_permalink_failed", { lane: lane.name, error: String(error) });
		return undefined;
	}
}

/** A rework card names how long lanes take (nothing under 10 closed lanes); a lane with parked rows counts them. */
export function dressed(deps: LaneManagerDeps, lane: LaneRow, view: LaneCardView): LaneCardView {
	const typical = view.kind === "rework" ? typicalLaneDuration(deps.store, deps.log) : undefined;
	const uncertain = uncertainCount(deps.store, lane.originKey);
	return { ...view, ...(typical === undefined ? {} : { typical }), ...(uncertain === 0 ? {} : { uncertain }) };
}

/** Augments a card view with the lane worker session's cost totals; on failure — or for a remote lane, whose cost
 * is unknown here — leaves cost undefined (and logs lane_cost_failed on failure). */
export async function withCost(deps: LaneManagerDeps, lane: LaneRow, view: LaneCardView): Promise<LaneCardView> {
	if (view.cost !== undefined) return view;
	try {
		const totals = await laneCost(lane, deps.remoteLane);
		return totals === undefined ? view : { ...view, cost: { usd: totals.costTotal, calls: totals.calls } };
	} catch (error) {
		deps.log.warn("lane_cost_failed", { lane: lane.name, error: String(error) });
		return view;
	}
}

/** Posts a card into the lane's thread; the message id, or `undefined` when the post failed (logged). */
export async function postCard(deps: LaneManagerDeps, lane: LaneRow, view: LaneCardView): Promise<string | undefined> {
	const route = deps.channels.forThreadRef(lane.threadRef);
	if (route === undefined) return undefined;
	try {
		const costed = await withCost(deps, lane, view);
		const card = buildLaneOutcomeCard(lane, dressed(deps, lane, costed), deps.boardUrl?.());
		return (await route.port.post(route.target, cardMessage(card, route.port))).messageId;
	} catch (error) {
		deps.log.warn("lane_card_post_failed", { lane: lane.name, error: String(error) });
		return undefined;
	}
}

/** Redraws a posted card in place (an edit without buttons removes the ones it had). Failures are logged. */
export async function editCard(
	deps: LaneManagerDeps,
	lane: LaneRow,
	cardTs: string,
	view: LaneCardView,
): Promise<void> {
	const route = deps.channels.forThreadRef(lane.threadRef);
	if (route === undefined) return;
	try {
		const costed = await withCost(deps, lane, view);
		const card = buildLaneOutcomeCard(lane, dressed(deps, lane, costed), deps.boardUrl?.());
		await route.port.edit(
			{
				platform: route.port.platform,
				conversationId: route.target.conversationId,
				messageId: cardTs,
				...(route.target.threadId === undefined ? {} : { threadId: route.target.threadId }),
			},
			cardMessage({ ...card, buttons: card.buttons ?? [] }, route.port),
		);
	} catch (error) {
		deps.log.warn("lane_card_edit_failed", { lane: lane.name, error: String(error) });
	}
}

/** Retires a lane's older Outcome cards at the pointer line so only the newest card keeps buttons; failures are logged. */
export async function retireStaleCards(deps: LaneManagerDeps, lane: LaneRow, keepCardTs: string): Promise<void> {
	for (const ts of new Set(lane.meta.guard?.retiredCardTs ?? []))
		if (ts !== keepCardTs) await editCard(deps, lane, ts, { kind: "superseded" });
}
