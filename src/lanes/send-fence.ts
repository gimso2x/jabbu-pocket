// The fence of a lane's core steers. An inbound row of the lane's origin parked as `uncertain` (its delivery outcome
// is unknown, so the mailbox never replays it) holds every core-authored message of that lane — nothing new is steered
// into a session whose last input may or may not have run — until the owner clears the rows with `/queue retry|close`.
// The mailbox's own paths (the one-time `uncertain:<id>` notice, `/queue`) are not touched.

import { errorFields } from "../channel/text";
import { COMMAND_TEXT } from "../core/types";
import type { Store } from "../store/db";
import type { LaneRow } from "../store/lane-rows";
import type { LaneManagerDeps } from "./manager-types";

/** The store slice the fence reads. */
export type FenceStore = Pick<Store, "listInbound">;

/**
 * Inbound rows of `originKey` parked as `uncertain`: what `/queue retry|close` clears. 0 when there are none; rows of
 * other origins and in other states do not count.
 */
export function uncertainCount(store: FenceStore, originKey: string): number {
	return store.listInbound({ originKey, state: "uncertain" }).length;
}

/**
 * The first line of a lane card whose origin has `count` parked rows: what is held (the core steers nothing into the
 * lane meanwhile) and where the owner clears it. Mirrors the mailbox's one-time notice, which names the same command.
 */
export function uncertainLine(count: number): string {
	return `⚠️ 전달 불확실 ${count}건 — 코어 발신 보류 중 · \`${COMMAND_TEXT.queue}\`에서 \`retry <번호>\` 또는 \`close <번호>\``;
}

/**
 * Holds a core send of `kind` into `lane` while its origin has parked rows, and logs `lane_send_fenced_uncertain` with
 * their count; false when the send may go. A paused lane never gets here: its own hold (`lane_send_held_paused`) comes
 * first, in `LaneCore.send`.
 */
export function fenceUncertain(
	deps: { store: FenceStore; log: LaneManagerDeps["log"] },
	lane: Pick<LaneRow, "name" | "originKey">,
	kind: string,
): boolean {
	const uncertain = uncertainCount(deps.store, lane.originKey);
	if (uncertain === 0) return false;
	deps.log.warn("lane_send_fenced_uncertain", { lane: lane.name, kind, uncertain });
	return true;
}

/**
 * Feeds a core-authored message (first prompt, not-done reasons, board mention) into the lane's mailbox. True once the
 * mailbox took it; false when held (paused, parked rows: {@link fenceUncertain}), the lane is gone or the route failed.
 */
export function sendToLane(
	deps: Pick<LaneManagerDeps, "store" | "log" | "route">,
	name: string,
	kind: string,
	text: string,
): Promise<boolean> {
	const lane = deps.store.getLane(name);
	if (!lane) return Promise.resolve(false);
	// Held: nothing is steered into a paused lane (the resume word goes after the transition back).
	if (lane.status === "paused") {
		deps.log.warn("lane_send_held_paused", { lane: name, kind });
		return Promise.resolve(false);
	}
	if (fenceUncertain(deps, lane, kind)) return Promise.resolve(false);
	deps.store.patchLane(name, undefined, { steerSeq: lane.meta.steerSeq + 1 });
	return deps
		.route({
			platformMessageId: `lane:${name}:${kind}:${lane.meta.steerSeq + 1}`,
			originKey: lane.originKey,
			ownerVerified: true,
			text,
			threadRef: lane.threadRef,
		})
		.then(() => true)
		.catch((error: unknown) => {
			deps.log.error("lane_send_failed", { lane: name, kind, ...errorFields(error) });
			return false;
		});
}
