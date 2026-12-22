import type { TurnSettledInfo } from "../core/mailbox-types";
import { isLaneOrigin } from "../core/origin-prefixes";
import type { DaemonContext } from "./daemon-context";

/** Handles turn settlement side effects: the turn's pending approval input is dropped, and an unreported work-lane utterance is recovered. */
export function handleTurnSettled(ctx: DaemonContext, info: TurnSettledInfo): void {
	ctx.broker?.dropInput(info.originKey, "turn_ended", info.opRef);
	if (!isLaneOrigin(info.originKey)) return;
	const lane = ctx.store?.getLaneByOrigin(info.originKey);
	const { evaluateUnreportedLaneTurn } = require("../lanes/turn-utterance") as typeof import("../lanes/turn-utterance");
	const evaluated = evaluateUnreportedLaneTurn(lane, info);
	if (evaluated === undefined || lane === undefined) return;
	const route = ctx.channels.forThreadRef(lane.threadRef);
	if (route === undefined) return;
	void route.port
		.post(route.target, { text: evaluated.text })
		.then(() => ctx.log.info("lane_unreported_turn_posted", { lane: lane.name, hasUtterance: evaluated.hasUtterance }))
		.catch((error: unknown) => ctx.log.warn("lane_unreported_turn_failed", { lane: lane.name, error: String(error) }));
}
