import type { ActionButton } from "../channel/port";
import type { LaneMeta } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import { REVIEW_STALE } from "./land";

export const LANE_STOP_ACTION_PREFIX = "jabbu:lane:stop:";
const LANE_NAME = /^[a-z0-9가-힣-]{1,64}$/;

export interface LaneStopAction {
	kind: "stop";
	name: string;
	runSeq: number;
}

/** Monotonic execution run sequence for a lane (defaults to 1 for older rows without `meta.guard`). */
export const laneRunSeq = (lane: Pick<LaneRow, "meta">): number => lane.meta.guard?.runSeq ?? 1;

export const laneStopActionId = (name: string, runSeq: number): string => `${LANE_STOP_ACTION_PREFIX}${name}:${runSeq}`;

/** Parses `jabbu:lane:stop:<name>:<runSeq>`; undefined for any malformed or non-stop action id. */
export function parseLaneStopActionId(actionId: string): LaneStopAction | undefined {
	if (!actionId.startsWith(LANE_STOP_ACTION_PREFIX)) return undefined;
	const match = /^(.+):(\d{1,9})$/.exec(actionId.slice(LANE_STOP_ACTION_PREFIX.length));
	const name = match?.[1];
	const runSeq = Number(match?.[2]);
	if (name === undefined || !LANE_NAME.test(name) || !Number.isSafeInteger(runSeq) || runSeq < 1) return undefined;
	return { kind: "stop", name, runSeq };
}

/** One-shot owner Stop button bound to the lane's current `runSeq` (`#473`). */
export function laneStopButton(lane: Pick<LaneRow, "name" | "meta">): ActionButton {
	const runSeq = laneRunSeq(lane);
	return { actionId: laneStopActionId(lane.name, runSeq), label: "⏹ 중단", value: String(runSeq), style: "danger" };
}

const OUTCOME_CARD_KINDS = new Set(["merge", "discard", "publish", "hold", "fix"]);
const STATUS_CARD_KINDS = new Set(["pause", "resume"]);

/**
 * Checks whether a lane button click came from a stale/superseded message or prior run (`#472`).
 * Returns a concise Korean explanation when stale so the caller can strip buttons from the stale card, else `undefined`.
 */
export function isStaleLaneCardAction(lane: LaneRow, kind: string, messageTs: string | undefined): string | undefined {
	if (OUTCOME_CARD_KINDS.has(kind)) {
		if (lane.status !== "closed") return "이미 다시 열린 레인의 이전 카드입니다.";
		const land = lane.meta.land;
		const guard = lane.meta.guard;
		if (messageTs !== undefined) {
			if (guard?.retiredCardTs?.includes(messageTs) === true) return "이전 실행의 증빙 카드 버튼이라 무효화되었습니다.";
			if (land?.cardTs !== undefined && messageTs !== land.cardTs)
				return "이전 실행의 증빙 카드 버튼이라 무효화되었습니다.";
		}
		if (guard?.landRunSeq !== undefined && guard.landRunSeq !== laneRunSeq(lane))
			return "이전 실행의 증빙 카드 버튼이라 무효화되었습니다.";
		return undefined;
	}
	if (STATUS_CARD_KINDS.has(kind) && messageTs !== undefined && lane.meta.statusTs !== undefined) {
		if (messageTs !== lane.meta.statusTs) return "이전 상태 메시지의 버튼이라 무효화되었습니다.";
	}
	return undefined;
}

/** Retires `cardTs` (capped to last 5) when a lane reopens or returns for rework so pre-reopen clicks are rejected. */
export function nextRetiredCardTs(meta: Pick<LaneMeta, "land" | "guard">): string[] | undefined {
	const prev = meta.land?.cardTs;
	const prior = meta.guard?.retiredCardTs;
	if (prev === undefined) return prior;
	return [...(prior ?? []).filter((ts) => ts !== prev), prev].slice(-5);
}

type CardStore = {
	getLane(name: string): LaneRow | undefined;
	patchLane(name: string, event: { event: string; detail?: string } | undefined, patch: Partial<LaneMeta>): LaneRow;
};

/** Records `cardTs`, a card that never became the lane's, in the retire retry list (`lane`: the row as it is now). */
export function retireCard(store: CardStore, lane: LaneRow, cardTs: string): void {
	const retiredCardTs = [...(lane.meta.guard?.retiredCardTs ?? []), cardTs].slice(-5);
	store.patchLane(lane.name, undefined, { guard: { ...(lane.meta.guard ?? { runSeq: 1 }), retiredCardTs } });
}

/**
 * Moves the lane's card pointer to `cardTs`, first recording the displaced card in the retire retry list (the same
 * append + cap-5 rule as reopen/rework), so a supersede edit that fails is retried by `retireStaleCards` on the next
 * announce. Both are read from the ledger now, not from the row the caller holds: another card may have gone up since.
 * One silent patch (no history event); the row as written.
 */
