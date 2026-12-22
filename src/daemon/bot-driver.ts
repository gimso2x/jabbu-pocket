import { join } from "node:path";
import type { JabbuConfig } from "../config";
import type { StandbyKeeper } from "../core/idle-keep";
import type { DriverFactory } from "../core/mailbox";
import type { DriverStartOptions } from "../core/mailbox-types";
import { sessionDirFor } from "../core/origin";
import { chatOriginKey, parseChatOrigin } from "../core/origin-key";
import { isLaneOrigin, isTaskOrigin, MONITOR_ORIGIN_PREFIX } from "../core/origin-prefixes";
import { presetOmpModel, type ResolvedPreset, withPresetConfig } from "../core/presets";
import { epochDirIsFresh } from "../core/sessions";
import type { Logger } from "../log";
import type { OmpSessionDriver } from "../omp/driver";
import type { OmpStandby, StandbyRecipe } from "../omp/standby";
import { spawnSystemPrompt } from "../safety/prompt";
import type { Store } from "../store/db";
import { ompStartRecipe } from "./omp-runtime";
import { getRuntime, runtimeHasHostTools } from "./runtime";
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

/** The system prompt appendix of a child of `origin` whose session lives in `sessionDir`. */
function childSystemPrompt(
	deps: BotDriverFactoryDeps,
	config: JabbuConfig,
	origin: string,
	sessionDir: string,
	ownerDialogs: boolean,
	hostTools: boolean,
): string {
	return spawnSystemPrompt({
		secretsDir: deps.secretsDir,
		originKey: origin,
		sessionDir,
		files: deps.personaFiles,
		onPersonaError: deps.onPersonaError,
		ownerDialogs,
		peerTouched: hostTools && deps.peerTouched(origin),
		surface: deps.floorsSurfaceFor(origin),
		hostTools,
		...(config.promptLanguage === undefined ? {} : { promptLanguage: config.promptLanguage }),
		now: deps.clock.now(),
		log: deps.log,
	});
}

/** Builds the per-origin driver factory delegated to the active `AgentRuntime`. */
export function createBotDriverFactory(deps: BotDriverFactoryDeps): DriverFactory {
	return (origin: string, sessionDir: string, options?: DriverStartOptions): OmpSessionDriver => {
		const { config, preset, ompModel } = childSettingsOf(deps, origin);
		const unattended = isUnattendedOrigin(origin);
		const runtime = getRuntime(config.agent);
		const mcpReg = runtime.capabilities.hostMcp ? deps.registerHostMcp?.(origin, deps.hostToolsFor(origin)) : undefined;
		const hasHostTools = runtimeHasHostTools(config.agent, mcpReg !== undefined);
		const answerDialog = runtime.capabilities.ownerDialogs ? deps.answerDialogsFor(origin) : undefined;
		const renderSystemPrompt = (hostTools: boolean): string =>
			childSystemPrompt(deps, config, origin, sessionDir, answerDialog !== undefined, hostTools);
		// Only a new chat conversation: a session already there is resumed by a child that was started for it.
		const standby =
			options?.standby === true && parseChatOrigin(origin) !== undefined && epochDirIsFresh(sessionDir)
				? deps.standby
				: undefined;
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
			...(standby === undefined ? {} : { standby }),
		});
	};
}

/** Thread ids no conversation has, valid in each platform's grammar: only a thread's own state (none) hangs on them. */
const NEXT_THREAD_ID = { discord: "0", web: "w_00000000" } as const;

/** Where the next new conversation is expected: a new thread beside `originKey`'s, or the same channel body or DM. */
function nextConversationAfter(originKey: string): string | undefined {
	const ref = parseChatOrigin(originKey);
	if (ref?.threadId === undefined) return ref && originKey;
	return chatOriginKey({ ...ref, threadId: NEXT_THREAD_ID[ref.platform] });
}

/** The chat conversation whose ledger row moved last: the best guess of where the owner talks before anyone wrote since boot. */
export function latestConversation(store: Pick<Store, "listOrigins" | "getOrigin">): string | undefined {
	const rows = [...store.listOrigins("discord"), ...store.listOrigins("web")].flatMap(
		(key) => store.getOrigin(key) ?? [],
	);
	return rows.sort((a, b) => b.updatedAt - a.updatedAt).find((row) => parseChatOrigin(row.originKey))?.originKey;
}

const SILENT: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * Keeps `standby` on the child the next new conversation would start: same settings and prompt as
 * `createBotDriverFactory` gives it, but nothing is registered for the expected conversation (no tools, dialogs or MCP
 * server), which may never come. `recentConversation` names one to go by until a conversation begins.
 */
export function createStandbyKeeper(
	deps: BotDriverFactoryDeps,
	standby: OmpStandby,
	recentConversation: () => string | undefined,
): StandbyKeeper {
	// Rendered on every sweep: only a real start logs its prompt or an unreadable owner file.
	const quiet = { ...deps, log: SILENT, onPersonaError: () => undefined };
	let next: string | undefined;
	const recipe = (): StandbyRecipe | undefined => {
		next ??= nextConversationAfter(recentConversation() ?? "");
		if (next === undefined) return undefined;
		const { config, ompModel } = childSettingsOf(quiet, next);
		if (getRuntime(config.agent).kind !== "omp") return undefined;
		const systemPrompt = childSystemPrompt(quiet, config, next, join(standby.root, "prompt"), true, true);
		const input = { deps: { ...quiet, ompModel }, config, origin: next, systemPrompt, unattended: false };
		return ompStartRecipe({ ...input, dialogs: true });
	};
	return {
		prepare(originKey) {
			next = (originKey === undefined ? undefined : nextConversationAfter(originKey)) ?? next;
			try {
				standby.prepare(recipe);
			} catch (error) {
				deps.log.warn("standby_failed", { error: String(error) });
			}
		},
		release: () => standby.release(),
		hold: (on) => standby.hold(on),
		close: () => standby.close(),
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
