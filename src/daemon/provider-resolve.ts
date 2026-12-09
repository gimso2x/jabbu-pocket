// 데몬 공용 프로바이더 해석: daemon-quota의 보류 계산이 쓰는 단일 출처.
import { MONITOR_ORIGIN_PREFIX } from "../core/origin-prefixes";
import { providerOfModel } from "../ops/quota-gate";
import type { DaemonContext } from "./daemon-context";
import { taskOfOrigin } from "./daemon-task-resume";
import { getRuntime } from "./runtime";

/**
 * 한 대화의 유효 프로바이더: 레인·[TASK]·모니터·origin 모델 → 부모 origin 모델 → 기본 모델 순으로 읽는다.
 * `agent: "agy"`일 때는 명시적으로 non-agy 모델을 쓴 경우가 아니면 `"agy"`(quotaGate 활성 여부와 무관).
 * daemon-quota의 보류 계산이 쓰는 단일 출처다.
 */
export function effectiveProviderOfOrigin(ctx: DaemonContext, originKey: string): string | undefined {
	const store = ctx.store;
	const config = ctx.options.config;
	let model: string | null | undefined;
	if (store !== undefined) {
		model = store.getLaneByOrigin(originKey)?.meta.workerModel ?? taskOfOrigin(store.tasks, originKey)?.workerModel;
		if (model === undefined && originKey.startsWith(MONITOR_ORIGIN_PREFIX)) {
			model = store.monitors.getMonitor(originKey.slice(MONITOR_ORIGIN_PREFIX.length))?.model;
		}
		if (model === undefined) {
			model = store.getOrigin(originKey)?.model;
			if (model === null || model === undefined) {
				const threadMark = originKey.indexOf("/t/");
				if (threadMark !== -1) model = store.getOrigin(originKey.slice(0, threadMark))?.model;
			}
		}
	}
	const provider = providerOfModel(model ?? config.model);
	return getRuntime(config.agent).resolveDefaultProvider(provider);
}
