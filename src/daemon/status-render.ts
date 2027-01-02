// Text rendering of the status report (the human `jabbu-pocket status` lines and a conversation's context line); the
// report types and computation live in ./status, which never renders.

import { cutCodePointSafe } from "../channel/text";
import { isThreadOrigin } from "../core/normalize";
import { chatOriginKey, parseChatOrigin } from "../core/origin-key";
import { escapeControl } from "../escape-control";
import type { OmpState } from "../omp/driver";
import type { ReadinessReport } from "../ops/functional-readiness";
import { renderSloLines } from "../ops/slo-render";
import type { MonitorsStatus, OriginStatus, StatusReport } from "../ops/status";
import { redact } from "../redact";
import { formatLocal } from "../time";

function renderMonitorsLine(monitors: MonitorsStatus, timezone: string): string {
	if (monitors.count === 0) return "모니터 0개";
	const next = monitors.next
		? `다음 발사 ${monitors.next.name} ${formatLocal(Date.parse(monitors.next.at), timezone)} (${timezone})`
		: "다음 발사 없음";
	return `모니터 ${monitors.count}개 · ${next}`;
}

/** One bullet per DM/channel origin; thread sessions collapse into `<channel> × N스레드` so the list stays short. */
function renderOriginLines(origins: readonly OriginStatus[]): string[] {
	const lines: string[] = [];
	const threadsPerChannel = new Map<string, number>();
	for (const o of origins) {
		if (!isThreadOrigin(o.originKey)) {
			lines.push(`• ${o.originKey} epoch=${o.epoch} omp_pid=${o.ompPid ?? "-"} ${o.busy ? "작업 중" : "대기"}`);
			continue;
		}
		const ref = parseChatOrigin(o.originKey);
		if (ref === undefined) continue;
		const channel = chatOriginKey({ platform: ref.platform, kind: ref.kind, conversationId: ref.conversationId });
		threadsPerChannel.set(channel, (threadsPerChannel.get(channel) ?? 0) + 1);
	}
	for (const [channel, count] of threadsPerChannel) lines.push(`• ${channel} × ${count}스레드`);
	return lines;
}

/** The running task is cut here: one long task content must not take the status line over. */
export const TODO_CURRENT_CHARS = 80;

/**
 * The session's task list on one line (`get_state.todoPhases`, from the snapshot `!status` already read): how many
 * tasks finished, its percentage, and the task running now cut to {@link TODO_CURRENT_CHARS} chars (`unknown` when none
 * runs). `""` without a list, so an empty one adds no line.
 */
export function renderTodoLine(state: OmpState | "idle" | "unknown"): string {
	if (typeof state === "string") return "";
	const todos = state.todos;
	if (todos === undefined || todos.total === 0) return "";
	const percent = Math.round((todos.done / todos.total) * 100);
	const current = todos.current === undefined ? "unknown" : cutCodePointSafe(redact(todos.current), TODO_CURRENT_CHARS);
	return `📋 할 일 ${todos.done}/${todos.total} (${percent}%) · 현재 ${current}`;
}

function renderGoalLine(state: OmpState | "idle" | "unknown"): string {
	if (typeof state === "string" || state.goal === undefined) return "";
	const { goal } = state;
	const objective = goal.objective === undefined ? "" : cutCodePointSafe(redact(goal.objective), TODO_CURRENT_CHARS);
	return `🎯 목표 ${goal.status}${goal.mode === "exiting" ? " (종료 중)" : ""}${objective === "" ? "" : ` · ${objective}`}`;
}

function renderLoopLine(state: OmpState | "idle" | "unknown"): string {
	if (typeof state === "string" || state.loop === undefined) return "";
	const { loop } = state;
	const parts = [`🔁 루프 ${loop.state}`];
	if (loop.limit?.kind === "iterations") parts.push(`남은 ${loop.limit.remaining}/${loop.limit.initial}회`);
	else if (loop.limit?.kind === "duration") {
		parts.push(
			loop.limit.durationMs < 60_000
				? `기한 ${Math.max(1, Math.round(loop.limit.durationMs / 1000))}초`
				: `기한 ${Math.max(1, Math.round(loop.limit.durationMs / 60_000))}분`,
		);
	}
	if (loop.condition !== undefined) {
		parts.push(
			`${loop.condition.until ? "--until" : "--while"} ${cutCodePointSafe(redact(loop.condition.command), 40)}`,
		);
	}
	return parts.join(" · ");
}

