import { dirname, join } from "node:path";
import type { JabbuConfig } from "../config";
import type { DriverFactory } from "../core/mailbox";
import { sessionDirFor } from "../core/origin";
import type { MailboxClock } from "../core/types";
import { type ProcessRunner, realProcessRunner } from "../dispatch/omp";
import { readRemoteSessionTotals } from "../dispatch/omp-remote-read";
import type { RemoteLaneHost, RemoteLaneTarget } from "../lanes/remote-lane-target";
import { laneRemoteTargetOf, remoteLaneHosts } from "../lanes/remote-lane-target";
import type { LaneRow } from "../lanes/status";
import { isLaneOrigin, isTaskOrigin } from "../lanes/status";
import type { Logger } from "../log";
import { MONITOR_ORIGIN_PREFIX } from "../monitors/ledger";
import type { AgyAccountPool } from "../omp/agy-account-pool";
import { AgyOmpDriver } from "../omp/agy-driver";
import { AgyFallbackDriver } from "../omp/agy-fallback-driver";
import type { OmpDialogAnswerer, OmpSessionDriver } from "../omp/driver";
import { buildChildEnv, withOmpProfile } from "../omp/env";
import { RpcOmpDriver } from "../omp/rpc-driver";
import { createSshRpcSpawn, probeRemoteOmpRuntime, type SshRpcSpawnInput } from "../omp/ssh-rpc-spawn";
import { usageLimitsBlock } from "../omp/usage-json";
import type { HostToolDef } from "../safety/host-tools";
import { type FloorsSurface, spawnSystemPrompt } from "../safety/prompt";
import type { Store } from "../store/db";
import { recordSpawnPrompt } from "../turn/cache-miss-cause";
import type { UsageTotals } from "../turn/usage";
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
	/** A lane origin's remote ssh-omp target (`dispatchHosts` + lane meta): its omp child runs over ssh stdio. */
	remoteLaneTargetFor?: (originKey: string) => RemoteLaneTarget | undefined;
	/** A lane origin's host (`meta.host` from the store): with no ssh-omp target the turn is held, never spawned locally. */
	laneHostFor?: (originKey: string) => string | undefined;
	/** 테스트 seam: `createSshRpcSpawn`이 띄울 로컬 ssh 프로세스 자리(기본 `spawnProcessGroup`). */
	remoteLaneSpawnChild?: SshRpcSpawnInput["spawnChild"];
	/** 테스트 seam: 원격 omp 프로브(기본 `probeRemoteOmpRuntime`). */
	remoteOmpProbe?: (sshTarget: string, ompBin?: string) => Promise<void>;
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
		const remote = isLaneOrigin(origin) ? deps.remoteLaneTargetFor?.(origin) : undefined;
		// agy has no remote transport: a remote lane refuses here instead of starting locally on a
		// path that only exists on the ssh host (or, worse, coincidentally exists here too).
		if (remote !== undefined && config.agent === "agy")
			throw new Error(`원격 레인은 agy와 함께 쓸 수 없습니다 (origin ${origin}, host ${remote.sshTarget})`);
		// A lane with a host but no ssh-omp target (herdr host, or a vanished entry) never falls through to a
		// local spawn: the turn is held with a clear error instead.
		const laneHost = isLaneOrigin(origin) ? deps.laneHostFor?.(origin) : undefined;
		if (remote === undefined && laneHost !== undefined)
			throw new Error(`호스트 ${laneHost}의 레인은 ssh-omp 목적지가 없어 시작할 수 없습니다`);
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
				log: deps.log,
				...(remote === undefined
					? {}
					: {
							remoteHost: true,
							// The durable answer record lives locally: the remote `sessionDir` is a host path, so the
							// local epoch dir (`sessionDir` here, the ssh child's local cwd) is filed instead.
							lastAnswerDir: sessionDir,
							remoteRuntimeCheck: () => (deps.remoteOmpProbe ?? probeRemoteOmpRuntime)(remote.sshTarget, remote.ompBin),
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

/** Where `/usage-jabbu` reads remote totals from: this origin's lane host, plus every host with lane sessions. */
export interface BotUsageRemote {
	/** This origin's lane target when it is a remote lane: conversation totals come from its host. */
	lane?: Pick<RemoteLaneTarget, "sshTarget" | "remoteSessionDir">;
	/** Every host with a lane session root: overall adds each host's totals. */
	hosts?: RemoteLaneHost[];
	run?: ProcessRunner;
}

const addTotals = (into: UsageTotals, add: UsageTotals): void => {
	into.calls += add.calls;
	into.input += add.input;
	into.output += add.output;
	into.cacheRead += add.cacheRead;
	into.cacheWrite += add.cacheWrite;
	into.costTotal += add.costTotal;
	into.files += add.files;
	into.badLines += add.badLines;
};

/** Formats `/usage-jabbu` for either `agy` (not metered) or `omp` session files + limits. */
export async function readBotUsageSummary(
	config: JabbuConfig,
	sessionDir: string,
	sessionsRoot: string,
	remote?: BotUsageRemote,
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
	const conversationPromise =
		remote?.lane === undefined
			? summarizeSessionFiles(conversationSessionFiles(dirname(sessionDir)))
			: readRemoteSessionTotals(remote.lane.sshTarget, dirname(remote.lane.remoteSessionDir), {}, remote.run).catch(
					() => undefined,
				);
	const [conversation, overall, limits] = await Promise.all([
		conversationPromise,
		summarizeSessionFiles(allSessionFiles(sessionsRoot)),
		limitsPromise,
	]);
	// Unreachable hosts are unverified, never $0: the overall line names them, and a failed conversation stays undefined.
	const unverified: string[] = [];
	if (remote?.lane !== undefined && conversation === undefined) unverified.push(remote.lane.sshTarget);
	const seen = new Set<string>();
	const reads: Array<Promise<{ ok: true; totals: UsageTotals } | { ok: false; sshTarget: string }>> = [];
	for (const host of remote?.hosts ?? []) {
		if (seen.has(host.sshTarget)) continue;
		seen.add(host.sshTarget);
		reads.push(
			readRemoteSessionTotals(host.sshTarget, host.laneSessionRoot, {}, remote?.run).then(
				(totals) => ({ ok: true as const, totals }),
				() => ({ ok: false as const, sshTarget: host.sshTarget }),
			),
		);
	}
	for (const read of await Promise.all(reads)) {
		if (!read.ok) {
			if (!unverified.includes(read.sshTarget)) unverified.push(read.sshTarget);
			continue;
		}
		addTotals(overall, read.totals);
	}
	return `${renderUsage(conversation, overall, unverified)}\n\n${limits}`;
}

/**
 * The daemon's `usageProvider`: reads config fresh per call (a reload replaces it) and resolves the origin's remote
 * lane target from the live store, so a remote lane's `/usage-jabbu` sums its host's sessions.
 */
export function botUsageProvider(
	getConfig: () => JabbuConfig,
	store: Pick<Store, "getOrigin" | "getLaneByOrigin">,
	sessionsRoot: string,
	run?: ProcessRunner,
): (originKey: string) => Promise<string> {
	return async (originKey) => {
		const config = getConfig();
		const sessionDir = store.getOrigin(originKey)?.sessionDir ?? sessionDirFor(sessionsRoot, originKey, 1);
		const lane: LaneRow | undefined = store.getLaneByOrigin(originKey);
		const target = laneRemoteTargetOf(lane, config.dispatchHosts);
		return readBotUsageSummary(config, sessionDir, sessionsRoot, {
			...(target === undefined
				? {}
				: { lane: { sshTarget: target.sshTarget, remoteSessionDir: target.remoteSessionDir } }),
			hosts: remoteLaneHosts(config.dispatchHosts),
			run,
		});
	};
}
