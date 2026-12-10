// `threadTitle` 설정 검증기(새 오너 스레드의 자동 제목): `config.ts` 줄 수 상한을 지키기 위해 분리한다.
import { asRecord, invalid, optionalInt, optionalString } from "./config-validate";

/** 스레드 제목 생성 호출의 기본 제한 시간(ms). */
export const THREAD_TITLE_TIMEOUT_DEFAULT_MS = 5_000;
/** 스레드 제목 생성 호출 제한 시간의 상한(ms). */
export const THREAD_TITLE_TIMEOUT_MAX_MS = 15_000;

/** 새 오너 스레드 이름을 지을 때 쓰는 한 번짜리 `omp -p` 호출의 설정. */
export interface ThreadTitleConfig {
	enabled: boolean;
	/** `--model <model>`(없으면 omp 설정의 기본 모델). */
	model?: string;
	timeoutMs: number;
}

/** 허용 키(그 밖의 키는 `threadTitle.<key>`로 거부). */
const KEYS: Record<string, true> = { enabled: true, model: true, timeoutMs: true };

/** `threadTitle`: `{ enabled?, model?, timeoutMs? }`. 키가 없으면 undefined(기본 켜짐·기본 한도). */
export function threadTitleOf(configPath: string, value: unknown): ThreadTitleConfig | undefined {
	if (value === undefined) return undefined;
	const record = asRecord(value);
	if (record === undefined) invalid(configPath, "threadTitle");
	for (const key of Object.keys(record)) if (KEYS[key] !== true) invalid(configPath, `threadTitle.${key}`);
	const enabled = record.enabled;
	if (enabled !== undefined && typeof enabled !== "boolean") invalid(configPath, "threadTitle.enabled");
	const model = optionalString(configPath, record, "model", "threadTitle.model");
	const timeoutMs = optionalInt(configPath, record, "timeoutMs", 1, THREAD_TITLE_TIMEOUT_MAX_MS);
	return {
		enabled: enabled !== false,
		...(model === undefined ? {} : { model }),
		timeoutMs: timeoutMs ?? THREAD_TITLE_TIMEOUT_DEFAULT_MS,
	};
}