function renderAdvisorLine(state: OmpState | "idle" | "unknown"): string {
	if (typeof state === "string" || state.reviewingAdvisors === undefined || state.reviewingAdvisors.length === 0)
		return "";
	const names = state.reviewingAdvisors.map((name) => cutCodePointSafe(redact(name), TODO_CURRENT_CHARS)).join(", ");
	return `🔎 어드바이저 검토 중 · ${names}`;
}

function renderPausedLine(state: OmpState | "idle" | "unknown"): string {
	if (typeof state === "string" || state.paused !== true) return "";
	return "⏸️ 일시정지 중 (omp /pause)";
}

/**
 * First line of a conversation's `!status` / `/status-jabbu`: its context use
 * and model, plus the task-list, goal, loop, advisor-review, and paused lines when the same snapshot carries them.
 * `idle`: no child runs (its state is read at the next message); `unknown`: the child did not answer.
 */
export function renderContextLine(state: OmpState | "idle" | "unknown"): string {
	const head = "이 대화 컨텍스트:";
	const known = state === "unknown" ? undefined : state;
	let line: string;
	if (known === "idle") line = `${head} 세션 쉬는 중(다음 메시지 때 다시 읽음)`;
	else {
		const model = known?.model === undefined ? "" : ` · 모델 ${known.model}`;
		const context = known?.context;
		if (context === undefined || context.tokens === null) line = `${head} 알 수 없음${model}`;
		else {
			const kilo = (tokens: number): string => `${Math.round(tokens / 1000).toLocaleString("en-US")}k`;
			const percent = Math.round(context.percent ?? (context.tokens / context.window) * 100);
			line = `${head} ${kilo(context.tokens)} / ${kilo(context.window)} (${percent}%)${model}`;
		}
	}
	const extra = [
		renderTodoLine(state),
		renderGoalLine(state),
		renderLoopLine(state),
		renderAdvisorLine(state),
		renderPausedLine(state),
	].filter((s) => s !== "");
	return extra.length === 0 ? line : [line, ...extra].join("\n");
}

/** The applied config body, the last reload's failure and the held-back restart keys on one line; absent when the report carries none (an older daemon, the database fallback). */
function renderConfigLine(report: StatusReport): string | undefined {
	const parts: string[] = [];
	if (report.configDigest !== undefined) parts.push(`적용 ${report.configDigest.slice(0, 12)}`);
	if (report.configError !== undefined) parts.push(`리로드 오류 ${escapeControl(report.configError)}`);
	if (report.restartRequired !== undefined && report.restartRequired.length > 0)
		parts.push(
			`재시작 필요 ${report.restartRequired.join(",")}${report.restartRequired.includes("channels") ? "(함께 고친 접속 정책 키도 재시작 때 반영)" : ""}`,
		);
	return parts.length === 0 ? undefined : `설정 ${parts.join(" · ")}`;
}

/** `내 차례: …`: what waits for the owner, items at zero left out; no line when nothing does. */
function renderOwnerLine(attention: StatusReport["ownerAttention"]): string[] {
	const items: Array<[string, number | undefined]> = [
		["승인 대기", attention?.approvals],
		["다시 볼 레인", attention?.notDoneLanes],
		["머지 기다리는 레인", attention?.mergeLanes],
	];
	const waiting = items.flatMap(([label, n]) => (n === undefined || n === 0 ? [] : [`${label} ${n}건`]));
	return waiting.length === 0 ? [] : [`내 차례: ${waiting.join(" · ")}`];
}

