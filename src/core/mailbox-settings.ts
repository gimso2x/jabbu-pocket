import type { Logger } from "../log";
import type { OmpSessionDriver } from "../omp/driver";
import type { OriginRow } from "../store/db-rows";
import { clearPresetFailure, isPresetAbandoned, recordPresetFailure } from "./mailbox-session-guard";
import { splitListedModel } from "./model-id";
import { expectedOriginSettings, type OriginSettingsDeps } from "./presets";

/** Switches a restored session away from a vanished model to the chat-chosen or config default fallback. */
export async function healStaleSessionModel(
	input: OriginSettingsDeps & {
		driver: OmpSessionDriver;
		origin: OriginRow;
		log: Logger;
		models?: string[] | undefined;
	},
): Promise<{ outcome: "noop" | "replaced" | "no_fallback"; activeModel: string | undefined }> {
	const { driver, originKey, origin, log, models } = input;
	const active = (await driver.state()).model;
	if (active === undefined) return { outcome: "noop", activeModel: undefined };
	const listed = models ?? (await driver.availableModels());
	if (listed.includes(active)) return { outcome: "noop", activeModel: active };
	const { pinnedModel, unpinnedModel } = expectedOriginSettings(input, origin);
	const fallback = [pinnedModel, unpinnedModel]
		.map((model) => (model == null ? undefined : splitListedModel(listed, model).model))
		.find((model) => model !== undefined && listed.includes(model));
	if (fallback === undefined) {
		log.warn("model_stale_no_fallback", { origin: originKey, model: active });
		return { outcome: "no_fallback", activeModel: active };
	}
	await driver.setModel(fallback);
	log.warn("model_stale_replaced", { origin: originKey, from: active, to: fallback });
	return { outcome: "replaced", activeModel: fallback };
}

/** Re-applies chat-chosen model/thinking whenever a child opens the session; invalid choices only warn. */
export async function applyOriginSettings(
	input: OriginSettingsDeps & { driver: OmpSessionDriver; origin: OriginRow; log: Logger },
): Promise<string | undefined> {
	const { driver, store, originKey, origin, log } = input;
	const { pinnedModel: model, pinnedThinking } = expectedOriginSettings(input, origin);
	let activeModel: string | undefined;
	const models = await driver.availableModels().catch((error: unknown) => {
		log.warn("models_list_failed", { origin: originKey, error: String(error) });
		return undefined;
	});
	const target = model === null ? undefined : splitListedModel(models, model);
	let suffixThinking: string | undefined;
	if (model !== null && target !== undefined && !isPresetAbandoned(store, originKey, "model", model)) {
		if (models !== undefined && !models.includes(target.model)) {
			log.warn("model_apply_unavailable", { origin: originKey, model });
			recordPresetFailure(store, originKey, "model", model, new Error(`model_unavailable: ${model}`), log);
		} else {
			await driver.setModel(target.model).then(
				(applied) => {
					activeModel = applied;
					suffixThinking = target.thinking;
					clearPresetFailure(store, originKey, "model");
				},
				(error: unknown) => {
					log.warn("model_apply_failed", { origin: originKey, model, error: String(error) });
					recordPresetFailure(store, originKey, "model", model, error, log);
				},
			);
		}
	}
	// A pinned thinking beats the suffix, as omp's `--thinking` does at spawn.
	const thinking = pinnedThinking ?? suffixThinking;
	if (thinking !== undefined && !isPresetAbandoned(store, originKey, "thinking", thinking)) {
		await driver.setThinking(thinking).then(
			() => clearPresetFailure(store, originKey, "thinking"),
			(error: unknown) => {
				log.warn("thinking_apply_failed", { origin: originKey, thinking, error: String(error) });
				recordPresetFailure(store, originKey, "thinking", thinking, error, log);
			},
		);
	}
	const healed = await healStaleSessionModel({ ...input, models }).catch((error: unknown) => {
		log.warn("model_heal_failed", { origin: originKey, error: String(error) });
		return undefined;
	});
	return healed?.activeModel ?? activeModel;
}
