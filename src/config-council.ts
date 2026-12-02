// `council` 설정 검증기(`!council` 협의 명령): `config.ts` 줄 수 상한을 지키기 위해 분리한다.
import { asRecord, invalid, optionalInt, optionalString } from "./config-validate";

/** `!council` 설정: 협의에 참여할 omp 모델 2~4개와 종합 모델·비판 라운드·호출당 제한 시간. */
export interface CouncilConfig {
	models: string[];
	synthModel?: string;
	critiqueRounds?: 0 | 1;
	timeoutSec?: number;
}

export const COUNCIL_MIN_MODELS = 2;
export const COUNCIL_MAX_MODELS = 4;
const COUNCIL_KEYS = new Set(["models", "synthModel", "critiqueRounds", "timeoutSec"]);
/** omp 모델 id(`provider/id`)에 쓰는 글자만 허용한다: 인자로 그대로 `--model`에 들어간다. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/** `council`: `{ models: 2..4개 모델 id, synthModel?, critiqueRounds?: 0|1, timeoutSec?: 10..3600 }`. */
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
		models.some((model) => typeof model !== "string" || !MODEL_ID.test(model)) ||
		new Set(models).size !== models.length
	) {
		invalid(configPath, "council.models");
	}
	const synthModel = optionalString(configPath, record, "synthModel", "council.synthModel");
	if (synthModel !== undefined && !MODEL_ID.test(synthModel)) invalid(configPath, "council.synthModel");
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
		...(synthModel === undefined ? {} : { synthModel }),
		...(rounds === undefined ? {} : { critiqueRounds: rounds }),
		...(timeoutSec === undefined ? {} : { timeoutSec }),
	};
}
