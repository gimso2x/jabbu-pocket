import { writeSync } from "node:fs";
import { join } from "node:path";
import type { ChannelBinding } from "../channel/adapter";
import { errorCause } from "../channel/error-fields";
import { errorFields } from "../channel/text";
import { type JabbuConfig, readDiscordToken } from "../config";
import { splitModel } from "../core/model-id";
import { resolveOriginPreset } from "../core/presets";
import { crashHook } from "../crash";
import { EXIT_START_REFUSED, startRefusedForGood } from "../discord/app-check";
import { DiscordBinding } from "../discord/binding";
import { DiscordChannel } from "../discord/channel";
import { ReactionPacer } from "../discord/reaction-pacer";
import { DiscordSocketTransport } from "../discord/socket-transport";
import { FileFakeDiscordTransport } from "../discord/test-transport";
import type { DiscordTransport } from "../discord/transport";
import { ambientOpRef } from "../dispatch/audit";
import { bootRuntime } from "../lanes/runtime";
import { acquireLock, type Lock, LockHeldError } from "../lock";
import { createLogger, type Logger, parseLogLevel } from "../log";
import { AgyAccountPool } from "../omp/agy-account-pool";
import { withOmpProfile } from "../omp/env";
import { OmpStandby } from "../omp/standby";
import { applyPathEnv, readConfigText, spawnRunner } from "../ops/apply";
import { type AggregatingLogger, createAggregatingLogger, startServiceAlive } from "../ops/log-hygiene";
import { LogDirError, openLogSink } from "../ops/logfile";
import { testHostLoad, testStatfs } from "../ops/test-host-hooks";
import { redact } from "../redact";
import { contextMapFile } from "../safety/prompt-files";
import { indexRuntimeSecrets } from "../safety/secret-index";
import { NewerSchemaError, SCHEMA_VERSION } from "../store/schema-version";
import { type BotDriverFactoryDeps, createBotDriverFactory, createStandbyKeeper, STANDBY_HISTORY } from "./bot-driver";
import { reloadGuarded, startConfigWatch } from "./config-watch";
import { Daemon } from "./daemon";
import { withHostMark } from "./daemon-orphan-sweep";
import { refuseMissingWorkspace } from "./doctor-checks";
import { createResilientLogSink } from "./log-sink";
import { OMP_VERSION_LINE, recordedOmpVersion } from "./omp-boot";
import { OmpNotices } from "./omp-notices";
import { ompStartRecipe } from "./omp-runtime";
import { preloadDaemonModules } from "./preload-modules";
import { shutdownTimeoutMs, testFatal, testStartDelayMs, testStartGate, testStartStall } from "./run-test-hooks";
import { getRuntime } from "./runtime";
import { createShutdown, stopBounded } from "./shutdown";
import { startWatchdog, watchdogStallMs } from "./watchdog";

export { splitModel };

/**
 * `env` and `baseEnv` of every bot RPC child (chat, lane and monitor turns share it). With `ompProfile`
 * the parent env loses `PI_CODING_AGENT_DIR` and gains `OMP_PROFILE`; without it `baseEnv` stays unset (the driver reads
 * `process.env`). `PI_INTENT_TRACING=1`: omp 19 leaves tool-call intents off in RPC sessions, and the live progress line
 * shows each call by its intent. `OMP_HOST_DRIVER=jabbu-pocket`: rule-guards judges only what reaches the chat.
 */
export function botRpcEnv(
	ompProfile: string | undefined,
	base: Record<string, string | undefined> = process.env,
): { env: Record<string, string>; baseEnv?: Record<string, string | undefined> } {
	const env = { OMP_WIKI_NOTE_DISABLE: "1", PI_INTENT_TRACING: "1", OMP_HOST_DRIVER: "jabbu-pocket" };
	return ompProfile === undefined ? { env } : { env, baseEnv: withOmpProfile(base, ompProfile) };
}

/** The Discord binding when `channels.discord` is set: the real gateway, or the file-logging fake for test runs
 * (`JABBU_TEST_DISCORD_TRANSPORT`). A non-retryable gateway close stops Discord alone and is logged. */
