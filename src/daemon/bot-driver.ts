import { dirname, join } from "node:path";
import type { JabbuConfig } from "../config";
import type { DriverFactory } from "../core/mailbox";
import type { MailboxClock } from "../core/types";
import { realProcessRunner } from "../dispatch/omp";
import type { LaneRemoteResolution } from "../lanes/remote-lane-target";
import { isLaneOrigin, isTaskOrigin } from "../lanes/status";
import type { Logger } from "../log";
import { MONITOR_ORIGIN_PREFIX } from "../monitors/ledger";
import type { AgyAccountPool } from "../omp/agy-account-pool";
import { AgyOmpDriver } from "../omp/agy-driver";
import { AgyFallbackDriver } from "../omp/agy-fallback-driver";
import type { OmpDialogAnswerer, OmpSessionDriver } from "../omp/driver";
import { buildChildEnv, withOmpProfile } from "../omp/env";
import { RpcOmpDriver } from "../omp/rpc-driver";
import { createSshRpcSpawn, type SshRpcSpawnInput } from "../omp/ssh-rpc-spawn";
import { usageLimitsBlock } from "../omp/usage-json";
import type { HostToolDef } from "../safety/host-tools";
import { type FloorsSurface, spawnSystemPrompt } from "../safety/prompt";
import { recordSpawnPrompt } from "../turn/cache-miss-cause";
import { allSessionFiles, conversationSessionFiles, renderUsage, summarizeSessionFiles } from "../turn/usage";
import type { TaskRpcEnv } from "./daemon-task-resume";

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
	answerDialogsFor: (originKey: string) => OmpDialogAnswerer | undefined;
	rotationContextFor: (originKey: string) => string | null;
	botRpcEnv: (ompProfile: string | undefined) => TaskRpcEnv;
	taskDriver: (originKey: string, sessionDir: string, rpcEnv: TaskRpcEnv) => OmpSessionDriver;
	/** A lane origin's remote ssh-omp target (`dispatchHosts` + lane meta): its omp child runs over ssh stdio. */
	remoteLaneTargetFor?: (originKey: string) => LaneRemoteResolution;
	/** 테스트 seam: `createSshRpcSpawn`이 띄울 로컬 ssh 프로세스 자리(기본 `spawnProcessGroup`). */
	remoteLaneSpawnChild?: SshRpcSpawnInput["spawnChild"];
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
			peerTouched: omp && deps.peerTouched(origin),
			surface: deps.floorsSurfaceFor(origin),
			hostTools: omp,
			...(config.promptLanguage === undefined ? {} : { promptLanguage: config.promptLanguage }),
			now: deps.clock.now(),
			log: deps.log,
		});
		const resolved = isLaneOrigin(origin) ? deps.remoteLaneTargetFor?.(origin) : undefined;
		// A remote lane whose host vanished from dispatchHosts is refused here instead of starting locally on a
		// path that only exists on the ssh host (or, worse, coincidentally exists here too): the #1465 refusal
		// only fired when the target resolved, so a vanished host silently fell through to the local driver.
		if (resolved?.kind === "unresolvable")
			throw new Error(
				`원격 레인의 호스트를 찾을 수 없습니다 (origin ${origin}, host ${resolved.host}) — dispatchHosts에서 사라진 호스트라 로컬로 시작하지 않습니다`,
			);
		const remote = resolved?.kind === "remote" ? resolved.target : undefined;
		// agy has no remote transport: a remote lane refuses here instead of starting locally on a
		// path that only exists on the ssh host (or, worse, coincidentally exists here too).
		if (remote !== undefined && config.agent === "agy")
			throw new Error(`원격 레인은 agy와 함께 쓸 수 없습니다 (origin ${origin}, host ${remote.sshTarget})`);
		// A remote lane's session dir is a path on the ssh host: the local spawn-prompt cache would only create it here.
		if (omp && remote === undefined) recordSpawnPromptHash(deps.log, sessionDir, systemPrompt);
		if (config.agent !== "agy") {
			const profile = remote === undefined ? config.ompProfile : (remote.ompProfile ?? config.ompProfile);
			return new RpcOmpDriver({
				ompExecutable: config.ompExecutable,
				// The ssh child's local cwd (the script `cd`s to the remote worktree); a remote lane has no local worktree.
				cwd: remote === undefined ? deps.cwdFor(origin) : sessionDir,
				sessionDir: remote === undefined ? sessionDir : remote.remoteSessionDir,
				...deps.ompModel,
				...(config.thinking === undefined ? {} : { thinking: config.thinking }),
				...withUnattendedEnv(deps.botRpcEnv(profile), unattended),
				...(overlayConfig === undefined ? {} : { overlayConfig }),
				extraArgs: ["--append-system-prompt", systemPrompt],
				hostTools: deps.hostToolsFor(origin),
				answerDialog,
				earlyForegroundReply: () => deps.getConfig().earlyForegroundReply === true,
				log: deps.log,
				...(remote === undefined
					? {}
					: {
							remoteHost: true,
							spawn: createSshRpcSpawn({
								sshTarget: remote.sshTarget,
								remoteCwd: remote.remoteCwd,
								remoteSessionDir: remote.remoteSessionDir,
								...(remote.overlayDir === undefined ? {} : { overlayDir: remote.overlayDir }),
								...(remote.ompBin === undefined ? {} : { ompBin: remote.ompBin }),
								...(profile === undefined ? {} : { ompProfile: profile }),
								...(remote.systemd === undefined ? {} : { systemd: remote.systemd }),
								...(deps.remoteLaneSpawnChild === undefined ? {} : { spawnChild: deps.remoteLaneSpawnChild }),
								log: deps.log,
							}),
						}),
			});
		}
		const agy = new AgyOmpDriver({
			agyExecutable: config.agyExecutable ?? "agy",
			cwd: deps.cwdFor(origin),
			sessionDir,
			...(deps.agyModel === undefined ? {} : { model: deps.agyModel }),
			...(config.thinking === undefined ? {} : { thinking: config.thinking }),
			systemPrompt,
			mcpServers: () => deps.getConfig().agyMcpServers,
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
	const [conversation, overall, limits] = await Promise.all([
		summarizeSessionFiles(conversationSessionFiles(dirname(sessionDir))),
		summarizeSessionFiles(allSessionFiles(sessionsRoot)),
		usageLimitsBlock({
			executable: config.ompExecutable,
			...(config.timezone === undefined ? {} : { timezone: config.timezone }),
			...(config.ompProfile === undefined ? {} : { profile: config.ompProfile }),
			...(config.ompConfigOverlay === undefined ? {} : { overlayConfig: config.ompConfigOverlay }),
			env: buildChildEnv({}, withOmpProfile(process.env, config.ompProfile)),
			run: realProcessRunner,
		}),
	]);
	return `${renderUsage(conversation, overall)}\n\n${limits}`;
}
