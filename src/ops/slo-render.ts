import type { SloReport } from "./slo";

function minutes(ms: number): string {
	return `${Math.max(1, Math.round(ms / 60_000))}분`;
}

/** The two `status` lines of the 7-day report: availability with gaps and restarts, then failed turns by cause. */
export function renderSloLines(slo: SloReport): string[] {
	const { availabilityPct, unplannedGaps, maxGapMs, restarts, failedTurnsByCause: f } = slo;
	const up = availabilityPct === null ? "기록 없음" : `${availabilityPct}%`;
	const gaps = unplannedGaps === 0 ? "계획 밖 공백 없음" : `계획 밖 공백 ${unplannedGaps}회(최장 ${minutes(maxGapMs)})`;
	const failed = f.limit + f.loop + f.restart + f.other;
	return [
		`${slo.windowDays}일 가용성 ${up} · ${gaps} · 재시작 ${restarts}회`,
		`${slo.windowDays}일 실패 턴 ${failed}건 (한도 ${f.limit} · 루프 ${f.loop} · 재시작 ${f.restart} · 기타 ${f.other})`,
	];
}