function discordBindings(config: JabbuConfig, env: Record<string, string | undefined>, log: Logger): ChannelBinding[] {
	const discord = config.channels.discord;
	if (discord === undefined) return [];
	const transport: DiscordTransport =
		env.JABBU_TEST_HOOKS === "1" && env.JABBU_TEST_DISCORD_TRANSPORT
			? new FileFakeDiscordTransport(env.JABBU_TEST_DISCORD_TRANSPORT)
			: new DiscordSocketTransport(
					{ botToken: readDiscordToken(config) },
					{
						...(discord.displayName === undefined ? {} : { displayName: discord.displayName }),
						onLifecycle: (event) => {
							if (event.type === "connected") log.info("discord_gateway_connected", { detail: event.detail });
							if (event.type === "reconnecting") log.info("discord_gateway_reconnecting", { reason: event.detail });
							if (event.type === "display_name_failed")
								log.warn("discord_display_name_failed", { error: event.detail });
							if (event.type === "error") log.warn("discord_gateway_error", { error: event.detail });
						},
						onFatal: (error) => log.error("discord_gateway_fatal", { code: error.code, ...errorFields(error) }),
					},
				);
	return [
		new DiscordBinding(
			new DiscordChannel(transport, {
				ownerUserId: discord.ownerUserId,
				peerBots: discord.peerBots,
				log,
				reactionPacer: new ReactionPacer({ now: Date.now }),
			}),
		),
	];
}

/** The chat bindings for the configured platforms (`channels.discord`). */
export function channelBindings(
	config: JabbuConfig,
	env: Record<string, string | undefined>,
	log: Logger,
): ChannelBinding[] {
	return discordBindings(config, env, log);
}

/** The crash exit: one synchronous `daemon_fatal` line, then the folded counts (`log_summary`) the hourly flush would
 * have written, then exit 1 — the code Bun itself exits with on an uncaught error or an unhandled rejection. */
export function fatalHandler(
	lastWords: Logger,
	log: AggregatingLogger,
	exit: (code: number) => void,
): (kind: string, error: unknown) => void {
	return (kind, error) => {
		lastWords.error("daemon_fatal", {
			kind,
			error: String(error).slice(0, 500),
			cause: errorCause(error),
			stack: error instanceof Error ? error.stack?.split("\n").slice(0, 5).join("\n") : undefined,
		});
		try {
			log.stop();
		} catch {
			// best effort: the fatal line above is already written
		}
		exit(1);
	};
}

/** The standby child's holder; without its directory the daemon runs as with `standbyOmp` off. */
function openStandby(homeDir: string, log: Logger): OmpStandby | undefined {
	try {
		return new OmpStandby(join(homeDir, "standby"), log);
	} catch (error) {
		log.warn("standby_failed", { ...errorFields(error) });
		return undefined;
	}
}