export function moveCardPointer(store: CardStore, lane: LaneRow, cardTs: string): LaneRow {
	const { meta } = store.getLane(lane.name) ?? lane;
	const retiredCardTs = nextRetiredCardTs(meta);
	return store.patchLane(lane.name, undefined, {
		...(retiredCardTs === undefined ? {} : { guard: { ...(meta.guard ?? { runSeq: 1 }), retiredCardTs } }),
		land: { ...(meta.land ?? { state: "pending", attempts: 0 }), cardTs },
	});
}

/**
 * An auto-merge withdrawn only because its review receipt went stale (a restart onto new code or a changed
 * overlay between the review and a landing deferred behind the lane's running turn) goes back to waiting for its
 * announcement: the card pointer joins the retire list (the next card supersedes it) and nothing stays requested, so
 * the tick's announce reviews the same commit again on this runtime instead of leaving a card nobody is watching.
 * `true` when it rewound; any other blocker leaves the lane with the owner's card.
 */
export function rewindStaleLanding(
	store: {
		patchLane(name: string, event: { event: string; detail?: string } | undefined, patch: Partial<LaneMeta>): LaneRow;
	},
	lane: LaneRow,
	blockers: readonly string[],
): boolean {
	const land = lane.meta.land;
	if (land?.state !== "pending" || blockers.length === 0) return false;
	if (!blockers.every((reason) => reason.startsWith(REVIEW_STALE))) return false;
	const retiredCardTs = nextRetiredCardTs(lane.meta);
	store.patchLane(
		lane.name,
		{ event: "auto_land_rereview", detail: blockers.join(" | ") },
		{
			...(retiredCardTs === undefined ? {} : { guard: { ...(lane.meta.guard ?? { runSeq: 1 }), retiredCardTs } }),
			land: { ...land, cardTs: undefined, requestedBy: undefined },
		},
	);
	return true;
}

/** Shared transition reset fields when a lane reopens (`!reopen`) or returns for `not-ff` rework. */
export function resetRunMeta(meta: Pick<LaneMeta, "land" | "guard">, now: number): Partial<LaneMeta> {
	const retiredCardTs = nextRetiredCardTs(meta);
	return {
		startedAt: now,
		lastProgressAt: now,
		milestone: undefined,
		milestoneEvidence: undefined,
		claim: undefined,
		sha: undefined,
		changes: undefined,
		guard: {
			runSeq: (meta.guard?.runSeq ?? 1) + 1,
			...(retiredCardTs === undefined ? {} : { retiredCardTs }),
		},
	};
}

/** Guard state patch for `resume()` (bumps runSeq and clears `stoppedRunSeq` while preserving prior retired cardTs). */
export function nextGuardOnResume(meta: Pick<LaneMeta, "guard">): NonNullable<LaneMeta["guard"]> {
	const prev = meta.guard;
	return {
		runSeq: (prev?.runSeq ?? 1) + 1,
		...(prev?.retiredCardTs === undefined ? {} : { retiredCardTs: prev.retiredCardTs }),
		...(prev?.landRunSeq === undefined ? {} : { landRunSeq: prev.landRunSeq }),
	};
}

/**
 * Atomically verifies and persists consumption of a one-shot lane Stop button before awaiting `pause()`.
 * Ensures double clicks, daemon restarts, and prior-run buttons can never fire twice (`#473`).
 */
export function consumeLaneStop(
	store: {
		getLane(name: string): LaneRow | undefined;
		patchLane(name: string, event: { event: string; detail?: string } | undefined, patch: Partial<LaneMeta>): LaneRow;
	},
	name: string,
	runSeq: number,
):
	| { ok: true; lane: LaneRow }
	| { ok: false; reason: "not_found" | "stale_run" | "already_stopped" | "not_active"; message: string } {
	const lane = store.getLane(name);
	if (lane === undefined) return { ok: false, reason: "not_found", message: "레인을 찾을 수 없습니다." };
	if (runSeq !== laneRunSeq(lane))
		return { ok: false, reason: "stale_run", message: "이전 실행의 중단 버튼이라 무효화되었습니다." };
	if (lane.meta.guard?.stoppedRunSeq === runSeq)
		return { ok: false, reason: "already_stopped", message: "이미 처리된 단발 중단 버튼입니다." };
	if (lane.status === "paused" || lane.status === "closed")
		return { ok: false, reason: "not_active", message: "이미 멈췄거나 완료된 레인입니다." };
	const guard = { ...(lane.meta.guard ?? { runSeq }), stoppedRunSeq: runSeq };
	store.patchLane(lane.name, { event: "stop_button_consumed", detail: `run=${runSeq}` }, { guard });
	return { ok: true, lane };
}
