// `council` 설정 검증기(`!council` 협의 명령): `config.ts` 줄 수 상한을 지키기 위해 분리한다.
import { asRecord, invalid, optionalInt, optionalString } from "./config-validate";

/** `!council` 설정: 협의에 참여할 omp 모델 2~4개와 종합 모델·비판 라운드·호출당 제한 시간·대체 모델. */
export interface CouncilConfig {
	models: string[];
	/** 참여 모델 → 대체 모델: 그 모델의 독립 답변이 실패(한도 소진·시간 초과 등)로 끝났을 때 대체 모델로 한 번 다시 묻는다. */
	fallbacks?: Record<string, string>;
	synthModel?: string;
	/** 도구 호출을 지원하지 않는 텍스트 전용 모델 id 목록: `--tools` 대신 `--no-tools`로 호출한다. */
	noToolModels?: string[];
	critiqueRounds?: 0 | 1;
	timeoutSec?: number;
}

export const COUNCIL_MIN_MODELS = 2;
export const COUNCIL_MAX_MODELS = 4;
const COUNCIL_KEYS = new Set(["models", "fallbacks", "noToolModels", "synthModel", "critiqueRounds", "timeoutSec"]);
/** omp 모델 id(`provider/id`)에 쓰는 글자만 허용한다: 인자로 그대로 `--model`에 들어간다. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/** `council`: `{ models: 2..4개 모델 id, fallbacks?: { 참여 모델: 대체 모델 }, synthModel?, critiqueRounds?: 0|1, timeoutSec?: 10..3600 }`. */
export function councilOf(configPath: string, value: unknown): CouncilConfig | undefined {
	if (value === undefined) return undefined;
	const record = asRecord(value);
	if (record === undefined) invalid(configPath, "council");
	for (const key of Object.keys(record)) if (!COUNCIL_KEYS.has(key)) invalid(configPath, `council.${key}`);
	const models = record.models;
	if (
		!Array.isArray(models) ||
		models.length < COUNCIL_MIN_MODELS ||
		models.length > COUNCIL_MAX_MODELS ||
		models.some((model, i) => typeof model !== "string" || !MODEL_ID.test(model) || models.indexOf(model) !== i)
	) {
		invalid(configPath, "council.models");
	}
	const fallbacks = fallbacksOf(configPath, record.fallbacks, models as string[]);
	const synthModel = optionalString(configPath, record, "synthModel", "council.synthModel");
	if (synthModel !== undefined && !MODEL_ID.test(synthModel)) invalid(configPath, "council.synthModel");
	const allowed = new Set([
		...(models as string[]),
		...Object.values(fallbacks ?? {}),
		...(synthModel ? [synthModel] : []),
	]);
	const noToolModels = noToolModelsOf(configPath, record.noToolModels, allowed);
	const rounds = record.critiqueRounds;
	if (rounds !== undefined && rounds !== 0 && rounds !== 1) invalid(configPath, "council.critiqueRounds");
	let timeoutSec: number | undefined;
	try {
		timeoutSec = optionalInt(configPath, record, "timeoutSec", 10, 3600);
	} catch {
		invalid(configPath, "council.timeoutSec");
	}
	return {
		models: models as string[],
		...(fallbacks === undefined ? {} : { fallbacks }),
		...(noToolModels === undefined ? {} : { noToolModels }),
		...(synthModel === undefined ? {} : { synthModel }),
		...(rounds === undefined ? {} : { critiqueRounds: rounds }),
		...(timeoutSec === undefined ? {} : { timeoutSec }),
	};
}

/** `council.fallbacks`: 키는 `models`에 있는 모델, 값은 `models`에 없는 모델 id — 값은 서로 달라야 한다. */
function fallbacksOf(configPath: string, value: unknown, models: string[]): Record<string, string> | undefined {
	if (value === undefined) return undefined;
	const record = asRecord(value);
	if (record === undefined) invalid(configPath, "council.fallbacks");
	for (const [model, fallback] of Object.entries(record)) {
		if (
			!models.includes(model) ||
			typeof fallback !== "string" ||
			!MODEL_ID.test(fallback) ||
			models.includes(fallback)
		) {
			invalid(configPath, "council.fallbacks");
		}
	}
	if (new Set(Object.values(record)).size !== Object.keys(record).length) invalid(configPath, "council.fallbacks");
	return record as Record<string, string>;
}

/** `council.noToolModels`: 협의에 등장하는 모델 id의 중복 없는 배열. */
function noToolModelsOf(configPath: string, value: unknown, allowed: Set<string>): string[] | undefined {
	if (value === undefined) return undefined;
	if (
		!Array.isArray(value) ||
		value.some((m, i) => typeof m !== "string" || !allowed.has(m) || value.indexOf(m) !== i)
	) {
		invalid(configPath, "council.noToolModels");
	}
	return value as string[];
}
