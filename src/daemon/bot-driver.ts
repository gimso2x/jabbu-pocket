import { dirname, join } from "node:path";
import type { JabbuConfig } from "../config";
import type { DriverFactory } from "../core/mailbox";
import { sessionDirFor } from "../core/origin";
import type { MailboxClock } from "../core/types";
import { realProcessRunner } from "../dispatch/omp";
import { isLaneOrigin, isTaskOrigin } from "../lanes/status";
import type { Logger } from "../log";
import { MONITOR_ORIGIN_PREFIX } from "../monitors/ledger";
import type { AgyAccountPool } from "../omp/agy-account-pool";
import { AgyOmpDriver } from "../omp/agy-driver";
import { AgyFallbackDriver } from "../omp/agy-fallback-driver";
import type { OmpDialogAnswerer, OmpSessionDriver } from "../omp/driver";
import { buildChildEnv, withOmpProfile } from "../omp/env";
import { RpcOmpDriver } from "../omp/rpc-driver";
import { usageLimitsBlock } from "../omp/usage-json";
import type { HostToolDef } from "../safety/host-tools";
import { type FloorsSurface, spawnSystemPrompt } from "../safety/prompt";
import type { Store } from "../store/db";
import { recordSpawnPrompt } from "../turn/cache-miss-cause";
import { allSessionFiles, conversationSessionFiles, renderUsage, summarizeSessionFiles } from "../turn/usage";
import type { TaskRpcEnv } from "./daemon-task-resume";
import type { McpServerRegistration } from "./host-mcp-server";

export interface BotDriverFactoryDeps {
	getConfig: () => JabbuConfig;
	secretsDir: string;
	personaFiles: {
		persona: string;
		soul: string;
		souls?: string;
		owner: string;
		contextMap?: string;
		secrets: { secretsDir: string; configFile: string };
	};
	onPersonaError: (error: unknown, path: string) => void;
	clock: MailboxClock;
	log: Logger;
	agyModel?: string;
	ompModel: { provider?: string; model?: string };
	agyPool?: AgyAccountPool;
	cwdFor: (originKey: string) => string;
	peerTouched: (originKey: string) => boolean;
	floorsSurfaceFor: (originKey: string) => FloorsSurface;
	hostToolsFor: (originKey: string) => HostToolDef[];
	registerHostMcp?: (originKey: string, tools: readonly HostToolDef[]) => McpServerRegistration | undefined;
	answerDialogsFor: (originKey: string) => OmpDialogAnswerer | undefined;
	rotationContextFor: (originKey: string) => string | null;
	botRpcEnv: (ompProfile: string | undefined) => TaskRpcEnv;
	taskDriver: (originKey: string, sessionDir: string, rpcEnv: TaskRpcEnv) => OmpSessionDriver;
}

export const isUnattendedOrigin = (origin: string): boolean =>
	isTaskOrigin(origin) || isLaneOrigin(origin) || origin.startsWith(MONITOR_ORIGIN_PREFIX);

export const withUnattendedEnv = (rpc: TaskRpcEnv, unattended: boolean): TaskRpcEnv =>
	unattended ? { ...rpc, env: { ...rpc.env, OMP_UNATTENDED: "1" } } : rpc;

