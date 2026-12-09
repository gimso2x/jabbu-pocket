import { gateText } from "../ops/gate-text";
import type { TurnKind, TurnWaitReason } from "./snapshot";
import type { JobHealth, JobState } from "./snapshot-jobs";

/** HTML-escapes text for the renderers below. Self-contained (shipped to the page). */
export function esc(value: unknown): string {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/** Words for a turn's kind and wait reason (turn view and its detail); shipped to the page like `GATE_LIMITS`. */
export const TURN_LABELS: { kind: Record<TurnKind, string>; wait: Record<TurnWaitReason, string> } = {
	kind: { message: "대화", command: "명령", auto: "자동 후속", monitor: "모니터" },
	wait: {
		restart: "재시작 대기",
		frozen: "동결 중",
		followup: "팔로업 대기",
		behind: "앞 턴 대기",
		queued: "전달 대기",
	},
};

/**
 * Words for an inbound turn's state (the sticky detail-bar title). Shipped to the page like `TURN_LABELS`. The
 * wording follows the `STATES` map in `main-view.ts`; a code with no entry here keeps its raw name. `sending` never
 * reaches the bar: `turn-board.ts` reads it as `dispatched`.
 */
export const TURN_STATE_LABELS: Record<string, string> = {
	pending: "대기",
	dispatched: "진행 중",
	answered: "답함",
	failed_notified: "실패",
	discarded: "버림",
	uncertain: "전달 불확실",
};

/**
 * A background job's badge word and tone: its `health`, with `ok` told apart by `state` (running, done or stopped). Shipped to
 * the page like `TURN_LABELS`.
 */
export const JOB_LABELS: Record<Exclude<JobHealth, "ok"> | Exclude<JobState, "failed">, [string, string]> = {
	running: ["진행 중", "is-info"],
	done: ["완료", "is-success"],
	stopped: ["중단", ""],
	failed: ["실패", "is-danger"],
	dead: ["멈춤(프로세스 없음)", "is-danger"],
	stale: ["갱신 끊김", "is-warning"],
	invalid: ["파일 오류", "is-warning"],
};

/** A monitor event stage's word and dot tone (list and panel). Shipped to the page like `TURN_LABELS`. */
export const MONITOR_STAGES: Record<string, [string, string]> = {
	delivered: ["전달", "is-ok"],
	no_report: ["보고 없음", "is-quiet"],
	failed: ["실패", "is-fail"],
	failed_no_retry: ["실패", "is-fail"],
	admitted: ["대기", "is-run"],
	dispatched: ["진행 중", "is-run"],
	authored: ["작성됨", "is-run"],
	skipped: ["건너뜀", "is-skip"],
};

/** A monitor run's slot-to-settle time: `52초`, `5분 52초`, `6시간 15분`. Shipped to the page. */
export function monitorTook(ms: number): string {
	const seconds = Math.floor(Math.max(0, ms) / 1000);
	if (seconds < 60) return `${seconds}초`;
	const minutes = Math.floor(seconds / 60);
	return minutes < 60 ? `${minutes}분 ${seconds % 60}초` : `${Math.floor(minutes / 60)}시간 ${minutes % 60}분`;
}


/** An alert row in words: its title, the thing to do and, for `gate:` rows, the gate. Shipped to the page. */
export function alertText(scope: string): { title: string; todo: string; gate?: string } {
	const cut = scope.indexOf(":");
	const kind = cut < 0 ? scope : scope.slice(0, cut);
	const rest = scope.slice(cut + 1);
	if (kind === "gate") {
		const text = gateText(rest);
		return { title: text.label, todo: text.todo, gate: rest };
	}
	if (kind === "turns")
		return { title: `대화 턴 연속 실패 · ${rest}`, todo: "최근 `turn_failed` 사유를 로그에서 확인" };
	if (kind === "dispatch") return { title: `턴 전달 실패 · ${rest}`, todo: "데몬 로그에서 전달 재시도 실패 사유 확인" };
	if (scope === "provider:limit") return { title: "모델 공급자 사용 한도", todo: "공급자 사용량·한도 확인" };
	return { title: scope, todo: "`jabbu-pocket gates` 확인" };
}

/**
 * A thread's open turns in words: inbound rows steered into one omp run are that run's merged messages, not a queue.
 * Empty for no open turn.
 */
export function openTurnsText(thread: { openCount: number; runCount: number; pendingCount: number }): string {
	const sent = thread.openCount - thread.pendingCount;
	return [
		...(thread.runCount === 0 ? [] : [`실행 ${thread.runCount}`]),
		...(sent > thread.runCount ? [`합쳐진 메시지 ${sent}`] : []),
		...(thread.pendingCount === 0 ? [] : [`대기 ${thread.pendingCount}`]),
	].join(" · ");
}
