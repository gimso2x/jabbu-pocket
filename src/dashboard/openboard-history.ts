import { laneLandBadge } from "./channel-meta";
import type { TaskInfo } from "./snapshot";
import { esc } from "./text";
import type { LaneInfo } from "./work-types";

/**
 * The 상세 상태 이력 timeline of a TASK or a lane, shipped into `SCRIPT` beside `renderDashboardMain`. Self-contained on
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

/**
 * The timeline of a TASK or a lane as the detail panel shows it. A TASK carries 마지막 갱신, PROGRESS, its state and
 * closing time, 단계/AC progress, the gate and judge words, a pause, the blocker, the PR landing state and an owner
 * question; a lane carries its update time, state, landing state, 보류, 보낸 시간, landing evidence and bot.
 */
export function renderHistory(entry: TaskInfo | LaneInfo): string {
	const statusWords: Record<string, [string, string]> = {
		working: ["진행 중", "is-info"],
		blocked: ["막힘", "is-warning"],
		review: ["리뷰 대기", "is-warning"],
		done: ["완료", "is-success"],
		cancelled: ["취소", ""],
		paused: ["멈춤", "is-warning"],
		"not-done": ["미완료", "is-warning"],
		"done-claimed": ["완료 보고", "is-success"],
		idle: ["쉬는 중", ""],
	};
	const landWords: Record<string, [string, string]> = {
		active: ["PR 반영 중", "is-info"],
		blocked: ["반영 막힘", "is-warning"],
		held: ["반영 보류", "is-warning"],
		rework: ["재작업", "is-info"],
	};
	const judgeWords: Record<string, [string, string]> = {
		pending: ["판정 대기", ""],
		diff: ["diff가 커서 판정 유보", "is-warning"],
		nudgecap: ["재촉 한도에 걸림", "is-warning"],
	};
	const steps: HistoryStep[] = [];
	const timeOf = (iso: string | undefined): number => {
		const ms = Date.parse(iso ?? "");
		return Number.isNaN(ms) ? -1 : ms;
	};
	const step = (when: string, what: string, text: string, tone: string, at = timeOf(when)): void => {
		const clock = when === "" ? "" : when.slice(5, 16).replace("T", " ");
		steps.push({ at, when: clock, what, text, tone });
	};
	if ("taskId" in entry) {
		const task = entry;
		step(task.updatedAt, "마지막 갱신", "스냅숏을 읽은 시점의 TASK 행이에요", "");
		if (task.progress !== undefined) {
			const current = task.progress.current === "" ? "" : ` · 지금 ${task.progress.current}`;
			step(task.progress.updated, "PROGRESS 갱신", `${task.progress.status}${current}`, "");
		}
		const [stateWord, stateTone] = statusWords[task.status] ?? [task.status, ""];
		step(
			task.closedAt ?? "",
			task.closedAt === undefined ? "지금 상태" : "종료 상태",
			stateWord,
			stateTone,
			task.closedAt === undefined ? -1 : undefined,
		);
		if (task.stepsTotal !== undefined) step("", "단계 진행", `${task.stepsDone ?? 0}/${task.stepsTotal}단계`, "");
		if (task.acChecked !== undefined && task.acTotal > 0) step("", "AC 충족", `${task.acChecked}/${task.acTotal}`, "");
		if (task.gate === "running") step("", "리뷰·QA", "게이트 검토가 진행 중이에요", "is-info");
		if (task.judge !== undefined) {
			const [word, tone] = judgeWords[task.judge] ?? [task.judge, ""];
			step("", "판정", word, tone);
		}
		if (task.pausedAt !== undefined) {
			step(
				new Date(task.pausedAt).toISOString(),
				"일시 보류",
				"스윕 재촉·stale 알림·자동 머지가 보류 중이에요",
				"is-warning",
			);
		}
		if (task.progress?.blockedReason !== undefined && task.progress.blockedReason !== "") {
			step("", "막힌 이유", task.progress.blockedReason, "is-warning");
		}
		if (task.land !== undefined) {
			const [word, tone] = landWords[task.land] ?? [task.land, ""];
			step("", "PR 반영", word, tone);
		}
		if (task.decision !== undefined) step("", "오너 결정 대기", task.decision.question, "is-warning");
	} else {
		const lane = entry;
		step(lane.updatedAt, "레인 갱신", "증거 파일이 마지막으로 움직인 시각이에요", "");
		const [word, tone] = statusWords[lane.status] ?? [lane.status, ""];
		step("", "지금 상태", word, tone);
		if (lane.landState !== undefined) {
			const land = laneLandBadge(lane.landState);
			const word = land === undefined ? lane.landState : land[0];
			step(
				"",
				"머지 상태",
				lane.prUrl === undefined ? word : `${word} · ${lane.prUrl}`,
				land === undefined ? "is-info" : land[1],
			);
		}
		if (lane.uncertainCount > 0) step("", "보류 항목", `${lane.uncertainCount}건이 결정을 기다려요`, "is-warning");
		if (lane.elapsedMs !== undefined) step("", "경과", `${Math.floor(lane.elapsedMs / 60_000)}분`, "");
		if (lane.evidence !== undefined) {
			step("", "진행 증거", `${lane.evidence.file} · sha256 ${lane.evidence.sha256.slice(0, 12)}…`, "");
		}
		if (lane.install !== undefined) step("", "봇", lane.install, "");
	}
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