/** Builds the per-origin driver factory (`AgyOmpDriver` or `RpcOmpDriver`) used by the daemon. */
export function createBotDriverFactory(deps: BotDriverFactoryDeps): DriverFactory {
	return (origin: string, sessionDir: string): OmpSessionDriver => {
		const config = deps.getConfig();
		const unattended = isUnattendedOrigin(origin);
		if (isTaskOrigin(origin))
			return deps.taskDriver(origin, sessionDir, withUnattendedEnv(deps.botRpcEnv(config.ompProfile), true)); // the row picks it
		const omp = config.agent !== "agy";
		const mcpReg = omp ? undefined : deps.registerHostMcp?.(origin, deps.hostToolsFor(origin));
		const hasHostTools = omp || mcpReg !== undefined;
		const overlayConfig = config.ompConfigOverlay;
		const answerDialog = omp ? deps.answerDialogsFor(origin) : undefined;
		const systemPrompt = spawnSystemPrompt({
			secretsDir: deps.secretsDir,
			originKey: origin,
			sessionDir,
			files: deps.personaFiles,
			onPersonaError: deps.onPersonaError,
			herdr: config.herdr !== undefined,
			ownerDialogs: answerDialog !== undefined,
			peerTouched: hasHostTools && deps.peerTouched(origin),
			surface: deps.floorsSurfaceFor(origin),
			hostTools: hasHostTools,
			...(config.promptLanguage === undefined ? {} : { promptLanguage: config.promptLanguage }),
			now: deps.clock.now(),
			log: deps.log,
		});
		if (omp) recordSpawnPromptHash(deps.log, sessionDir, systemPrompt);
		if (config.agent !== "agy") {
			return new RpcOmpDriver({
				ompExecutable: config.ompExecutable,
				cwd: deps.cwdFor(origin),
				sessionDir,
				...deps.ompModel,
				...(config.thinking === undefined ? {} : { thinking: config.thinking }),
				...withUnattendedEnv(deps.botRpcEnv(config.ompProfile), unattended),
				...(overlayConfig === undefined ? {} : { overlayConfig }),
				extraArgs: ["--append-system-prompt", systemPrompt],
				hostTools: deps.hostToolsFor(origin),
				answerDialog,
				log: deps.log,
			});
		}
		const agy = new AgyOmpDriver({
			agyExecutable: config.agyExecutable ?? "agy",
			cwd: deps.cwdFor(origin),
			sessionDir,
			...(deps.agyModel === undefined ? {} : { model: deps.agyModel }),
			...(config.thinking === undefined ? {} : { thinking: config.thinking }),
			systemPrompt,
			...(mcpReg === undefined ? {} : { mcpServers: [mcpReg.descriptor], onStop: () => mcpReg.revoke() }),
			...(deps.agyPool === undefined ? {} : { accounts: deps.agyPool }),
			autoResumeMidTurn: () => deps.getConfig().agyAccounts?.autoResumeMidTurn === true,
			rotationContext: () => deps.rotationContextFor(origin),
			timezone: config.timezone,
			now: () => deps.clock.now(),
			log: deps.log,
			originKey: origin,
			inboundRoot: join(config.homeDir, "media", "inbound"),
		});
		const fallbackModel = config.agyAccounts?.fallbackModel;
		if (fallbackModel === undefined) return agy;
		// Every account blocked: the turn runs on omp with the same floors and persona, without host tools.
		return new AgyFallbackDriver({
			agy,
			createFallback: () =>
				new RpcOmpDriver({
					ompExecutable: config.ompExecutable,
					cwd: deps.cwdFor(origin),
					sessionDir: join(sessionDir, "omp-fallback"),
					// Split at the first `/` like `splitModel` (run.ts); config load already required one.
					provider: fallbackModel.slice(0, fallbackModel.indexOf("/")),
					model: fallbackModel.slice(fallbackModel.indexOf("/") + 1),
					...(config.thinking === undefined ? {} : { thinking: config.thinking }),
					...withUnattendedEnv(deps.botRpcEnv(config.ompProfile), unattended),
					...(overlayConfig === undefined ? {} : { overlayConfig }),
					extraArgs: ["--append-system-prompt", systemPrompt],
					hostTools: [],
					log: deps.log,
				}),
			fallbackModel,
			...(deps.agyPool === undefined ? {} : { accounts: deps.agyPool }),
			now: () => deps.clock.now(),
			rotationContext: () => deps.rotationContextFor(origin),
			log: deps.log,
			originKey: origin,
		});
	};
}

/** The spawn prompt's hash goes to the session dir (`child_restart` cache misses compare it); a failed write only warns. */
function recordSpawnPromptHash(log: Logger, sessionDir: string, prompt: string): void {
	try {
		recordSpawnPrompt(sessionDir, prompt);
	} catch (error) {
		log.warn("spawn_prompt_hash_failed", { sessionDir, error: String(error) });
	}
}

/** Formats `/usage-jabbu` for either `agy` (not metered) or `omp` session files + limits. */
export async function readBotUsageSummary(
	config: JabbuConfig,
	sessionDir: string,
	sessionsRoot: string,
): Promise<string> {
	if (config.agent === "agy") return `${config.agent} 세션은 집계하지 않습니다`;
	const limitsPromise = usageLimitsBlock({
		executable: config.ompExecutable,
		...(config.timezone === undefined ? {} : { timezone: config.timezone }),
		...(config.ompProfile === undefined ? {} : { profile: config.ompProfile }),
		...(config.ompConfigOverlay === undefined ? {} : { overlayConfig: config.ompConfigOverlay }),
		env: buildChildEnv({}, withOmpProfile(process.env, config.ompProfile)),
		run: realProcessRunner,
	});
	const [conversation, overall, limits] = await Promise.all([
		summarizeSessionFiles(conversationSessionFiles(dirname(sessionDir))),
		summarizeSessionFiles(allSessionFiles(sessionsRoot)),
		limitsPromise,
	]);
	return `${renderUsage(conversation, overall)}\n\n${limits}`;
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
