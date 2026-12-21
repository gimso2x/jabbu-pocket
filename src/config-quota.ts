// `quotaGate` 및 `costCap` 설정 검증기: `config.ts` 줄 수 상한을 지키기 위해 분리한다.
import { definedOnly, invalid, optionalInt, recordAt, rejectUnknownKeys } from "./config-validate";

/** 프로바이더별 쿼터 게이트 동작 모드: `hold`(새 작업 차단, 기본값) 또는 `warn`(경보·기록 전용). */
export type QuotaGateMode = "hold" | "warn";

/** 프로바이더별 쿼터 게이트 설정(`config.quotaGate`). */
export interface QuotaGateConfig {
	holdPct?: number;
	pollMinutes?: number;
	providers?: string[];
	mode?: QuotaGateMode;
}

const QUOTA_GATE_KEYS = new Set(["holdPct", "pollMinutes", "providers", "mode"]);
const PROVIDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** `quotaGate`: `{ holdPct?: 1..100, pollMinutes?: 1..60, providers?: string[], mode?: "hold" | "warn" }`. */
export function quotaGateOf(configPath: string, value: unknown): QuotaGateConfig | undefined {
	if (value === undefined) return undefined;
	const record = recordAt(configPath, value, "quotaGate");
	rejectUnknownKeys(configPath, record, "quotaGate", QUOTA_GATE_KEYS);
	const holdPct = optionalInt(configPath, record, "holdPct", 1, 100, "quotaGate.holdPct");
	const pollMinutes = optionalInt(configPath, record, "pollMinutes", 1, 60, "quotaGate.pollMinutes");
	let providers: string[] | undefined;
	if (record.providers !== undefined) {
		if (
			!Array.isArray(record.providers) ||
			record.providers.length === 0 ||
			record.providers.some((item) => typeof item !== "string" || !PROVIDER_NAME.test(item))
		) {
			invalid(configPath, "quotaGate.providers");
		}
		providers = [...new Set((record.providers as string[]).map((item) => item.toLowerCase()))];
	}
	const mode = record.mode;
	if (mode !== undefined && mode !== "hold" && mode !== "warn") invalid(configPath, "quotaGate.mode");
	return definedOnly({ holdPct, pollMinutes, providers, mode });
}

/** `costCap`: `{ turnUsd?: >0, dailyUsd?: >0 }`. */
export function costCapOf(configPath: string, value: unknown): { turnUsd?: number; dailyUsd?: number } | undefined {
	if (value === undefined) return undefined;
	const record = recordAt(configPath, value, "costCap");
	for (const key of Object.keys(record)) {
		if (key !== "turnUsd" && key !== "dailyUsd") invalid(configPath, `costCap.${key}`);
		const limit = record[key];
		if (limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0)) {
			invalid(configPath, `costCap.${key}`);
		}
	}
	return definedOnly({
		turnUsd: record.turnUsd as number | undefined,
		dailyUsd: record.dailyUsd as number | undefined,
	});
}

/** 턴 타임아웃 설정(`config.turnTimeouts`): 첫 응답 대기와 모니터 첫 이벤트 중단 한도(초). */
export interface TurnTimeoutsConfig {
	firstEventSeconds?: number;
	monitorFirstEventAbortSeconds?: number;
}

const TURN_TIMEOUTS_KEYS = new Set(["firstEventSeconds", "monitorFirstEventAbortSeconds"]);

/** `turnTimeouts`: `{ firstEventSeconds?: 10..600, monitorFirstEventAbortSeconds?: 30..1200 }`. */
export function turnTimeoutsOf(configPath: string, value: unknown): TurnTimeoutsConfig | undefined {
	if (value === undefined) return undefined;
	const record = recordAt(configPath, value, "turnTimeouts");
	rejectUnknownKeys(configPath, record, "turnTimeouts", TURN_TIMEOUTS_KEYS);
	const firstEventSeconds = optionalInt(
		configPath,
		record,
		"firstEventSeconds",
		10,
		600,
		"turnTimeouts.firstEventSeconds",
	);
	const monitorFirstEventAbortSeconds = optionalInt(
		configPath,
		record,
		"monitorFirstEventAbortSeconds",
		30,
		1200,
		"turnTimeouts.monitorFirstEventAbortSeconds",
	);
	return definedOnly({ firstEventSeconds, monitorFirstEventAbortSeconds });
}
