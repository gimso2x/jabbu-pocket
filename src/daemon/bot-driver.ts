import type { JabbuConfig } from "../config";
import type { DriverFactory } from "../core/mailbox";
import { sessionDirFor } from "../core/origin";
import { isLaneOrigin, isTaskOrigin, MONITOR_ORIGIN_PREFIX } from "../core/origin-prefixes";
import { presetOmpModel, type ResolvedPreset, withPresetConfig } from "../core/presets";
import type { OmpSessionDriver } from "../omp/driver";
import { spawnSystemPrompt } from "../safety/prompt";
import type { Store } from "../store/db";
import { getRuntime } from "./runtime";
import { type BotDriverFactoryDeps, withUnattendedEnv } from "./runtime-types";

export type { BotDriverFactoryDeps };
export { withUnattendedEnv };

export const isUnattendedOrigin = (origin: string): boolean =>
	isTaskOrigin(origin) || isLaneOrigin(origin) || origin.startsWith(MONITOR_ORIGIN_PREFIX);

/**
 * The settings a child of `origin` starts under: the origin's preset laid over config when one is in force (`!preset`,
 * the channel's for a thread), the config and its boot model otherwise. `createBotDriverFactory` reads it per child; a
 * test drives it without starting omp.
 */
export function childSettingsOf(
	deps: BotDriverFactoryDeps,
	origin: string,
): { config: JabbuConfig; preset?: ResolvedPreset; ompModel: { provider?: string; model?: string } } {
	const preset = deps.presetFor?.(origin);
	if (preset === undefined) return { config: deps.getConfig(), ompModel: deps.ompModel };
	return {
		config: withPresetConfig(deps.getConfig(), preset.preset),
		preset,
		ompModel: presetOmpModel(preset.preset, deps.ompModel),
	};
}

/** Builds the per-origin driver factory delegated to the active `AgentRuntime`. */
export function createBotDriverFactory(deps: BotDriverFactoryDeps): DriverFactory {
	return (origin: string, sessionDir: string): OmpSessionDriver => {
		const { config, preset, ompModel } = childSettingsOf(deps, origin);
		const unattended = isUnattendedOrigin(origin);
		if (isTaskOrigin(origin))
			return deps.taskDriver(origin, sessionDir, withUnattendedEnv(deps.botRpcEnv(config.ompProfile), true));
		const runtime = getRuntime(config.agent);
		const mcpReg = runtime.capabilities.hostMcp ? deps.registerHostMcp?.(origin, deps.hostToolsFor(origin)) : undefined;
		const hasHostTools = runtime.capabilities.hostTools && (!runtime.capabilities.hostMcp || mcpReg !== undefined);
		const answerDialog = runtime.capabilities.ownerDialogs ? deps.answerDialogsFor(origin) : undefined;
		const renderSystemPrompt = (hostTools: boolean): string =>
			spawnSystemPrompt({
				secretsDir: deps.secretsDir,
				originKey: origin,
				sessionDir,
				files: deps.personaFiles,
				onPersonaError: deps.onPersonaError,
				herdr: config.herdr !== undefined,
				ownerDialogs: answerDialog !== undefined,
				peerTouched: hostTools && deps.peerTouched(origin),
				surface: deps.floorsSurfaceFor(origin),
				hostTools,
				...(config.promptLanguage === undefined ? {} : { promptLanguage: config.promptLanguage }),
				now: deps.clock.now(),
				log: deps.log,
			});
		const systemPrompt = renderSystemPrompt(hasHostTools);
		return runtime.createDriver({
			deps: preset === undefined ? deps : { ...deps, ompModel },
			config,
			origin,
			sessionDir,
			systemPrompt,
			renderSystemPrompt,
			unattended,
			...(answerDialog === undefined ? {} : { answerDialog }),
			...(mcpReg === undefined ? {} : { mcpReg }),
		});
	};
}

/** Formats `/usage-jabbu` via the active `AgentRuntime`. */
export async function readBotUsageSummary(
	config: JabbuConfig,
	sessionDir: string,
	sessionsRoot: string,
): Promise<string> {
	return getRuntime(config.agent).readUsageSummary(config, sessionDir, sessionsRoot);
}

/** The daemon's `usageProvider`: reads config fresh per call (a reload replaces it). */
export function botUsageProvider(
	getConfig: () => JabbuConfig,
	store: Pick<Store, "getOrigin">,
	sessionsRoot: string,
): (originKey: string) => Promise<string> {
	return async (originKey) => {
		const sessionDir = store.getOrigin(originKey)?.sessionDir ?? sessionDirFor(sessionsRoot, originKey, 1);
		return readBotUsageSummary(getConfig(), sessionDir, sessionsRoot);
	};
}
