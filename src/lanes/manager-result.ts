// 결과 카드와 반영의 끝(`finishLanding`), 동결 중 보류, 예약 글처럼 여러 단계가 함께 쓰는 마무리 동작.
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { renderMentions } from "../channel/port";
import { cutCodePointSafe } from "../channel/text";
import type { LaneReservation, LaneRow } from "../store/lane-rows";
import type { LaneCardView } from "./card";
import { unmention } from "./chat-text";
import type { LaneCore } from "./core";
import { REVIEW_FILE_SUFFIXES } from "./manager-constants";
import { editCard, ownerOf, postCard, postInThread, retireStaleCards } from "./manager-thread-io";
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
	await retireStaleCards(deps, moveCardPointer(deps.store, lane, cardTs), cardTs);
}

/**
 * Draws the lane's card as the landing stands, again for as long as the lane moved while it was being drawn: a late
 * `머지 중` never stays over the result or over a card that asks again.
 */
export async function drawLandingCard(core: LaneCore, name: string, cardTs: string): Promise<void> {
	const { deps } = core;
	let drawn: string | undefined;
	for (;;) {
		const lane = deps.store.getLane(name);
		const land = lane?.meta.land;
		const now = JSON.stringify([lane?.status, land?.state, land?.requestedBy, land?.cardTs]);
		if (lane === undefined || now === drawn) return;
		drawn = now;
		const ownerUserId = ownerOf(deps, lane);
		let view: LaneCardView = { kind: "result", ownerUserId };
		if (lane.status !== "closed" || land?.cardTs !== cardTs) view = { kind: "superseded" };
		else if (land.state === "pending" && land.requestedBy !== undefined)
			view = { kind: "merging", queued: deps.laneBusy?.(lane.originKey) === true };
		else if (land.state === "pending")
			view = { kind: "ask", ownerUserId, skipped: land.autoLandHeld === undefined ? undefined : [land.autoLandHeld] };
		await editCard(deps, lane, cardTs, view);
	}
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
async function recordFollowups(deps: LaneManagerDeps, lane: LaneRow): Promise<void> {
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

/** `text` with every RegExp metacharacter escaped, so a lane id is matched literally. */
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Removes the lane's review files (`<reviewsDir>/<laneId>-<12 hex>.diff`, `.omp.yml` and the
 * `.cwd` directories); the match is anchored to the file shape, so dropping `foo` never takes `foo-bar`'s
 * files. A missing one is no error, a failure is logged.
 */
export function dropReviewFiles(core: LaneCore, lane: LaneRow): void {
	const dir = core.deps.reviewer?.reviewsDir;
	if (dir === undefined) return;
	const suffix = REVIEW_FILE_SUFFIXES.map((suffix) => escapeRegExp(suffix.slice(1))).join("|");
	const reviewFile = new RegExp(`^${escapeRegExp(lane.meta.laneId ?? lane.name)}-[0-9a-f]{12}\\.(?:${suffix})$`);
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT")
			core.deps.log.warn("lane_review_files_unreadable", { lane: lane.name, error: String(error) });
		return;
	}
	for (const entry of entries) {
		if (!reviewFile.test(entry)) continue;
		try {
			rmSync(join(dir, entry), { force: true, recursive: true });
		} catch (error) {
			core.deps.log.warn("lane_review_file_remove_failed", { lane: lane.name, file: entry, error: String(error) });
		}
	}
}

/**
 * The one end of a landing: wiki note, review files, thread messages, result card, leftovers. `end` names what differs
 * between the ways there: a merge not pushed yet and a discard write no `note`, only merged work has `followups`, a push
 * seen later had its review files dropped by its merge, and `fresh` posts a new card. `cleanUp` is the worktree removal of
 * a merge made outside: it writes the note itself, before the worktree goes, and returns the row as it then is.
 */
export async function finishLanding(
	core: LaneCore,
	lane: LaneRow,
	end: {
		note?: boolean;
		cleanUp?: (note: () => Promise<void> | undefined) => Promise<LaneRow | undefined>;
		reviewFiles?: boolean;
		followups?: boolean;
		fresh?: boolean;
	},
): Promise<void> {
	const note = () => core.deps.wikiNotes?.laneLanded(lane);
	if (end.note) await note();
	const row = end.cleanUp === undefined ? lane : await end.cleanUp(note);
	if (end.reviewFiles) dropReviewFiles(core, row ?? lane);
	if (row === undefined) return;
	await showLaneResult(core.deps, await core.sync(row, "transition"), end.fresh === true);
	if (end.followups) await recordFollowups(core.deps, row);
}
