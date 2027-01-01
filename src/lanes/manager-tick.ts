// 주기 작업 한 번: 미뤄진 판정, 끊긴 일 되살리기, 반영과 예약 이어 가기.
import { errorFields } from "../channel/text";
import { pidAlive } from "../lock";
import { processStartedAt, startedAtMatches } from "../proc-start";
import type { LaneCore } from "./core";
import { CLAIM_GRACE_MS, PR_CUT_BY_RESTART } from "./manager-constants";
import { tickLanding, tickPrLand } from "./manager-landing";
import { detachLane } from "./manager-lifecycle";
import { tickReservations } from "./manager-reservations";
import { settleInBackground } from "./manager-settle";
import { postInThread } from "./manager-thread-io";
import { closeIfLandedOutside, isUnlanded, markPushedOutside } from "./outside-landing";
import { tickOwnerSilence } from "./owner-silence";
import { tickLanes } from "./tick-lanes";

/**
 * Periodic work: start the verdict of claims older than the grace period (not awaited — a check or an approval card
 * of one lane never holds the others), then reconcile the messages of every lane not being judged (`tickLanes`: a settled
 * closed lane is not read). Its rows are reused for the reconcile. A lane being judged is left alone this tick: its verdict draws its own transition, and the next tick reconciles the rest.
 */
export async function tickAll(core: LaneCore): Promise<void> {
	const frozen = core.deps.frozen?.() !== undefined; // frozen: no orphan take-back, PR tracking, cleanup or reservation card
	if (!frozen) core.reworkHeld.clear();
	if (!frozen) await takeBackOrphans(core);
	const now = core.deps.clock.now();
	for (const lane of tickLanes(core.deps.store, now)) {
		try {
			if (core.held("settling", lane)) continue;
			const claim = lane.meta.claim;
			const next = core.nextSettleAt.get(lane.name);
			if (next !== undefined && (lane.status !== "done-claimed" || claim?.claimedAt !== next.claimedAt))
				core.nextSettleAt.delete(lane.name);
			// Timed-out checks are run again only a grace after their last run (one 300 s run per tick would stall it).
			// Frozen: the deferred verdict waits. A not-done now could not be steered and would never be judged again.
			if (
				lane.status === "done-claimed" &&
				claim &&
				now - claim.claimedAt >= CLAIM_GRACE_MS &&
				(lane.meta.checks?.inconclusive === undefined ||
					now - lane.meta.checks?.inconclusive.lastAt >= CLAIM_GRACE_MS) &&
				(core.nextSettleAt.get(lane.name)?.at ?? now) <= now &&
				!frozen
			) {
				core.nextSettleAt.delete(lane.name);
				settleInBackground(core, lane.name, true);
				continue;
			}
			// An `asking` publish no process runs any more (a forced stop): held, so the owner can publish again.
			if (lane.meta.pr?.state === "asking" && !core.held("landing", lane) && !core.publishing.has(lane.name)) {
				const held = core.patchPr(
					lane.name,
					{ state: "held", reason: PR_CUT_BY_RESTART },
					{ event: "pr_held", detail: PR_CUT_BY_RESTART },
				);
				await core.redrawCard(held);
				await core.sync(held, "tick");
				continue;
			}
			if (!frozen) core.prWatch.tick(lane, now);
			tickPrLand(core, lane);
			await tickOwnerSilence(core.deps, lane, now, {
				send: (text) => core.send(lane.name, "silence", text),
				post: (text) => postInThread(core.deps, lane, text),
			});
			await core.sync(lane, "tick");
			await tickLanding(core, lane);
			if (!frozen && (lane.status === "not-done" || isUnlanded(lane))) await closeIfLandedOutside(core, lane.name, now);
			if (lane.meta.land?.state === "merged-not-pushed") await markPushedOutside(core, lane.name);
		} catch (error) {
			core.deps.log.error("lane_tick_failed", { lane: lane.name, ...errorFields(error) });
		}
	}
	try {
		if (!frozen) await tickReservations(core);
	} catch (error) {
		core.deps.log.error("lane_reservation_tick_failed", { ...errorFields(error) });
	}
}

/** An attached lane whose `jabbu-pocket lanes attach` process is gone (killed terminal, restart of this host) is taken back. */
async function takeBackOrphans(core: LaneCore): Promise<void> {
	const alive = core.deps.pidAlive ?? pidAlive;
	const startedAt = core.deps.attachStartedAt ?? processStartedAt;
	for (const lane of tickLanes(core.deps.store, core.deps.clock.now(), false)) {
		const attach = lane.meta.attach;
		if (attach === undefined || core.held("attaching", lane)) continue;
		// A pid reused after the attach reports a start later than the attach: not the terminal holding the lane.
		if (alive(attach.pid) && startedAtMatches(attach.pid, attach.pidStartedAt ?? attach.at, startedAt)) continue;
		try {
			core.deps.log.warn("lane_attach_orphaned", { lane: lane.name, pid: attach.pid });
			await detachLane(core, lane.name, { sessionFile: attach.sessionFile, newFiles: [], by: "orphan" });
		} catch (error) {
			core.deps.log.error("lane_attach_orphan_failed", { lane: lane.name, ...errorFields(error) });
		}
	}
}
