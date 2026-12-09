import type { MonitorInfo } from "./snapshot-monitors";
import { esc } from "./text";

type ModelOf = Pick<MonitorInfo, "deliver" | "model" | "thinking">;
type HealthOf = Pick<MonitorInfo, "running" | "failStreak" | "openIncidents" | "checkError">;
type TroubledOf = Pick<MonitorInfo, "openIncidents" | "failStreak" | "checkError">;

/** The detail page's model cell (plain text, not escaped yet). A verbatim monitor posts without a turn, so no model runs. */
export const monitorModelDetail = (monitor: ModelOf): string =>
	monitor.deliver === "verbatim"
		? "쓰지 않음 · 턴 없이 스크립트 출력을 그대로 보냄"
		: `${monitor.model ?? "기본 모델"}${monitor.thinking === null ? "" : ` · thinking ${monitor.thinking}`}`;

export const isMonitorTroubled = (m: TroubledOf): boolean =>
	m.openIncidents > 0 || m.failStreak > 0 || m.checkError != null;

export function monitorHealthBadges(m: HealthOf, badge: (t: string, tone: string, html?: string) => string): string[] {
	const out: string[] = [];
	if (m.running) out.push(badge("실행 중", "is-info"));
	if (m.failStreak > 0) out.push(badge(m.failStreak > 1 ? `연속 실패 ${m.failStreak}회` : "최근 실패", "is-danger"));
	if (m.openIncidents > 0) out.push(badge(`인시던트 ${m.openIncidents}`, "is-danger"));
	if (m.checkError != null) {
		const e = m.checkError;
		out.push(
			badge(
				"",
				"is-danger",
				`<span title="${esc(e.message)}">${e.streak > 1 ? `점검 오류 ×${e.streak}` : "점검 오류"}</span>`,
			),
		);
	}
	return out;
}
