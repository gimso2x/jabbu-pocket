// 정기 루틴 설정(`config.routines`): ownerDistill·selfRetro·memoryAudit 블록을 검증한다.
// 거부 필드 이름은 언제나 `routines.<이름>.<키>` 형식이라 어느 블록의 어느 키인지 바로 보인다.

import {
	asRecord,
	invalid,
	MODEL_ID,
	OMP_THINKING_LEVELS,
	optionalArgList,
	optionalBool,
	optionalInt,
} from "./config-validate";
import { CronError, parseCron } from "./cron";

export const ROUTINE_NAMES = ["ownerDistill", "selfRetro", "memoryAudit"] as const;
export type RoutineName = (typeof ROUTINE_NAMES)[number];
export const DEFAULT_ROUTINE_CRONS: Readonly<Record<RoutineName, string>> = {
	ownerDistill: "15 23 * * *",
	selfRetro: "30 23 * * *",
	memoryAudit: "0 5 * * 0",
};
export type RoutineThinking = (typeof OMP_THINKING_LEVELS)[number];

export interface RoutineConfig {
	enabled: boolean;
	cron: string;
	channel?: string;
	copyChannel?: string;
	model?: string;
	thinking?: RoutineThinking;
	/** ownerDistill·selfRetro가 훑는 기간(시간). */
	hours?: number;
	maxBytes?: number;
	maxDecisions?: number;
	/** selfRetro가 회고할 저장소들(절대 경로). */
	repos?: string[];
	/** memoryAudit이 한 번에 볼 항목 수. */
	limit?: number;
	keepSnapshots?: number;
}

export interface RoutinesConfig {
	ownerDistill?: RoutineConfig;
	selfRetro?: RoutineConfig;
	memoryAudit?: RoutineConfig;
}

const COMMON_KEYS = ["enabled", "cron", "channel", "copyChannel", "model", "thinking"] as const;
/** 각 루틴에만 허용되는 키(위 공통 키에 더해진다). */
const OWN_KEYS: Readonly<Record<RoutineName, readonly string[]>> = {
	ownerDistill: ["hours", "maxBytes", "maxDecisions"],
	selfRetro: ["hours", "repos"],
	memoryAudit: ["limit", "keepSnapshots"],
};
const DISCORD_ID = /^\d+$/;

export function isRoutineName(value: string): value is RoutineName {
	return (ROUTINE_NAMES as readonly string[]).includes(value);
}

/** `routines` 블록을 파싱·검증한다. 없으면 undefined(전부 꺼짐), 블록이 있으면 `enabled` 기본 true. */
export function routinesOf(configPath: string, value: unknown): RoutinesConfig | undefined {
	if (value === undefined) return undefined;
	const record = asRecord(value);
	if (record === undefined) invalid(configPath, "routines");
	const routines: Partial<Record<RoutineName, RoutineConfig>> = {};
	for (const key of Object.keys(record)) {
		if (!isRoutineName(key)) invalid(configPath, `routines.${key}`);
		routines[key] = routineOf(configPath, key, record[key]);
	}
	return { ...routines };
}

/** 설정된 루틴 이름을 ROUTINE_NAMES 순서로 돌려준다(블록이 없거나 `enabled: false`면 빠진다). */
export function enabledRoutineNames(routines: RoutinesConfig | undefined): RoutineName[] {
	if (routines === undefined) return [];
	return ROUTINE_NAMES.filter((name) => routines[name]?.enabled === true);
}

/** `routines.<이름>.<키>` 필드 이름으로 값을 헬퍼에 넘기기 위한 한 키짜리 객체. */
function at(field: string, key: string, value: unknown): Record<string, unknown> {
	return { [`${field}.${key}`]: value };
}

function discordIdOf(
	configPath: string,
	record: Record<string, unknown>,
	key: string,
	field: string,
): string | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !DISCORD_ID.test(value)) invalid(configPath, `${field}.${key}`);
	return value;
}

function routineOf(configPath: string, name: RoutineName, value: unknown): RoutineConfig {
	const field = `routines.${name}`;
	const record = asRecord(value);
	if (record === undefined) invalid(configPath, field);
	const allowed = new Set<string>([...COMMON_KEYS, ...OWN_KEYS[name]]);
	for (const key of Object.keys(record)) if (!allowed.has(key)) invalid(configPath, `${field}.${key}`);

	const enabled = optionalBool(configPath, at(field, "enabled", record.enabled), `${field}.enabled`) ?? true;
	const cron = record.cron ?? DEFAULT_ROUTINE_CRONS[name];
	if (typeof cron !== "string") invalid(configPath, `${field}.cron`);
	try {
		parseCron(cron);
	} catch (error) {
		if (error instanceof CronError) invalid(configPath, `${field}.cron`);
		throw error;
	}
	const channel = discordIdOf(configPath, record, "channel", field);
	const copyChannel = discordIdOf(configPath, record, "copyChannel", field);
	const model = record.model;
	if (model !== undefined && (typeof model !== "string" || !MODEL_ID.test(model)))
		invalid(configPath, `${field}.model`);
	const thinking = OMP_THINKING_LEVELS.find((candidate) => candidate === record.thinking);
	if (record.thinking !== undefined && thinking === undefined) invalid(configPath, `${field}.thinking`);
	const int = (key: string, min: number, max: number): number | undefined =>
		optionalInt(configPath, at(field, key, record[key]), `${field}.${key}`, min, max);
	const hours = int("hours", 1, 168);
	const maxBytes = int("maxBytes", 1024, 131_072);
	const maxDecisions = int("maxDecisions", 1, 100);
	const limit = int("limit", 1, 500);
	const keepSnapshots = int("keepSnapshots", 1, 52);
	const repos = optionalArgList(configPath, record, "repos", `${field}.repos`);

	return {
		enabled,
		cron,
		...(channel === undefined ? {} : { channel }),
		...(copyChannel === undefined ? {} : { copyChannel }),
		...(model === undefined ? {} : { model }),
		...(thinking === undefined ? {} : { thinking }),
		...(hours === undefined ? {} : { hours }),
		...(maxBytes === undefined ? {} : { maxBytes }),
		...(maxDecisions === undefined ? {} : { maxDecisions }),
		...(repos === undefined ? {} : { repos }),
		...(limit === undefined ? {} : { limit }),
		...(keepSnapshots === undefined ? {} : { keepSnapshots }),
	};
}