/** Short text for `/status-jabbu` and the human `jabbu-pocket status` output. */
export function renderStatusText(report: StatusReport & { readiness?: ReadinessReport }): string {
	const { ledger, inbound } = report;
	const configLine = renderConfigLine(report);
	const lines = [
		`jabbu · omp ${report.ompVersion} · 데몬 ${report.daemonRunning ? "실행 중" : "중지"}${report.phase === "boot_backup" ? " · 초기 백업 중" : ""}${report.version === undefined ? "" : ` · 데몬 버전 ${report.version}`} · origin ${report.origins.length}개`,
		...renderOwnerLine(report.ownerAttention), // above the origins, which run to hundreds of lines
		...renderOriginLines(report.origins),
		`장부 대기/진행/확정/모호/만료: ${ledger.pending}/${ledger.inflight}/${ledger.confirmed}/${ledger.ambiguous}/${ledger.expired}`,
		`입수 pending=${inbound.pending} dispatched=${inbound.dispatched} answered=${inbound.answered} failed=${inbound.failed_notified} discarded=${inbound.discarded} uncertain=${inbound.uncertain}`,
		renderMonitorsLine(report.monitors, report.timezone),
		...(configLine === undefined ? [] : [configLine]),
		...(report.slo === undefined ? [] : renderSloLines(report.slo)),
	];
	if (report.log !== undefined) {
		const { path, sizeBytes, writable, rotated } = report.log;
		lines.push(
			`로그 ${escapeControl(path)} ${sizeBytes}바이트 · 회전 ${rotated}개 · ${writable ? "쓰기 가능" : "쓰기 불가"}`,
		);
	}
	if (report.detachedAdapters !== undefined) {
		for (const adapter of report.detachedAdapters) {
			lines.push(
				`채널 끊김: ${adapter.platform} · ${formatLocal(Date.parse(adapter.at), report.timezone)} (${report.timezone})부터${adapter.code === undefined ? "" : ` · 종료 코드 ${adapter.code}`} · ${adapter.reason} (데몬 재시작 시 다시 연결)`,
			);
		}
	}
	if (report.readiness !== undefined) {
		const windowMin = Math.round(report.readiness.windowMs / 60_000);
		for (const feature of report.readiness.features) {
			lines.push(
				`기능 저하: ${feature.feature} · ${windowMin}분 창 ${feature.failures}회 실패 · 원인 ${feature.lastCause}`,
			);
		}
	}
	if (report.frozen !== undefined) {
		const { since, reason, by } = report.frozen;
		lines.push(
			`FROZEN · ${since} · ${by}${reason === "" ? "" : ` · ${reason}`} · 모니터·위임·새 레인 시작·실행 중 레인 자동 재프롬프트 중지, 오너 대화만 계속 (jabbu-pocket unfreeze로 해제)`,
		);
	}
	if (report.drain !== undefined) {
		const { turns, hostTools, approvals } = report.drain;
		lines.push(
			`재시작 대기(drain) 중 · 진행 턴 ${turns} · 호스트 도구 ${hostTools} · 승인 대기 ${approvals} · 새 메시지는 pending`,
		);
	}
	if (report.agyAccounts !== undefined) {
		const { current, total, blocked, error } = report.agyAccounts;
		if (error !== undefined) {
			lines.push(`agy 계정: 오류 (${error}) — 기본 계정으로 동작 중`);
		} else {
			const blockedText =
				blocked.length === 0
					? "막힘 없음"
					: `막힘: ${blocked.map((entry) => `${entry.name} ${formatLocal(entry.until, report.timezone)}`).join(", ")}`;
			lines.push(`agy 계정: ${current ?? "-"} (총 ${total}개 · ${blockedText})`);
		}
	}
	if (report.openGates.length === 0) lines.push("자가진단 게이트 이상 없음");
	else {
		lines.push(`자가진단 게이트 ${report.openGates.length}개 열림`);
		for (const gate of report.openGates) lines.push(`• ${gate.name} ${gate.detail}`);
	}
	return lines.join("\n");
}
