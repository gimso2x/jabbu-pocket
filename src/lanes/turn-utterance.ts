import { existsSync } from "node:fs";
import { isLaneOrigin } from "../core/origin-prefixes";
import { entryText } from "../omp/driver";
import { newestSessionFile } from "../omp/session-heal";
import { messageOf, parseSessionLine, SESSION_TAIL_MAX_BYTES } from "../omp/session-tail";
import { scanLinesBackward } from "../omp/tail-scan";
import { stripToolCallMarkup } from "../omp/tool-markup";
import type { LaneRow } from "../store/lane-rows";
import { clipOwnerWords } from "./owner-alerts";

/** Events in `lane.history` that count as an explicit report/status transition during the turn. */
const REPORT_EVENTS = new Set([
	"progress",
	"needs_owner",
	"claim",
	"done_claimed",
	"closed",
	"claim_done",
	"owner_question",
]);

/**
 * Extracts the latest non-empty assistant utterance written after `afterEntryId` from the newest session JSONL,
 * including `stopReason: "toolUse"` messages skipped by `turnAnswerParts` (`#468`). Bounded by `SESSION_TAIL_MAX_BYTES`.
 */
export function lastTurnUtterance(sessionDir: string, afterEntryId?: string | null): string | undefined {
	if (!existsSync(sessionDir)) return undefined;
	let found: string | undefined;
	let scannedBytes = 0;
	try {
		const file = newestSessionFile(sessionDir);
		if (file === undefined) return undefined;
		scanLinesBackward(file, (rawLine) => {
			scannedBytes += Buffer.byteLength(rawLine, "utf8") + 1;
			const rec = parseSessionLine(rawLine);
			if (afterEntryId && rec?.id === afterEntryId) return false;
			const msg = messageOf(rec);
			if (msg?.role === "assistant") {
				const text = stripToolCallMarkup(
					entryText({ id: "", type: "message", message: { content: msg.content } }),
				).trim();
				if (text !== "") {
					found = text;
					return false;
				}
			}
			return scannedBytes < SESSION_TAIL_MAX_BYTES;
		});
	} catch {
		// catch-ok: unreadable or missing session file degrades safely to no extracted utterance
		return undefined;
	}
	return found;
}

/** Whether the lane already recorded a progress, owner-question, or completion report since `startedAt`. */
export function laneReportedSince(lane: LaneRow, startedAt: number): boolean {
	if (lane.history.some((entry) => entry.at >= startedAt && REPORT_EVENTS.has(entry.event))) return true;
	if (lane.meta.lastProgressAt > lane.meta.startedAt && lane.meta.lastProgressAt >= startedAt) return true;
	if ((lane.meta.ownerQuestion?.askedAt ?? 0) >= startedAt) return true;
	return false;
}

/** Formats the thread fallback notice when an active lane turn ends quietly without reporting (`#468`). */
export function buildUnreportedTurnNotice(lane: Pick<LaneRow, "title">, utterance: string | undefined): string {
	const title = clipOwnerWords(lane.title, 60) || "작업";
	const clipped = utterance === undefined ? "" : clipOwnerWords(utterance, 280);
	if (clipped !== "") {
		return `💬 「${title}」 턴이 상태 보고 없이 끝났습니다.\n마지막 발언: ${clipped}`;
	}
	return `💬 「${title}」 턴이 상태 보고나 마지막 발언 없이 끝났습니다. 멈춘 상태라면 스레드에서 안내해 주세요.`;
}

export interface UnreportedTurnInput {
	originKey: string;
	error?: string;
	answerEmpty?: boolean;
	startedAt?: number;
	entryCursor?: string | null;
}

/**
 * Evaluates a settled turn and returns a thread notice only when an active work lane completed without producing a
 * user-visible answer and without calling progress/question/claim tools during that turn (`#468`).
 * Headless `[TASK]` origins are explicitly excluded (`task_turn_output_dropped` contract).
 */
export function evaluateUnreportedLaneTurn(
	lane: LaneRow | undefined,
	info: UnreportedTurnInput,
): { text: string; hasUtterance: boolean } | undefined {
	if (!isLaneOrigin(info.originKey) || info.error !== undefined || info.answerEmpty !== true) return undefined;
	if (lane === undefined || (lane.status !== "working" && lane.status !== "not-done")) return undefined;
	if (laneReportedSince(lane, info.startedAt ?? 0)) return undefined;
	const utterance = lastTurnUtterance(lane.sessionDir, info.entryCursor);
	return {
		text: buildUnreportedTurnNotice(lane, utterance),
		hasUtterance: utterance !== undefined && utterance.trim() !== "",
	};
}
