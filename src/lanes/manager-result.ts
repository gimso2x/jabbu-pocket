// Manager-owned owner-facing posts the result card, the freeze guard and reservation posts share: they only need
// `LaneManagerDeps`, so they live here and keep `manager.ts` inside its LOC limit (r66 F4).
import { renderMentions } from "../channel/port";
import { cutCodePointSafe } from "../channel/text";
import type { LaneReservation, LaneRow } from "../store/lane-rows";
import type { LaneCardView } from "./card";
import { unmention } from "./chat-text";
import { editCard, ownerOf, postCard, postInThread } from "./manager-thread-io";
import type { LaneManagerDeps, SettleOutcome } from "./manager-types";
import { tellParent } from "./parent-followup";
import { moveCardPointer } from "./proof-card-guard";
import type { buildReservationReadyMessage } from "./reservations";
import { appendFollowups } from "./scope";

/**
 * Shows how the landing ended (`meta.land`). In place on the lane's card when somebody is watching it; as a new
 * card (a notification, with the owner mention) when `fresh` — the old card then only points to the new one.
 */
export async function showLaneResult(deps: LaneManagerDeps, lane: LaneRow, fresh: boolean): Promise<void> {
	tellParent(deps, lane);
	const view: LaneCardView = { kind: "result", ownerUserId: ownerOf(deps, lane) };
	const old = lane.meta.land?.cardTs;
	if (old !== undefined && !fresh) return editCard(deps, lane, old, view);
	const cardTs = await postCard(deps, lane, view);
	if (cardTs === undefined) {
		if (old !== undefined) await editCard(deps, lane, old, view);
		return;
	}
	moveCardPointer(deps.store, lane, cardTs);
	if (old !== undefined) await editCard(deps, lane, old, { kind: "superseded" });
}

/** A tick's not-done verdict reached while frozen: the claim stays `done-claimed` for the first tick after unfreeze. */
export function heldByFreeze(deps: LaneManagerDeps, name: string, fromTick: boolean): SettleOutcome | undefined {
	if (!fromTick || deps.frozen?.() === undefined) return undefined;
	deps.log.warn("lane_verdict_held_frozen", { lane: name });
	return { text: "held while frozen" };
}

/**
 * A landing that has to send its lane back to work waits while frozen: the lane stays closed with its request, and the
 * first tick after the unfreeze judges it again and steers the lane once. `held` keeps the ticks (and a second notice)
 * off it until then. `undefined`: not frozen, go on.
 */
export async function holdReworkWhileFrozen(
	deps: LaneManagerDeps,
	held: Set<string>,
	lane: LaneRow,
	reason: string,
): Promise<string | undefined> {
	if (deps.frozen?.() === undefined) return undefined;
	const text = `🧊 ${reason}. 동결 중이라 레인에 아직 맡기지 않았습니다 — 동결이 풀리면 코어가 다시 확인하고 이어 갑니다.`;
	if (!held.has(lane.name)) {
		held.add(lane.name);
		deps.log.warn("lane_land_rework_held_frozen", { lane: lane.name, reason });
		await postInThread(deps, lane, unmention(text));
	}
	return text;
}

/** What a reservation post carries: text, plus the ready card's buttons when there are any. */
export interface LaneReservationMessage {
	text: string;
	buttons?: ReturnType<typeof buildReservationReadyMessage>["buttons"];
}

/** Posts into the reservation's thread; false when the post failed (logged), so the caller tries again next tick. */
export async function postLaneReservation(
	deps: LaneManagerDeps,
	reservation: LaneReservation,
	message: LaneReservationMessage,
): Promise<boolean> {
	const route = deps.channels.forThreadRef(reservation.threadRef);
	if (route === undefined) return false;
	try {
		await route.port.post(route.target, { ...message, text: renderMentions(message.text, route.port) });
		return true;
	} catch (error) {
		deps.log.warn("lane_reservation_post_failed", { reservation: reservation.id, error: String(error) });
		return false;
	}
}

/**
 * A merged lane's non-blocking leftovers go to the follow-up ledger (`followupsFile`), each once per lane, commit and
 * text (a landing run again adds none), and the thread gets one line when any was written. A write that fails is
 * logged: the merge stands.
 */
export async function recordFollowups(deps: LaneManagerDeps, lane: LaneRow): Promise<void> {
	const file = deps.followupsFile;
	if (file === undefined) return;
	let written: number;
	try {
		written = appendFollowups(file, lane, deps.clock.now());
	} catch (error) {
		deps.log.warn("lane_followups_failed", { lane: lane.name, error: cutCodePointSafe(String(error), 200) });
		return;
	}
	if (written === 0) return;
	deps.log.info("lane_followups_recorded", { lane: lane.name, count: written });
	await postInThread(deps, lane, `후속 ${written}건을 장부에 남김`);
}
