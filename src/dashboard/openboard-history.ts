import { laneLandBadge } from "./channel-meta";
import { esc } from "./text";
import type { LaneInfo } from "./work-types";

/**
 * The 상세 상태 이력 timeline of a lane, shipped into `SCRIPT` beside `renderDashboardMain`. Self-contained on
 * purpose (only `esc` and `laneLandBadge` come from outside): the page ships this function's source as its script, so the server's first
 * render and every client redraw run the same code. Only what the snapshot already carries becomes a step — nothing is
 * invented, a step without a time says so, and the known times come newest first (the panel answers "how did it get
 * here", it is not a second clock).
 */

/** One timeline step; `at` is the epoch ms for ordering (-1 = the snapshot carries no time for it). */
interface HistoryStep {
	at: number;
	when: string;
	what: string;
	text: string;
	tone: string;
}

/** Korean label and tone for a work status (shared by detail facts and status history). */
export const STATUS_INFO: Record<string, [string, string]> = {
	working: ["진행 중", "is-info"],
	blocked: ["막힘", "is-warning"],
	review: ["리뷰 대기", "is-warning"],
	done: ["완료", "is-success"],
	cancelled: ["취소", ""],
	paused: ["멈춤", "is-warning"],
	"not-done": ["미완료", "is-warning"],
	"done-claimed": ["완료 보고", "is-success"],
	closed: ["닫힘", ""],
	idle: ["쉬는 중", ""],
};

/**
 * The timeline of a lane as the detail panel shows it: its update time, state, landing state, 보류, 보낸 시간, landing
 * evidence and bot.
 */
export function renderHistory(lane: LaneInfo): string {
	const steps: HistoryStep[] = [];
	const timeOf = (iso: string | undefined): number => {
		const ms = Date.parse(iso ?? "");
		return Number.isNaN(ms) ? -1 : ms;
	};
	const step = (when: string, what: string, text: string, tone: string, at = timeOf(when)): void => {
		const clock = when === "" ? "" : when.slice(5, 16).replace("T", " ");
		steps.push({ at, when: clock, what, text, tone });
	};
	step(lane.updatedAt, "레인 갱신", "증거 파일이 마지막으로 움직인 시각이에요", "");
	const [word, tone] = STATUS_INFO[lane.status] ?? [lane.status, ""];
	step("", "지금 상태", word, tone);
	if (lane.landState !== undefined) {
		const [lw, lt] = laneLandBadge(lane.landState) ?? [lane.landState, "is-info"];
		step("", "머지 상태", lane.prUrl ? `${lw} · ${lane.prUrl}` : lw, lt);
	}
	if (lane.uncertainCount > 0) step("", "보류 항목", `${lane.uncertainCount}건이 결정을 기다려요`, "is-warning");
	if (lane.elapsedMs !== undefined) step("", "경과", `${Math.floor(lane.elapsedMs / 60_000)}분`, "");
	if (lane.evidence !== undefined) {
		step("", "진행 증거", `${lane.evidence.file} · sha256 ${lane.evidence.sha256.slice(0, 12)}…`, "");
	}
	if (lane.install !== undefined) step("", "봇", lane.install, "");
	if (steps.length === 0) return "";
	const ordered = steps.slice().sort((a, b) => b.at - a.at);
	const timeless = ordered.filter((row) => row.at < 0).length;
	const note =
		timeless === 0
			? ""
			: `<p class="ob-history-note">시각이 없는 ${timeless}건은 시각이 있는 항목 아래에 모았어요.</p>`;
	return `<section class="ob-history" aria-label="상태 이력"><h3 class="h3">상태 이력</h3>${note}<ol class="ob-h-list">${ordered
		.map(
			(row) =>
				`<li class="ob-h${row.tone === "" ? "" : ` ${row.tone}`}"><span class="ob-h-at">${esc(
					row.when === "" ? "시각 없음" : row.when,
				)}</span><span class="ob-h-what">${esc(row.what)}</span>${
					row.text === "" ? "" : `<span class="ob-h-text">${esc(row.text)}</span>`
				}</li>`,
		)
		.join("")}</ol></section>`;
}
