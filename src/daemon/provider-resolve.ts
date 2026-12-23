// 데몬 공용 프로바이더 해석: daemon-quota의 보류 계산이 쓰는 단일 출처.
import { expectedOriginSettings } from "../core/mailbox-settings";
import { providerOfModel } from "../ops/quota-gate";
import type { Store } from "../store/db";
import type { DaemonContext } from "./daemon-context";
import { getRuntime } from "./runtime";

/**
 * 한 대화의 유효 프로바이더: 다음 턴이 고를 모델(레인 workerModel → 고정 모델(모니터·대화·부모) → 프리셋 → 기본 모델).
 * `agent: "agy"`일 때는 명시적으로 non-agy 모델을 쓴 경우가 아니면 `"agy"`(quotaGate 활성 여부와 무관).
 * daemon-quota의 보류 계산이 쓰는 단일 출처다.
 */
export function effectiveProviderOfOrigin(
	ctx: Pick<DaemonContext, "options"> & { store: Store | undefined },
	originKey: string,
): string | undefined {
	const store = ctx.store;
	const config = ctx.options.config;
	let model = config.model;
	if (store !== undefined) {
		// A conversation without a ledger row yet pins nothing of its own, but may inherit its channel's or monitor's.
		const origin = store.getOrigin(originKey) ?? {
			originKey,
			epoch: 0,
			sessionDir: "",
			updatedAt: 0,
			sessionFile: null,
			model: null,
			thinking: null,
		};
		model =
			store.getLaneByOrigin(originKey)?.meta.workerModel ??
			expectedOriginSettings(
				{
					store,
					originKey,
					presets: () => config.presets,
					defaultModel: config.model,
					defaultThinking: config.thinking,
				},
				origin,
			).model;
	}
	return getRuntime(config.agent).resolveDefaultProvider(providerOfModel(model));
}
