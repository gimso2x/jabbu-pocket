// 루틴 설정 검사: 수동 모니터와의 중복, 같은 날 실행 순서, 다음 발화 시각. 설정 오류는 던지지 않고 결과로 돌려준다.
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	enabledRoutineNames,
	ROUTINE_NAMES,
	type RoutineConfig,
	type RoutineName,
	type RoutinesConfig,
} from "../config-routines";
import { CronError, type CronSchedule, nextFire, parseCron } from "../cron";

/** 루틴별로 같은 일을 하는 수동 모니터 이름을 잡는 정규식. */
const MANUAL_OVERLAP_PATTERNS: Record<RoutineName, readonly RegExp[]> = {
	ownerDistill: [/관찰지/, /증류/],
	selfRetro: [/자체\s*회고/, /회고/],
	memoryAudit: [/기억\s*교정/],
};

/** 홈의 장부에서 활성 모니터 이름을 읽는다. 장부가 없거나 옛 스키마면 비교할 모니터가 없다. */
export function readActiveMonitorNames(homeDir: string): string[] {
	const path = join(homeDir, "jabbu.db");
	if (!existsSync(path)) return [];
	let db: Database | undefined;
	try {
		db = new Database(path, { readonly: true });
		const rows = db.query("SELECT name FROM monitors WHERE enabled = 1").all() as Array<{ name: string }>;
		return rows.map((row) => row.name);
	} catch {
		// 아직 장부가 없거나 옛 스키마면 비교할 모니터가 없다
		return [];
	} finally {
		db?.close();
	}
}

export interface RoutineOverlapHit {
	routine: RoutineName;
	monitor: string;
}

/** 활성 루틴마다 같은 일을 하는 수동 모니터를 찾는다(ROUTINE_NAMES 순서). */
export function routineManualMonitorOverlap(
	routines: RoutinesConfig | undefined,
	monitors: readonly string[],
): RoutineOverlapHit[] {
	const enabled = new Set(enabledRoutineNames(routines));
	const hits: RoutineOverlapHit[] = [];
	for (const routine of ROUTINE_NAMES) {
		if (!enabled.has(routine)) continue;
		const patterns = MANUAL_OVERLAP_PATTERNS[routine];
		for (const monitor of monitors) {
			if (patterns.some((pattern) => pattern.test(monitor))) hits.push({ routine, monitor });
		}
	}
	return hits;
}

/** 하루 한 번 고정 cron이면 분 단위 시각(hour*60+minute), 아니면 undefined. */
function onceDailyMinute(cron: CronSchedule): number | undefined {
	// 모든 달·모든 날·모든 요일이어야 매일이다. `*/2`도 와일드 표지는 서지만 매일이 아니므로 표지 대신 값 집합을 본다.
	if (cron.months.size !== 12 || cron.daysOfMonth.size !== 31 || cron.daysOfWeek.size !== 7) return undefined;
	if (cron.hours.size !== 1 || cron.minutes.size !== 1) return undefined;
	const hour = [...cron.hours][0];
	const minute = [...cron.minutes][0];
	if (hour === undefined || minute === undefined) return undefined;
	return hour * 60 + minute;
}

/** cron 문자열을 분 단위 시각으로. 파싱 실패는 던지지 않고 undefined. */
function minuteOfDay(cron: string): number | undefined {
	try {
		return onceDailyMinute(parseCron(cron));
	} catch {
		// 깨진 cron은 순서 판정에서 제외한다
		return undefined;
	}
}

/** ownerDistill과 selfRetro가 같은 날 발화하는데 ownerDistill이 더 늦으면 그 이름을 돌려준다. */
export function routineOrderInverted(routines: RoutinesConfig | undefined): RoutineName | undefined {
	const enabled = new Set(enabledRoutineNames(routines));
	if (!enabled.has("ownerDistill") || !enabled.has("selfRetro")) return undefined;
	const owner = routines?.ownerDistill;
	const self = routines?.selfRetro;
	if (owner === undefined || self === undefined) return undefined;
	const ownerMinute = minuteOfDay(owner.cron);
	const selfMinute = minuteOfDay(self.cron);
	if (ownerMinute === undefined || selfMinute === undefined) return undefined;
	return ownerMinute > selfMinute ? "ownerDistill" : undefined;
}

/** 루틴 cron의 다음 발화 시각. cron 오류는 던지지 않고 undefined. */
export function nextRoutineFire(cfg: RoutineConfig, timezone: string, afterMs: number): number | undefined {
	try {
		return nextFire(parseCron(cfg.cron), timezone, afterMs);
	} catch (error) {
		if (error instanceof CronError) return undefined;
		throw error;
	}
}

/** 닥터 화면에 띄울 루틴 설정 경고. 루틴 설정이 없으면 빈 배열. */
export function routineDoctorWarnings(config: { homeDir: string; routines?: RoutinesConfig }): Array<{
	title: string;
	detail: string;
}> {
	if (config.routines === undefined) return [];
	const warnings: Array<{ title: string; detail: string }> = [];
	const monitors = readActiveMonitorNames(config.homeDir);
	for (const hit of routineManualMonitorOverlap(config.routines, monitors)) {
		warnings.push({
			title: "routine_manual_monitor_overlap",
			detail: `${hit.routine} overlaps active monitor "${hit.monitor}"`,
		});
	}
	if (routineOrderInverted(config.routines) !== undefined) {
		warnings.push({
			title: "routine_order_inverted",
			detail: "ownerDistill fires later than selfRetro on the same day; swap the crons",
		});
	}
	return warnings;
}
