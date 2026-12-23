import type { Logger } from "../log";
import type { OmpSessionDriver } from "../omp/driver";
import type { Store } from "../store/db";
import type { OriginRow } from "../store/db-rows";
import { clearPresetFailure, isPresetAbandoned, recordPresetFailure } from "./mailbox-session-guard";
import type { MailboxDeps } from "./mailbox-types";
import { splitListedModel } from "./model-id";
import { MONITOR_ORIGIN_PREFIX } from "./origin-prefixes";
import { resolveOriginPreset } from "./presets";

/** Effective chat-chosen model/thinking, inheriting from parent channel on threads (`/t/`). */
export function effectiveOriginSettings(
	store: Store,
	originKey: string,
	origin: OriginRow,
): { model: string | null; thinking: string | null } {
	if (originKey.startsWith(MONITOR_ORIGIN_PREFIX)) {
		const monitor = store.monitors.getMonitor(originKey.slice(MONITOR_ORIGIN_PREFIX.length));
		return { model: monitor?.model ?? origin.model, thinking: monitor?.thinking ?? origin.thinking };
	}
	const threadMark = originKey.indexOf("/t/");
	if (threadMark === -1 || (origin.model !== null && origin.thinking !== null)) {
		return { model: origin.model, thinking: origin.thinking };
	}
	const parent = store.getOrigin(originKey.slice(0, threadMark));
	if (parent === undefined) return { model: origin.model, thinking: origin.thinking };
	return { model: origin.model ?? parent.model, thinking: origin.thinking ?? parent.thinking };
}

/**
 * The model a child of `originKey` starts on when the chat pins none: the preset in force (`!preset`, the channel's for
 * a thread) when it names one, else the config default. `createBotDriverFactory` starts the child on the same model.
 */
export function originDefaultModel(
	deps: Pick<MailboxDeps, "store" | "originKey" | "presets" | "defaultModel">,
): string | undefined {
	return resolveOriginPreset(deps.store, deps.presets?.(), deps.originKey)?.preset.model ?? deps.defaultModel;
}

/** The preset thinking in force for `originKey`, else the config default thinking. */
export function originDefaultThinking(
	deps: Pick<MailboxDeps, "store" | "originKey" | "presets" | "defaultThinking">,
): string | undefined {
	return resolveOriginPreset(deps.store, deps.presets?.(), deps.originKey)?.preset.thinking ?? deps.defaultThinking;
}

/**
 * The model and thinking a conversation expects before a turn: a pinned model/thinking (the origin's, else its
 * parent channel's) beats the preset in force (thread, else channel), which beats the config defaults.
 */
export function expectedOriginSettings(
	deps: Pick<MailboxDeps, "store" | "originKey" | "presets" | "defaultModel" | "defaultThinking">,
	origin: OriginRow,
): {
	pinnedModel: string | null;
	pinnedThinking: string | null;
	model: string | undefined;
	thinking: string | undefined;
} {
	const effective = effectiveOriginSettings(deps.store, deps.originKey, origin);
	return {
		pinnedModel: effective.model,
		pinnedThinking: effective.thinking,
		model:
			effective.model ??
			resolveOriginPreset(deps.store, deps.presets?.(), deps.originKey)?.preset.model ??
			deps.defaultModel,
		thinking: effective.thinking ?? originDefaultThinking(deps),
	};
}

/** Switches a restored session away from a vanished model to the chat-chosen or config default fallback. */
export async function healStaleSessionModel(input: {
	driver: OmpSessionDriver;
	store: Store;
	originKey: string;
	origin: OriginRow;
	defaultModel: string | undefined;
	log: Logger;
	models?: string[] | undefined;
}): Promise<{ outcome: "noop" | "replaced" | "no_fallback"; activeModel: string | undefined }> {
	const { driver, store, originKey, origin, defaultModel, log, models } = input;
	const active = (await driver.state()).model;
	if (active === undefined) return { outcome: "noop", activeModel: undefined };
	const listed = models ?? (await driver.availableModels());
	if (listed.includes(active)) return { outcome: "noop", activeModel: active };
	const inherited = effectiveOriginSettings(store, originKey, origin).model;
	const fallback = [inherited, defaultModel]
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
export async function applyOriginSettings(input: {
	driver: OmpSessionDriver;
	store: Store;
	originKey: string;
	origin: OriginRow;
	defaultModel: string | undefined;
	log: Logger;
}): Promise<string | undefined> {
	const { driver, store, originKey, origin, defaultModel, log } = input;
	const { model, thinking: pinnedThinking } = effectiveOriginSettings(store, originKey, origin);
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
	const healed = await healStaleSessionModel({ driver, store, originKey, origin, defaultModel, log, models }).catch(
		(error: unknown) => {
			log.warn("model_heal_failed", { origin: originKey, error: String(error) });
			return undefined;
		},
	);
	return healed?.activeModel ?? activeModel;
}
