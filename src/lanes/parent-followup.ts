import { cutCodePointSafe, errorFields } from "../channel/text";
import { AUTO_FOLLOWUP_PREFIX } from "../core/mailbox-types";
import { threadRefOfOrigin } from "../core/normalize";
import type { LaneLandState, LaneRow } from "../store/lane-rows";
import type { LaneManagerDeps } from "./manager-types";
import { laneRunSeq } from "./proof-card-guard";

/** How a landing ended, as the parent conversation's `[자동 후속]` says it; states still moving have no label. */
const PARENT_LAND_LABEL: Partial<Record<LaneLandState, string>> = {
	landed: "반영",
	"merged-not-pushed": "머지했지만 push 안 됨",
	blocked: "머지 막힘",
	discarded: "폐기",
};

/**
 * A landing that ended (landed, merged-not-pushed, blocked, discarded) wakes the conversation that started the lane
 * (`meta.parentOrigin`) with one `[자동 후속]` row, so the session that delegated the work reviews and reports it
 * instead of waiting on nothing. The row id carries the state and the landing's run sequence (`guard.landRunSeq`,
 * snapshotted at close, else the lane's current run): re-showing the same landing is an inbound duplicate, while a
 * reopened lane's new landing is a new row. A `lane:` id is autonomous work (held while frozen, I18).
 * Not awaited: a busy parent takes it when its turn ends.
 */
export function tellParent(deps: Pick<LaneManagerDeps, "store" | "log" | "route">, lane: LaneRow): void {
	const parent = lane.meta.parentOrigin;
	const land = lane.meta.land;
	const label = land === undefined ? undefined : PARENT_LAND_LABEL[land.state];
	if (parent === undefined || land === undefined || label === undefined) return;
	const { store, log } = deps;
	// A thread origin names its thread; a DM or channel-root conversation (or a parent lane) answers where it last did.
	const threadRef = threadRefOfOrigin(parent) ?? store.listInbound({ originKey: parent }).at(-1)?.threadRef;
	if (threadRef === undefined) {
		log.warn("lane_parent_unreachable", { lane: lane.name, parent });
		return;
	}
	const detail = land.prLand?.url ?? (land.reason === undefined ? lane.meta.sha?.slice(0, 12) : land.reason);
	const text =
		`${AUTO_FOLLOWUP_PREFIX}] 레인 "${cutCodePointSafe(lane.title, 120)}"(${lane.meta.laneId ?? lane.name}) ${label}` +
		`${detail === undefined ? "" : `: ${cutCodePointSafe(detail, 300)}`}. ` +
		"다음: 이 대화에서 맡긴 일의 결과(커밋·PR·시험)를 직접 확인하고 짧게 보고한다.";
	deps
		.route({
			platformMessageId: `lane:${lane.name}:parent:${land.state}:${lane.meta.guard?.landRunSeq ?? laneRunSeq(lane)}`,
			originKey: parent,
			ownerVerified: true,
			text,
			threadRef,
			injected: true,
		})
		.then(() => log.info("lane_parent_told", { lane: lane.name, parent, state: land.state }))
		.catch((error: unknown) => log.error("lane_parent_tell_failed", { lane: lane.name, ...errorFields(error) }));
}
