// 한도 소진 예고: 창이 시작된 뒤 평균 속도로 남은 양을 다 쓰는 시각이 초기화보다 이르면 창마다 한 번 알린다(순수 함수만).
import { PROVIDER_NAMES, type UsageResponse } from "../omp/usage-json";
import { causeLabel, holdResetFormat, usedPercentOfLimit } from "./quota-gate";

export const QUOTA_PACE_CURSOR = "quota_pace";
/** 창의 이만큼이 지나기 전에는 평균 속도를 믿지 않는다(창 첫머리 사용량은 나머지 구간을 말해 주지 않는다). */
const MIN_ELAPSED_FRACTION = 0.25;

/** 알린 창의 `resetsAt`을 `<provider>:<window.id>:<limit.label>` 열쇠별로 쌓은 장부 커서 값. */
export type PaceTold = Record<string, number[]>;

export interface PaceWarning {
	key: string;
	provider: string;
	label: string;
	usedPct: number;
	resetsAt: number;
	windowMs: number;
	runsOutInMs: number;
	resetInMs: number;
}

/** 지금 속도로 남은 양을 다 쓰기까지 걸리는 ms. 초기화가 먼저이거나 속도를 믿을 수 없으면 `undefined`. */
export function runsOutInMs(usedPct: number, windowMs: number, resetInMs: number): number | undefined {
	if (![usedPct, windowMs, resetInMs].every(Number.isFinite)) return undefined;
	if (usedPct <= 0 || usedPct >= 100 || windowMs <= 0 || resetInMs <= 0) return undefined;
	const elapsed = windowMs - resetInMs;
	if (elapsed < windowMs * MIN_ELAPSED_FRACTION) return undefined;
	const runsOut = ((100 - usedPct) / usedPct) * elapsed;
	return runsOut < resetInMs ? runsOut : undefined;
}

/** 기억한 `resetsAt`들 중 어느 것과도 창 길이의 절반 안에서 겹치지 않으면 새 창이다. */
export function isNewWindow(toldResetsAt: unknown, resetsAt: number, windowMs: number): boolean {
	if (!Array.isArray(toldResetsAt)) return true;
	return !toldResetsAt.some(
		(value) => typeof value === "number" && Number.isFinite(value) && Math.abs(value - resetsAt) < windowMs / 2,
	);
}

/** 장부 커서 문자열을 읽는다. 없거나 깨졌으면 `undefined`(첫 조회). */
export function parsePaceTold(raw: string | undefined): PaceTold | undefined {
	if (raw === undefined) return undefined;
	try {
		const value: unknown = JSON.parse(raw);
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		const told: PaceTold = {};
		for (const [key, list] of Object.entries(value)) {
			if (Array.isArray(list)) told[key] = list.filter((item): item is number => Number.isFinite(item));
		}
		return told;
	} catch {
		return undefined;
	}
}

/** 경고를 올리는 데 성공한 열쇠들의 창을 기억에 더한다. */
export function withTold(told: PaceTold, warnings: readonly PaceWarning[]): PaceTold {
	const next: PaceTold = Object.fromEntries(Object.entries(told).map(([key, list]) => [key, [...list]]));
	for (const warning of warnings) next[warning.key] = [...(next[warning.key] ?? []), warning.resetsAt];
	return next;
}

export interface PaceOptions {
	now: number;
	holdPct: number;
	providers?: readonly string[] | undefined;
	/** 커서가 없던 첫 조회: 알리지 않고 이미 조건을 넘은 창만 기억한다. */
	first: boolean;
}

/**
 * 응답에서 경고할 창을 고른다. `told`는 만료된 기억을 뺀 새 커서 값이고, 경고한 창은 들어 있지 않다(게시에 성공하면
 * `withTold`로 더한다). 첫 조회라면 경고 대신 조건을 넘은 창이 `told`에 들어간다.
 */
export function evaluatePace(
	response: UsageResponse,
	told: PaceTold,
	options: PaceOptions,
): { warnings: PaceWarning[]; told: PaceTold } {
	const { now, holdPct, first } = options;
	const allowed = options.providers === undefined ? undefined : new Set(options.providers.map((p) => p.toLowerCase()));
	const kept: PaceTold = {};
	for (const [key, list] of Object.entries(told)) {
		const live = list.filter((resetsAt) => resetsAt > now);
		if (live.length > 0) kept[key] = live;
	}
	const warnings: PaceWarning[] = [];
	const suppressed: PaceWarning[] = [];
	for (const report of response.reports) {
		const provider = report.provider.trim().toLowerCase();
		if (provider === "" || (allowed !== undefined && !allowed.has(provider))) continue;
		for (const limit of report.limits) {
			const { window } = limit;
			const usedPct = usedPercentOfLimit(limit);
			if (window?.resetsAt === undefined || window.durationMs === undefined || usedPct === undefined) continue;
			if (usedPct >= holdPct) continue;
			const resetInMs = window.resetsAt - now;
			const runsOut = runsOutInMs(usedPct, window.durationMs, resetInMs);
			if (runsOut === undefined) continue;
			const key = `${provider}:${window.id}:${limit.label}`;
			if (!isNewWindow(kept[key], window.resetsAt, window.durationMs)) continue;
			const warning = {
				key,
				provider,
				label: causeLabel(limit),
				usedPct,
				resetsAt: window.resetsAt,
				windowMs: window.durationMs,
				runsOutInMs: runsOut,
				resetInMs,
			};
			// 같은 호출 안에서 같은 창을 두 번 세지 않게, 앞서 모은 항목과도 비교한다.
			const seen = [...warnings, ...suppressed].filter((other) => other.key === key).map((other) => other.resetsAt);
			if (!isNewWindow(seen, window.resetsAt, window.durationMs)) continue;
			(first ? suppressed : warnings).push(warning);
		}
	}
	return { warnings, told: withTold(kept, suppressed) };
}

/** `1일 3시간`, `2시간 5분`, `45분` 꼴의 기간. */
function formatSpan(ms: number): string {
	const minutes = Math.max(1, Math.round(ms / 60_000));
	const days = Math.floor(minutes / 1440);
	const hours = Math.floor((minutes % 1440) / 60);
	const rest = minutes % 60;
	if (days > 0) return hours > 0 ? `${days}일 ${hours}시간` : `${days}일`;
	if (hours > 0) return rest > 0 ? `${hours}시간 ${rest}분` : `${hours}시간`;
	return `${rest}분`;
}

export function formatPaceWarning(warning: PaceWarning, timezone: string): string {
	const name = PROVIDER_NAMES[warning.provider] ?? warning.provider;
	const reset = holdResetFormat(timezone).format(new Date(warning.resetsAt));
	return (
		`🔋 ${name} ${warning.label} ${Math.round(warning.usedPct)}% 사용 · 지금 속도면 약 ${formatSpan(warning.runsOutInMs)}에 소진 · ` +
		`초기화 ${reset}(${formatSpan(warning.resetInMs)} 뒤)`
	);
}
