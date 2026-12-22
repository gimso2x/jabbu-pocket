import { cutCodePointSafe, errorFields } from "../channel/text";
import { AUTO_FOLLOWUP_PREFIX } from "../core/mailbox-types";
import { threadRefOfOrigin } from "../core/normalize";
import { redact } from "../redact";
import type { LaneMeta } from "../store/lane-meta";
import type { LaneLandState, LaneRow } from "../store/lane-rows";
import type { LaneManagerDeps } from "./manager-types";
import { laneRunSeq } from "./proof-card-guard";

const RECEIPT_CHECKS_MAX = 4;
const RECEIPT_DETAIL_MAX = 40;
const RECEIPT_LINE_MAX = 400;

function clipReceiptText(raw: string): string {
	return cutCodePointSafe(redact(raw).replace(/\s+/g, " ").trim(), RECEIPT_DETAIL_MAX);
}

/** Summarizes same-commit verification receipts (`checks`, `review`, `qa`) for the parent conversation. */
export function formatParentReceipts(meta: LaneMeta): string | undefined {
	const sha = meta.sha;
	if (sha === undefined || sha === "") return undefined;
	const parts: string[] = [];

	if (meta.checks !== undefined && meta.checks.head === sha && meta.checks.results.length > 0) {
		const results = meta.checks.results;
		const passed = results.filter((r) => r.ok).length;
		const inconclusive = results.filter((r) => !r.ok && r.inconclusive === true).length;
		const failed = results.length - passed - inconclusive;
		const shown = results.slice(0, RECEIPT_CHECKS_MAX).map((r) => {
			const glyph = r.ok ? "✓" : r.inconclusive === true ? "?" : "✗";
			const detail = clipReceiptText(r.detail);
			return detail === "" ? `${r.id} ${glyph}` : `${r.id} ${glyph} ${detail}`;
		});
		const more = results.length - shown.length;
		const counts = [
			`검사 ${passed}/${results.length} 통과`,
			...(inconclusive > 0 ? [`확인불가 ${inconclusive}`] : []),
			...(failed > 0 ? [`실패 ${failed}`] : []),
		].join(" · ");
		parts.push(`${counts}(${shown.join(", ")}${more > 0 ? ` 외 ${more}건` : ""})`);
	}

	if (meta.review !== undefined && meta.review.sha === sha) {
		if (meta.review.verdict === "CLEAR") {
			const conf = meta.review.confidence === undefined ? "" : `(${meta.review.confidence.toFixed(2)})`;
			parts.push(`리뷰 CLEAR${conf}`);
		} else if (meta.review.verdict === "BLOCK") {
			parts.push("리뷰 BLOCK");
		} else {
			const reason = meta.review.reason === undefined ? "" : clipReceiptText(meta.review.reason);
			parts.push(reason === "" ? "리뷰 확인불가" : `리뷰 확인불가(${reason})`);
		}
	}

	if (meta.qa !== undefined && meta.qa.sha === sha) {
		if (meta.qa.verdict === "PASS") {
			parts.push("QA PASS");
		} else if (meta.qa.verdict === "FAIL") {
			parts.push("QA FAIL");
		} else {
			const reason = meta.qa.reason === undefined ? "" : clipReceiptText(meta.qa.reason);
			parts.push(reason === "" ? "QA 확인불가" : `QA 확인불가(${reason})`);
		}
	}

	if (parts.length === 0) return undefined;
	return cutCodePointSafe(`검증 영수증(${sha.slice(0, 12)}): ${parts.join(" · ")}`, RECEIPT_LINE_MAX);
}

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
	const receipts = formatParentReceipts(lane.meta);
	const text =
		`${AUTO_FOLLOWUP_PREFIX}] 레인 "${cutCodePointSafe(lane.title, 120)}"(${lane.meta.laneId ?? lane.name}) ${label}` +
		`${detail === undefined ? "" : `: ${cutCodePointSafe(detail, 300)}`}.` +
		(receipts === undefined
			? " 다음: 이 대화에서 맡긴 일의 결과(커밋·PR·시험)를 직접 확인하고 짧게 보고한다."
			: `\n${receipts}\n다음: 이 대화에서 맡긴 일의 결과를 확인하고 짧게 보고한다(같은 커밋의 통과 영수증은 중복 재실행하지 않아도 된다).`);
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