/** `jabbu-pocket daemon`: holds the single-instance lock, runs until SIGTERM/SIGINT, then stops gracefully. Resolves with the process exit code. */
export async function runDaemon(
	config: JabbuConfig,
	env: Record<string, string | undefined> = process.env,
	/** The config.json text read right before `loadConfig` produced `config` (the only text last-good may record). */
	bootConfigText?: string,
): Promise<number> {
	const workspaceRefusal = refuseMissingWorkspace(config);
	if (workspaceRefusal !== undefined) return workspaceRefusal;
	let logFile: (line: string) => void, logPath: string;
	try {
		({ sink: logFile, path: logPath } = openLogSink(config.homeDir));
	} catch (error) {
		if (!(error instanceof LogDirError)) throw error;
		process.stderr.write(`jabbu-pocket daemon: refusing to start: ${error.message}\n`);
		return 1;
	}
	let lock: Lock;
	try {
		lock = acquireLock(join(config.homeDir, "jabbu.lock"));
	} catch (error) {
		if (!(error instanceof LockHeldError)) throw error;
		process.stderr.write(`${error.message}\n`);
		return 1;
	}

	const clock = { now: () => Date.now(), monoNow: () => performance.now() };
	// Routine drops (bot chatter, messages not for the bot) fold into one hourly `log_summary`; warn/error never fold.
	const log = createAggregatingLogger(
		createLogger({
			clock,
			redact,
			minLevel: parseLogLevel(env.JABBU_LOG_LEVEL),
			context: ambientOpRef,
			sink: createResilientLogSink(logFile),
		}),
		{ clock },
	);
	// Why the process ended, in jabbu.log too (not only Bun's journal); written synchronously, the process is gone right after.
	const lastWords = createLogger({
		clock,
		redact,
		context: ambientOpRef,
		sink: (line) => {
			try {
				logFile(line);
			} catch {
				// stderr below still reaches the journal
			}
			try {
				writeSync(2, `${line}\n`);
			} catch {
				// nothing left to report to
			}
		},
	});
	const fatal = fatalHandler(lastWords, log, (code) => process.exit(code));
	process.on("uncaughtException", (error) => fatal("uncaughtException", error));
	process.on("unhandledRejection", (reason) => fatal("unhandledRejection", reason));
	process.on("exit", (code) => lastWords.info("daemon_exit", { code }));
	const model = splitModel(config.model);
	const personaFiles = {
		persona: join(config.homeDir, "workspace", "persona.md"),
		soul: join(config.homeDir, "workspace", "soul.md"),
		souls: join(config.homeDir, "workspace", "souls"),
		owner: join(config.homeDir, "workspace", "owner.md"),
		contextMap: contextMapFile(config.homeDir),
		secrets: { secretsDir: join(config.homeDir, "secrets"), configFile: join(config.homeDir, "config.json") },
	};
	// Seed the known-secret value index before anything can answer: masking sits below the agent.
	indexRuntimeSecrets(config, env, log);
	const exited = Promise.withResolvers<number>();
	let configWatch: { stop(): void } | undefined;
	const stopAll = () => {
		configWatch?.stop();
		return daemon.stop();
	};
	const shutdown = createShutdown({
		stop: stopAll,
		log,
		env,
		exited,
		pending: () => daemon.pendingShutdown(),
	});
	const hostLoad = testHostLoad(env);
	const statfs = testStatfs(env);
	const agentRuntime = getRuntime(config.agent);
	// Read before the boot check below overwrites the record.
	const previousOmp = agentRuntime.kind === "omp" ? recordedOmpVersion(config.homeDir) : undefined;
	const ompVersion = await agentRuntime.readBootVersion(config, log);
	const modules = preloadDaemonModules(join(import.meta.dir, ".."));
	const runtime = await bootRuntime({ omp: ompVersion, sourceDir: join(import.meta.dir, "..", ".."), log });
	log.info("runtime_booted", { omp: runtime.omp, source: runtime.source, modules });
	const agyPool =
		config.agent === "agy"
			? new AgyAccountPool({
					config: () => daemonOptions.config.agyAccounts,
					statePath: join(config.homeDir, "agy-quota-state.json"),
					now: () => clock.now(),
					log,
				})
			: undefined;
	const standby = config.standbyOmp === true ? openStandby(config.homeDir, log) : undefined;
	const ompNotices = new OmpNotices(
		log,
		// Only between two versions omp printed: a failed read (`unknown`) is not a change of omp.
		previousOmp === undefined ||
			previousOmp === ompVersion ||
			!OMP_VERSION_LINE.test(previousOmp) ||
			!OMP_VERSION_LINE.test(ompVersion)
			? undefined
			: {
					from: previousOmp,
					to: ompVersion,
					// What a conversation's child starts from, in a throwaway folder.
					options: (cwd) =>
						ompStartRecipe({
							deps: { ...driverDeps, cwdFor: () => cwd },
							config: daemonOptions.config,
							origin: "omp-check",
							systemPrompt: "",
							unattended: false,
							dialogs: false,
						}).options,
				},
	);
	const driverDeps: BotDriverFactoryDeps = {
		getConfig: () => daemonOptions.config,
		secretsDir: join(config.homeDir, "secrets"),
		personaFiles,
		onPersonaError: (error: unknown, path: string) => log.warn("persona_unreadable", { path, error: String(error) }),
		clock,
		log,
		ompModel: model,
		agyPool,
		cwdFor: (origin) => daemon.cwdFor(origin),
		peerTouched: (origin) => daemon.peerTouched(origin),
		floorsSurfaceFor: (origin) => daemon.floorsSurfaceFor(origin),
		hostToolsFor: (origin) => daemon.hostToolsFor(origin),
		registerHostMcp: (origin, tools) => daemon.hostMcp?.register(origin, tools),
		answerDialogsFor: (origin) => daemon.answerDialogsFor(origin),
		rotationContextFor: (origin) => daemon.rotationContextFor(origin),
		botRpcEnv: withHostMark(botRpcEnv, config.homeDir),
		presetFor: (origin) => resolveOriginPreset(daemon.store, daemonOptions.config.presets, origin),
		...(standby === undefined ? {} : { standby }),
		onExtensionError: ompNotices.extensionError,
	};
	const daemonOptions: ConstructorParameters<typeof Daemon>[0] = {
		config,
		bootConfigText,
		log,
		clock,
		// The sweeps judge elapsed time on this clock: wall time would let a backward jump hide a dead sweep or pause throttled work (r48 F1, r50 F2/F3/F4).
		monoNow: () => performance.now(),
		bootId: lock.info.bootId,
		ompVersion,
		ompNotices,
		channels: channelBindings(config, env, log),
		crash: crashHook(env),
		...(hostLoad === undefined ? {} : { hostLoad }),
		...(statfs === undefined ? {} : { statfs }),
		sweepMs: env.JABBU_TEST_HOOKS === "1" && env.JABBU_SWEEP_MS ? Number(env.JABBU_SWEEP_MS) : undefined,
		...(agyPool === undefined ? {} : { agyStatus: () => agyPool.status(clock.now()) }),
		// The checkout this file runs from (src/daemon/run.ts → repo root): its version is the running one, its origin is asked.
		releaseCheck: { repoDir: join(import.meta.dir, "..", ".."), pathEnv: applyPathEnv(env), run: spawnRunner },
		driverFactory: createBotDriverFactory(driverDeps),
		...(standby === undefined
			? {}
			: { standby: createStandbyKeeper(driverDeps, standby, () => daemon.store.newConversations(STANDBY_HISTORY)) }),
	};
	const daemon = new Daemon(daemonOptions);
	// The daemon stops its children and settles the ledger before it exits. SIGHUP (and `jabbu-pocket reload`) re-reads config.json.
	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
		process.removeAllListeners(signal);
		process.on(signal, () => {
			if (signal !== "SIGHUP") return shutdown.handle(signal);
			log.info("signal", { signal });
			reloadGuarded(daemon, log, "sighup");
		});
	}
	// Before `start()`: a main thread stuck while booting is killed too.
	const watchdog = startWatchdog({ stallMs: watchdogStallMs(env), logPath });
	testStartStall(env);
	try {
		await testStartDelayMs(env);
		await testStartGate(env);
		await agentRuntime.assertRunnable(config, ompVersion);
		await daemon.start();
	} catch (error) {
		if (shutdown.stopping) log.info("daemon_start_interrupted", { ...errorFields(error) });
		else if (error instanceof NewerSchemaError) {
			// One line with both versions and the remedy: `apply` only sees IPC readiness, so journalctl is where this shows.
			log.error("daemon_fatal", {
				kind: "newer_schema",
				db_version: error.dbVersion,
				code_version: SCHEMA_VERSION,
				...errorFields(error),
			});
		} else {
			log.error("daemon_start_failed", { ...errorFields(error) });
		}
		// Bounded like the signal path's stop: a hung stop must not wedge the process with the lock held; the watchdog stays alive until it settles.
		await stopBounded(
			() => daemon.stop(),
			shutdownTimeoutMs(env, 60_000),
			log,
			() => daemon.pendingShutdown(),
		);
		watchdog.stop();
		log.stop();
		lock.release();
		return shutdown.stopping ? 0 : startRefusedForGood(error) ? EXIT_START_REFUSED : 1;
	}
	configWatch = startConfigWatch({ homeDir: config.homeDir, daemon, log });
	// A change saved after `bootConfigText` was read but before the watcher started is past its fingerprint: apply it once (r58 F1).
	if (bootConfigText !== undefined && readConfigText(config.homeDir) !== bootConfigText)
		reloadGuarded(daemon, log, "watch");
	const stopAlive = startServiceAlive({ log, clock, snapshot: () => daemon.aliveFields() });
	testFatal(env);
	const code = await exited.promise;
	stopAlive();
	configWatch.stop();
	watchdog.stop();
	log.stop();
	lock.release();
	return code;
}
