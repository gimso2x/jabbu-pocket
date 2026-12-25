// 데몬 공용 프로바이더 해석: daemon-quota의 보류 계산이 쓰는 단일 출처.
import { sameModelBase, seenModelCursorKey } from "../core/mailbox-model-hold";
import { expectedOriginSettings } from "../core/presets";
import { providerOfModel } from "../ops/quota-gate";
import type { Store } from "../store/db";
import type { DaemonContext } from "./daemon-context";
import { getRuntime } from "./runtime";

/**
 * 한 대화의 유효 프로바이더: 다음 턴이 고를 모델(`expectedOriginSettings`의 순서, 레인 workerModel은 고정 모델 다음).
 * 공급자 없이 적은 모델은 그 대화의 자식이 같은 이름으로 마지막에 보고한 공급자를 쓰고, 보고가 없으면 모른다(undefined).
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
		const { pinnedModel, unpinnedModel } = expectedOriginSettings(
			{
				store,
				originKey,
				presets: () => config.presets,
				defaultModel: config.model,
				defaultThinking: config.thinking,
			},
			store.getOrigin(originKey),
		);
		model = pinnedModel ?? store.getLaneByOrigin(originKey)?.meta.workerModel ?? unpinnedModel;
		const seen = model?.includes("/") === false ? store.getCursor(seenModelCursorKey(originKey)) : undefined;
		if (model !== undefined && seen !== undefined && sameModelBase(model, seen)) model = seen;
	}
	return getRuntime(config.agent).resolveDefaultProvider(providerOfModel(model));
}
