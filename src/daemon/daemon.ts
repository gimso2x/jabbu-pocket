import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ChannelAdapter } from "../channel/adapter";
import { ChannelRegistry } from "../channel/registry";
import { errorFields, errorText, escapeMrkdwn, oneLine } from "../channel/text";
import { loadConfig, primaryOwnerUserId, WEB_OWNER_USER_ID } from "../config";
import { idleKeepOptions } from "../core/idle-keep";
import { coldResumeTokens, formatColdResumeNotice, formatLargeLaneSessionNotice } from "../core/mailbox-cold-resume";
import type { ThreadSource } from "../core/mailbox-thread-context";
import { threadRefOf } from "../core/normalize";
import { OriginRouter, sessionDirFor } from "../core/origin";
import { type ChatPlatform, parseChatOrigin, REMOVED_PLATFORM_PREFIXES } from "../core/origin-key";
import { COMMAND_OP_REF, type MailboxClock } from "../core/types";
import { discordSentAt } from "../discord/backfill";
import { escapeDiscordMarkdown } from "../discord/format";
import { createDispatchAudit, installProcessAudit } from "../dispatch/audit";
import type { CouncilService } from "../dispatch/council-run";
import { setLocalHerdrBin } from "../dispatch/omp";
import { boardNoticeFor } from "../lanes/board";
import { createLaneLander, type LandLane } from "../lanes/land";
import { LaneManager } from "../lanes/manager";
import { landModeOf, remoteLaneSeams } from "../lanes/manager-pr-land";
import { createGateSlot } from "../lanes/qa";
import { remoteSavedSessionsOf } from "../lanes/remote-lane-target";
import { isLaneOrigin } from "../lanes/status";
import type { Logger } from "../log";
import { watchDepsOf } from "../monitors/fs-watch";
import { MONITOR_ORIGIN_PREFIX } from "../monitors/ledger";
import { MonitorScheduler } from "../monitors/scheduler";
import { latestRotationContext } from "../omp/agy-quota";
import type { OmpDialogAnswerer, OmpSessionDriver } from "../omp/driver";
import {
	applyPathEnv,
	isExecutableFile,
	readAutoLandHold,
	readConfigText,
	recordLastGoodConfig,
	spawnRunner,
} from "../ops/apply";
import { readStamp } from "../ops/backup";
import { createFreezeProbe, type FreezeState } from "../ops/freeze";
import { gateOptionsFromConfig } from "../ops/gates";
import { HERDR_HEALTH_CHECK_MS, type HerdrHealthProbe } from "../ops/herdr-health";
import { tryCreateSloRecorder } from "../ops/slo-recorder";
import { readSlo } from "../ops/slo-store";
import { redact } from "../redact";
import { ApprovalBroker } from "../safety/approval";
import type { HostToolDef } from "../safety/host-tools";
import type { FloorsSurface } from "../safety/prompt";
import type { Store } from "../store/db";
import type { TaskCheckRunner } from "../tasks/check-runner";
import { docsDirOf } from "../tasks/docs";
import { type TaskGateHooks, TaskGateRunner } from "../tasks/gate";
import { resolveTaskHost } from "../tasks/host";
import type { TaskLandOutcome } from "../tasks/land";
import { repoMatchesTask } from "../tasks/land-remote";
import type { TaskRow } from "../tasks/ledger";
import { TASK_SWEEP_MS, type TaskSweeper } from "../tasks/sweeper";
import { formatCacheMissNotice, formatColdCacheNotice } from "../turn/cache-monitor";
import { resolvedCeiling } from "../turn/host-resources";
import { hostSessionsInfo } from "../turn/host-sessions";
import { ProviderConcurrencyTracker } from "../turn/provider-concurrency";
import { turnNoteRepos } from "../turn/turn-heads";
import { notifyWebOwnerTurn } from "../web/notify";
import { WikiNotes } from "../wiki/notes";
import { type AdapterLoss, lossOfAdapter, stampDiscordState, toDetachedAdapters } from "./adapter-loss";
import { type BootBackupHandle, startBootBackup } from "./boot-backup";
import { readBotUsageSummary } from "./bot-driver";
import { DIALOG_AMBIGUOUS_NOTICE, STOP_DRAIN_MS, WIKI_FLUSH_MS } from "./daemon-constants";
import {
	adapterOfThread,
	autoLandPolicy,
	type DaemonContext,
	dispatchPending,
	postThreadNotices,
} from "./daemon-context";
import { createCouncilService } from "./daemon-council";
import { deliverySources } from "./daemon-delivery-sources";
import { DaemonExperimentsSweep } from "./daemon-experiments-sweep";
import { answerDialogsFor, cwdFor, floorsSurfaceFor, hostToolsFor, peerTouched } from "./daemon-host-tools";
import { injectPreview, refuseLongAutoFollowup } from "./daemon-inject";
import { handleIpc } from "./daemon-ipc";
import { DaemonMediaSweep } from "./daemon-media-sweep";
import { DaemonMorningBrief } from "./daemon-morning-brief";
import { type NotifyRequest, recordReportNotice, sweepFollowups } from "./daemon-notify";
import { seedEstablishedOnboarding } from "./daemon-onboarding";
import { DaemonOrphanSweep } from "./daemon-orphan-sweep";
import { escalateTurnFailures, notifyProviderLimit, notifyStall } from "./daemon-owner-post";
import { DaemonCommandPicker } from "./daemon-picker";
import { DaemonQuotaGate } from "./daemon-quota";
import { DaemonSkillReview } from "./daemon-review";
import { reviewerDeps } from "./daemon-reviewer";
import { DaemonInbound } from "./daemon-sink";
import { DaemonStore, peerCallPolicyOf } from "./daemon-store";
import { GateSweep, PendingDispatchSweep } from "./daemon-sweeps";
import { DaemonTaskLanding } from "./daemon-task-land";
import { ingestOwnerText } from "./daemon-task-land-entry";
import { handleTurnSettled, type TaskRpcEnv, taskDriver, taskHeld } from "./daemon-task-resume";
import { createTaskSweep } from "./daemon-task-sweep";
import type { DaemonOptions, InjectRequest, InjectResult } from "./daemon-types";
import { sweepDeliveries } from "./delivery-sweep";
import { discordPolicyOf } from "./discord-policy";
import { FeatureHealth } from "./feature-health";
import { gateSummaryCacheFor } from "./gate-summary-cache";
import { DEFAULT_SWEEP_MS, EVENT_LOOP_WARN_MS, SweepHeartbeatWriter } from "./heartbeat";
import { type IpcServer, startIpcServer } from "./ipc";
import { pidAlive } from "./lock";
import { logHealth } from "./log-health";
import { formatSessionMismatchNotice } from "./notices";
import { NamespacedDriver } from "./opref";
import { checkoutHead, packageVersion } from "./package-version";
import { providerConcurrencyPort } from "./provider-resolve";
import { type RestartCutEntry, recoverDispatched, writeRestartCut } from "./recovery";
import { currentReloadStep, planReload, type ReloadPlan, type ReloadResult, runStep as step } from "./reload";
import { discardRemovedPlatformRows } from "./removed-platform";
import { RestartLauncher } from "./restart";
import {
	pickRestartThreads,
	RESTART_NOTICE_ACTIVE_MS,
	RESTART_NOTICE_MAX,
	RESTART_NOTICE_STALE_MS,
	RESTART_NOTICE_TEXT,
	takeRestartMarker,
	writeRestartMarker,
} from "./restart-notice";
import { buildStatus, type DrainCounts, frozenField, type StatusReport } from "./status";
import { renderContextLine, renderStatusText } from "./status-render";

const TASK_SWEEP_AGAIN_MAX = 2; // immediate re-passes of one sweepTasks call, past the first pass
type AdapterDropEvent = "adapter_start_failed" | "adapter_detached";
/** Wires store, origin router, channel adapters, unix socket and timers; owns recovery on start and graceful stop. */
export class Daemon {
	readonly #options: DaemonOptions;
	readonly #clock: MailboxClock;
	/** `HH:MM` in the bot's zone (`config.timezone`), for a card's result line. */
	readonly #clockFormat: Intl.DateTimeFormat;
	readonly #log: Logger;
	/** Unique per Daemon instance; `bootId` is the kernel boot id and repeats across daemon restarts. */
	readonly #incarnation = randomUUID().slice(0, 8);
	#driverCount = 0;
	#store: DaemonStore | undefined;
	#router: OriginRouter | undefined;
	#monitors: MonitorScheduler | undefined;
	readonly #adapters = new Map<ChatPlatform, ChannelAdapter>(); // one adapter per bound platform, built at start
	readonly #detachedAdapters = new Map<string, AdapterLoss>(); // tombstones of dropped adapters, kept for status/heartbeat/doctor
	#ipc: IpcServer | undefined;
	#timer: NodeJS.Timeout | undefined;
	#taskSweeper: TaskSweeper | undefined;
	#wikiNotes: WikiNotes | undefined;
	#lastWikiFlushAt = -Infinity; // never run in this process: overdue at boot (mono stamp, r50 F4)
	readonly #drainDeferNoticed = new Set<string>(); // threads told "재시작 뒤에 처리" for a message held by the current drain: once each
	#lastTaskSweepAt = -Infinity; // never run in this process: overdue at boot (mono stamp, r50 F4)
	#lastHerdrHealthAt = -Infinity; // never run in this process: overdue at boot (mono stamp, r50 F4)
	#taskSweeping = false;
	#taskSweepAgain = false; // a sweep was asked for while one ran (a check job ended): it runs once more right after
	readonly #taskSweepDue = new Set<string>(); // tasks whose check job just ended: the next sweep judges them whatever their cadence
	#checkRunner: TaskCheckRunner | undefined; // the `[check: …]` queues: the sweep asks them for checks instead of running them
	#remoteCheckRunner: TaskCheckRunner | undefined;
	#herdrHealth: HerdrHealthProbe | undefined; // local `herdr status server` check on the sweep cadence (herdr on only); feeds `herdr_unreachable`
	/** Background lane tick / mailbox idle sweep in flight: the shutdown awaits them, and the sweep never overlaps them. */
	readonly #bgSweeps = new Map<"lane" | "idle", Promise<unknown>>();
	/** The peer silence sweep runs only once the startup Discord recovery pass has fed in the posts missed meanwhile. */
	#peerSilenceArmed = false;
	#pumping: Promise<void> = Promise.resolve();
	/** The sweep chain in flight: the shutdown waits for it, so a sweep cannot start work after the idle-waits resolve. */
	#sweeping: Promise<void> = Promise.resolve();
	#sweepingNow = false; // a tick that finds a sweep running is shed, never queued
	#stopped = false;
	#stopPromise: Promise<void> | undefined; // the in-flight shutdown; a re-entering stop() awaits it instead of returning
	#heartbeat: SweepHeartbeatWriter | undefined;
	#bootBackupWorker: BootBackupHandle | undefined;
	#phase: NonNullable<StatusReport["phase"]> = "starting";
	readonly #loadedHead = checkoutHead(); // the HEAD this process loaded: `status` reports it to spot a stale daemon
	/** `<home>/FROZEN` re-read within seconds; autonomous paths (dispatch, monitors, lanes, task reminders) consult it. */
	readonly #frozen: () => FreezeState | undefined;
	#broker: ApprovalBroker | undefined;
	#lanes: LaneManager | undefined;
	/** Outbound posts of the core (approval cards, lanes, tasks, uploads, inject markers), redacted on the way. */
	readonly #channels: ChannelRegistry;
	#lander: LandLane | undefined; // the one lander of lanes and [TASK]s: landings of one repository never overlap
	#taskGates: TaskGateRunner | undefined; // the [TASK] review·QA gate (src/tasks/gate.ts); its running gates are the `#taskGating` of the spec
	/** The live view of this daemon's state that its parts in the sibling `daemon-*.ts` files read. */
	readonly #ctx: DaemonContext;
	readonly #inbound: DaemonInbound;
	readonly #landing: DaemonTaskLanding;
	readonly #review: DaemonSkillReview;
	readonly #council: CouncilService;
	readonly #gates: GateSweep;
	/** Open gates of the last gate evaluation, reused by `status` (`GateSummaryCache`); the sweep records every judgement. */
	readonly #gateCache = gateSummaryCacheFor(() => this.#ctx); // field initializers run before the ctor stores #ctx; read lazily
	readonly #featureHealth = new FeatureHealth({ ctx: () => this.#ctx, detached: () => this.#detachedAdapters });
	readonly #pending: PendingDispatchSweep;
	readonly #quota: DaemonQuotaGate;
	readonly #concurrency = new ProviderConcurrencyTracker(() => this.#options.config.providerConcurrency); // A-2 동시 턴 상한 트래커: 모든 mailbox가 공유, reload가 한도를 즉시 반영
	readonly #morningBrief: DaemonMorningBrief;
	readonly #media: DaemonMediaSweep;
	readonly #experiments: DaemonExperimentsSweep;
	readonly #orphans: DaemonOrphanSweep;
	readonly #picker: DaemonCommandPicker;

	constructor(options: DaemonOptions) {
		const daemon = this;
		this.#ctx = {
			get options() {
				return daemon.#options;
			},
			get clock() {
				return daemon.#clock;
			},
			get clockFormat() {
				return daemon.#clockFormat;
			},
			get log() {
				return daemon.#log;
			},
			get channels() {
				return daemon.#channels;
			},
			get adapters() {
				return daemon.#adapters;
			},
			get frozen() {
				return daemon.#frozen;
			},
			get store() {
				return daemon.#store;
			},
			get router() {
				return daemon.#router;
			},
			get lanes() {
				return daemon.#lanes;
			},
			get broker() {
				return daemon.#broker;
			},
			get wikiNotes() {
				return daemon.#wikiNotes;
			},
			get taskGates() {
				return daemon.#taskGates;
			},
			get lander() {
				return daemon.#lander;
			},
			get checkRunner() {
				return daemon.#checkRunner;
			},
			get remoteCheckRunner() {
				return daemon.#remoteCheckRunner;
			},
			get taskSweeper() {
				return daemon.#taskSweeper;
			},
			requestIdleSweep: () => daemon.#startIdleSweep(),
			quotaRefusal: (model) => daemon.#quota.refusalFor(model),
			isQuotaHeld: (originKey) => daemon.#quota.holdReasonForOrigin(originKey) !== undefined,
			providerConcurrency: daemon.#concurrency,
		};
		this.#inbound = new DaemonInbound(this.#ctx);
		this.#landing = new DaemonTaskLanding(this.#ctx);
		this.#review = new DaemonSkillReview(this.#ctx, (originKey, sessionDir) => this.#makeDriver(originKey, sessionDir));
		this.#council = createCouncilService(this.#ctx);
		this.#gates = new GateSweep(this.#ctx);
		this.#pending = new PendingDispatchSweep(this.#ctx);
		this.#quota = new DaemonQuotaGate(this.#ctx);
		this.#quota.setAgyPool(options.agyPool);
		this.#morningBrief = new DaemonMorningBrief(this.#ctx);
		this.#media = new DaemonMediaSweep(this.#ctx);
		this.#experiments = new DaemonExperimentsSweep(this.#ctx);
		this.#orphans = new DaemonOrphanSweep(this.#ctx);
		this.#picker = new DaemonCommandPicker(this.#ctx, this.#quota);
		this.#options = options;
		const channels = new ChannelRegistry();
		for (const binding of options.channels) channels.register(binding.port);
		this.#channels = channels;
		this.#clock = options.clock ?? { now: () => Date.now() };
		this.#clockFormat = new Intl.DateTimeFormat("en-GB", {
			timeZone: options.config.timezone,
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		});
		this.#log = options.log;
		this.#frozen = createFreezeProbe(options.config.homeDir);
	}

	peerTouched(originKey: string): boolean {
		return peerTouched(this.#ctx, originKey);
	}
	floorsSurfaceFor(originKey: string): FloorsSurface {
		return floorsSurfaceFor(this.#ctx, originKey);
	}
	hostToolsFor(originKey: string): HostToolDef[] {
		return hostToolsFor(this.#ctx, originKey);
	}
	answerDialogsFor(originKey: string): OmpDialogAnswerer | undefined {
		return answerDialogsFor(this.#ctx, originKey, () => this.pump());
	}
	cwdFor(originKey: string): string {
		return cwdFor(this.#ctx, originKey);
	}

	/** The child of a [TASK] worker origin (`driverFactory`): the agy print driver for an agy row, else omp RPC. */
	taskDriver(originKey: string, sessionDir: string, rpcEnv: TaskRpcEnv): OmpSessionDriver {
		return taskDriver(this.#ctx, originKey, sessionDir, rpcEnv);
	}

	rotationContextFor(originKey: string): string | null {
		return latestRotationContext(this.#store, originKey, this.#log);
	}

	controlTask(taskId: string, control: "pause" | "resume"): Promise<{ ok: boolean; text: string }> {
		return this.#inbound.controlTask(taskId, control);
	}

	autoLand(row: TaskRow, gate?: TaskGateHooks): Promise<TaskLandOutcome> {
		return this.#landing.autoLand(row, gate);
	}

	/** Per platform with a thread reader: what the mailbox reads a turn's thread context through. */
	#threadSources(): Map<ChatPlatform, ThreadSource> {
		const timeout =
			this.#options.threadContextTimeoutMs === undefined ? {} : { timeoutMs: this.#options.threadContextTimeoutMs };
		const sources = new Map<ChatPlatform, ThreadSource>();
		for (const binding of this.#options.channels) {
			const replies = binding.readThread;
			if (replies === undefined) continue;
			const platform = binding.port.platform;
			sources.set(platform, {
				...timeout,
				botUserId: () => this.#adapters.get(platform)?.botUserId,
				replies,
				mentionUser: (userId) => binding.port.mentionUser(userId),
			});
		}
		return sources;
	}

	get socketPath(): string {
		return join(this.#options.config.homeDir, "jabbu.sock");
	}

	get store(): Store {
		if (!this.#store) throw new Error("daemon not started");
		return this.#store;
	}

	get #approval(): ApprovalBroker {
		if (this.#broker === undefined) throw new Error("daemon not started");
		return this.#broker;
	}

	/** Raw factory output wrapped so opRefs are unique across driver instances (see `NamespacedDriver`). */
	#makeDriver(originKey: string, sessionDir: string): OmpSessionDriver {
		this.#driverCount += 1;
		return new NamespacedDriver(
			this.#options.driverFactory(originKey, sessionDir),
			`${this.#incarnation}-${this.#driverCount}`,
		);
	}

	async start(): Promise<void> {
		if (this.#stopped) throw new Error("daemon stopped before start");
		const config = this.#options.config;
		// The text this boot runs on: recorded as last-good at ready only if nobody edited the file meanwhile.
		const bootConfigText =
			"bootConfigText" in this.#options ? this.#options.bootConfigText : readConfigText(config.homeDir);
		const log = this.#log;
		const crash = this.#options.crash ?? (() => undefined);
		this.#heartbeat = new SweepHeartbeatWriter(config.homeDir);
		installProcessAudit(createDispatchAudit({ homeDir: config.homeDir, log, now: () => this.#clock.now() }));
		const store = new DaemonStore(
			join(config.homeDir, "jabbu.db"),
			this.#clock,
			crash,
			() => this.#nudgePump(),
			log,
			{ discord: config.channels.discord?.logChannelId },
			config.timezone,
		);
		store.setPeerCallPolicy(peerCallPolicyOf(config));
		store.setAlertChannel({ discord: config.channels.discord?.alertChannelId });
		this.#store = store;
		this.#heartbeat.slo = tryCreateSloRecorder(config.homeDir, this.#clock.now(), log);
		seedEstablishedOnboarding(store, log);
		// The wiki result notes; `config.wikiNotes` is read on every use, so a reload turns them on or off.
		const wikiNotes = new WikiNotes({
			config: () => this.#options.config.wikiNotes,
			store,
			log,
			clock: this.#clock,
			timezone: config.timezone,
			readTaskDoc: async (row, name) => {
				try {
					const read = await resolveTaskHost(row.host, this.#options.config.dispatchHosts).readFile(
						`${docsDirOf(row)}/${name}`,
					);
					return read.ok ? read.value : undefined;
				} catch {
					return undefined;
				}
			},
		});
		this.#wikiNotes = wikiNotes;
		this.#broker = new ApprovalBroker({
			channels: this.#channels,
			ownerUserId: primaryOwnerUserId(config.channels),
			platformOwners: {
				...(config.channels.discord === undefined ? {} : { discord: config.channels.discord.ownerUserId }),
				...(config.channels.web?.enabled === true ? { web: WEB_OWNER_USER_ID } : {}),
			},
			escalationChannel: { discord: config.channels.discord?.escalationChannelId },
			log,
			store,
			clock: this.#clock,
			timezone: config.timezone,
			onOwnerAnswered: ({ originKey, threadRef: ref }) =>
				this.#router?.mailbox(originKey).state.busy && adapterOfThread(this.#ctx, ref)?.resumeTyping?.(ref),
			onOwnerTurn: (info) => notifyWebOwnerTurn(this.#ctx, info),
			...(this.#options.approvalTimeoutMs === undefined ? {} : { timeoutMs: this.#options.approvalTimeoutMs }),
		});
		log.info("daemon_start", {
			boot: this.#options.bootId,
			pid: process.pid,
			omp_version: this.#options.ompVersion,
			recovered_inflight: store.recoveredInflight,
		});
		for (const { field, reason } of config.warnings ?? []) log.warn("config_warning", { field, reason });
		// Rows of a removed platform (`slack/…`, `teams/…`) have no adapter to answer on: close them without running a turn.
		discardRemovedPlatformRows(store, log);
		for (const row of store.closeRemovedPlatformDeliveries(REMOVED_PLATFORM_PREFIXES))
			log.info("delivery_discarded", { reason: "platform_removed", id: row.deliveryId, origin: row.originKey });
		this.#orphans.reapAtBoot();
		// Rule (2): settle dispatched rows of the dead process before any new child is started.
		const recovered = await recoverDispatched({
			store,
			log,
			driverFactory: (origin, dir) => this.#makeDriver(origin, dir),
			homeDir: config.homeDir,
			now: () => this.#clock.now(),
			lockRepos: (originKey) => {
				try {
					return [this.cwdFor(originKey)];
				} catch {
					return []; // an open lane without its worktree: nothing there to hold a lock
				}
			},
			recordDeadTurnHeads: (turn) => wikiNotes.recordTurn(turn),
		});
		log.info("recovery_done", {
			answered: recovered.answered,
			interrupted: recovered.interrupted,
			continued: recovered.continued,
		});
		if (this.#stopped) throw new Error("daemon stopped before start");

		const sessionsRoot = join(config.homeDir, "sessions");
		mkdirSync(sessionsRoot, { recursive: true, mode: 0o700 });
		const restart = new RestartLauncher({
			homeDir: config.homeDir,
			// The checkout holding this file (src/daemon/daemon.ts → repo root): the one the daemon runs and apply loads.
			repoDir: resolve(import.meta.dir, "..", ".."),
			pathEnv: applyPathEnv(process.env),
			// As `apply --detach`: a daemon under a non-default home hands it to the unit.
			...(process.env.JABBU_HOME === undefined ? {} : { homeEnv: config.homeDir }),
			run: spawnRunner,
			isAlive: this.#options.pidAlive ?? pidAlive,
			isExecutable: isExecutableFile,
			now: () => this.#clock.now(),
			turnsRunning: () => (this.#router?.busyTurns() ?? 0) > 0,
			log,
			...this.#options.restart,
		});
		const dispatchHosts = () => this.#options.config.dispatchHosts;
		this.#router = new OriginRouter({
			store,
			clock: this.#clock,
			timezone: config.timezone,
			sentAt: discordSentAt,
			...(config.promptLanguage === undefined ? {} : { promptLanguage: config.promptLanguage }),
			log,
			sessionsRoot,
			sessionBackupsRoot: join(config.homeDir, "session-backups"),
			statusProvider: (originKey) => this.#statusText(originKey),
			usageProvider: async (originKey) => {
				const sessionDir = store.getOrigin(originKey)?.sessionDir ?? sessionDirFor(sessionsRoot, originKey, 1);
				return readBotUsageSummary(this.#options.config, sessionDir, sessionsRoot);
			},
			// Read on every turn: a reload replaces this.#options.config, a captured local config would not follow it.
			recallEnabled: () => this.#options.config.recallEnabled !== false,
			// Same test as the driver factory (run.ts): only an omp child gets the host tools.
			hostTools: () => this.#options.config.agent !== "agy",
			// Only where the board tools are (`#hostToolSet`): an omp child of a lane or a peer-bot-free Discord conversation.
			boardNotice: (originKey) =>
				this.#options.config.agent === "agy" || this.peerTouched(originKey)
					? undefined
					: boardNoticeFor(store, originKey),
			costCap: () => this.#options.config.costCap,
			restartProvider: (originKey, threadRef) => restart.request(originKey, threadRef),
			usageResetProvider: (arg) => this.#quota.resetUsage(arg),
			commandPicker: (info) => this.#picker.open(info),
			distillProvider: (originKey) => this.#review.distill(originKey),
			councilProvider: (origin, thread, question) => this.#council.request(origin, thread, question),
			// Discord channels only (DMs, lanes and monitors have no cached place): the port's cache, no call.
			conversationContext: (originKey) => {
				const ref = parseChatOrigin(originKey);
				if (ref?.platform !== "discord" || ref.kind !== "ch") return undefined;
				return this.#options.channels
					.find((binding) => binding.port.platform === "discord")
					?.port.conversationContext?.(ref.conversationId, ref.threadId);
			},
			// Reloadable repository list; real git runs here (no test seam in production).
			turnHeads: {
				headRepos: () => turnNoteRepos(this.#options.config),
				onTurnEnded: (turn) => wikiNotes.recordTurn(turn),
			},
			threadSource: this.#threadSources(),
			idleStopMs: config.idleTimeoutMinutes === undefined ? undefined : config.idleTimeoutMinutes * 60_000,
			idleKeep: idleKeepOptions(config, gateOptionsFromConfig(config).hostSessionCeiling, this.#options.hostLoad),
			...(config.model === undefined ? {} : { defaultModel: config.model }),
			...(config.thinking === undefined ? {} : { defaultThinking: config.thinking }),
			onStall: (info) =>
				void adapterOfThread(this.#ctx, info.threadRef)?.setStalled(info.threadRef, info.originKey, info.stalled),
			onProgress: ({ originKey, threadRef, progress }) =>
				void adapterOfThread(this.#ctx, threadRef)?.setProgress(threadRef, originKey, {
					...progress,
					recentTools: progress.recentTools.map((tool) => ({ ...tool, text: redact(tool.text) })),
					...(progress.todo?.current === undefined
						? {}
						: { todo: { ...progress.todo, current: redact(progress.todo.current) } }),
				}),
			onEscalate: (info) => escalateTurnFailures(this.#ctx, info),
			onProviderLimit: (info) => notifyProviderLimit(this.#ctx, info),
			onQuotaError: (info) => this.#quota.noteQuotaError(info),
			quotaHoldReason: (originKey) => this.#quota.holdReasonForOrigin(originKey),
			turnTimeouts: () => this.#options.config.turnTimeouts,
			providerConcurrency: providerConcurrencyPort(this.#ctx),
			onCacheMiss: (info) => postThreadNotices(this.#ctx, [info.threadRef], formatCacheMissNotice(info)),
			onColdCache: (info) => postThreadNotices(this.#ctx, [info.threadRef], formatColdCacheNotice(info)),
			coldResumeRotateTokens: () => coldResumeTokens(this.#options.config),
			onColdResumeRotated: (info) => postThreadNotices(this.#ctx, [info.threadRef], formatColdResumeNotice(info)),
			onLargeLaneSession: (info) => postThreadNotices(this.#ctx, [info.threadRef], formatLargeLaneSessionNotice(info)),
			remoteSavedSessions: remoteSavedSessionsOf(store, dispatchHosts, () => this.#lanes),
			onSessionMismatch: (info) => postThreadNotices(this.#ctx, [info.threadRef], formatSessionMismatchNotice(info)),
			// A monitor's turn has no thread to warn: the log line is its record.
			onTurnCostCap: (info) => {
				if (info.originKey.startsWith(MONITOR_ORIGIN_PREFIX)) return;
				postThreadNotices(this.#ctx, [info.threadRef], redact(info.text));
			},
			// The registry row is the lane's only hold: a paused lane or one the core is rebasing (not-ff landing) dispatches nothing.
			isFrozen: () => this.#frozen() !== undefined,
			// A [TASK] worker's only hold is the owner's pause (`taskHeld`); `resumeTask` and `계속` lift it.
			isHeld: (originKey) =>
				taskHeld(this.#store?.tasks, originKey) ||
				this.#store?.getLaneByOrigin(originKey)?.status === "paused" ||
				this.#lanes?.isCoreRebasing(originKey) === true,
			isAttached: (originKey) => this.#store?.getLaneByOrigin(originKey)?.meta.attach !== undefined,
			onHeldWork: (info) => this.#lanes?.onHeldWork(info.originKey),
			// A new lane session starts with its acceptance criteria as omp todos.
			initialTodos: (originKey) => (isLaneOrigin(originKey) ? this.#lanes?.initialTodos(originKey) : undefined),
			launchRefusal: (originKey, driver) =>
				isLaneOrigin(originKey) ? this.#lanes?.launchRefusal(originKey, driver) : undefined,
			onLaunchRefused: (originKey, reason) => this.#lanes?.failLaunch(originKey, reason) ?? Promise.resolve(),
			onTurnSettled: (info) => handleTurnSettled(this.#ctx, info),
			onStallEscalate: (info) => notifyStall(this.#ctx, info),
			dialogs: {
				open: (originKey) => this.#approval.openDialogs(originKey),
				answer: (originKey, text) => this.#approval.answerDialog(originKey, text),
				ambiguous: (info) => postThreadNotices(this.#ctx, [info.threadRef], DIALOG_AMBIGUOUS_NOTICE),
			},
			driverFactory: (origin, dir) => this.#makeDriver(origin, dir),
		});
		const localOps = resolveTaskHost(null, undefined);
		const lander =
			this.#options.landLane ?? createLaneLander({ removeWorktree: (input) => localOps.removeWorktree(input) });
		this.#lander = lander;
		// The independent review before an auto-merge: a one-shot `omp -p` under the same safety floors.
		const reviewer = reviewerDeps(() => this.#options.config, log, this.#options.laneReviewRun);
		const qaWorktreesDir = join(config.homeDir, "qa-worktrees");
		// One review or QA at a time, lanes and [TASK]s alike: a QA clears every copy in qa-worktrees when it starts.
		const gateSlot = createGateSlot();
		this.#taskGates = new TaskGateRunner({
			ledger: store.tasks,
			slot: gateSlot,
			reviewer,
			qaWorktreesDir,
			headOf: (worktree) => localOps.headOf(worktree),
			now: () => this.#clock.now(),
			log,
			land: (row) => this.#landing.landAuto(row),
		});
		this.#lanes = new LaneManager({
			wikiNotes,
			boardUrl: () => this.#options.config.herdrBoard?.url,
			recordsRepo: () => this.#options.config.recordsRepo,
			idStart: () => this.#options.config.idStart,
			laneForumId: () => this.#options.config.channels.discord?.laneForumId,
			landMode: (repo) => landModeOf(this.#options.config, repo),
			store,
			channels: this.#channels,
			clock: this.#clock,
			timezone: config.timezone,
			log,
			sessionsRoot,
			route: (record) => this.#router?.route(record) ?? Promise.resolve(),
			stopWhenIdle: (originKey) => this.#router?.mailbox(originKey).stopWhenIdle() ?? Promise.resolve(),
			pauseTurn: (originKey) =>
				this.#router?.mailbox(originKey).pauseTurn() ?? Promise.resolve({ busy: false, settled: true }),
			resumePending: (originKey) => this.#router?.mailbox(originKey).resumePending() ?? Promise.resolve(),
			sessionDirFor: (originKey) => sessionDirFor(sessionsRoot, originKey, 1),
			session: this.#router.sessionOps(),
			...(this.#options.pidAlive === undefined ? {} : { pidAlive: this.#options.pidAlive }),
			...(this.#options.attachStartedAt === undefined ? {} : { attachStartedAt: this.#options.attachStartedAt }),
			frozen: this.#frozen,
			approvals: { request: (channel, summary) => this.#approval.request(channel, summary) },
			// An external PR's approval goes through `ask` with the lane thread as origin (escalation channel, pointer).
			requestApproval: ({ channel, summary, detail, origin, signal }) =>
				this.#approval.ask(channel, summary, { signal, detail, origin }),
			// taskAutoLand is a live setting (`jabbu-pocket reload`); an apply code rollback holds auto-merge (`<home>/autoland.hold`).
			autoLandPolicy: () => autoLandPolicy(this.#ctx),
			autoLandHold: () => readAutoLandHold(config.homeDir),
			// Cards mention the owner on the platform of the lane's thread.
			ownerUserId: (platform) =>
				platform === "discord"
					? config.channels.discord?.ownerUserId
					: platform === "web"
						? WEB_OWNER_USER_ID
						: undefined,
			// A turn still starting counts as busy: `state.busy` is set only once the prompt resolves.
			laneBusy: (originKey) => this.#router?.mailbox(originKey).turnPending ?? false,
			laneModels: () => this.#options.config.lanes?.models,
			remoteLane: remoteLaneSeams(this.#options.config), // live readers, like laneModels
			ownerSilenceConfig: () => this.#options.config,
			// A merged lane's non-blocking leftovers (`leftovers`) go to followups.jsonl; a closing lane's file evidence to lanes/.
			followupsFile: join(config.homeDir, "followups.jsonl"),
			lanesDir: join(config.homeDir, "lanes"),
			reviewer,
			// The run QA (`taskAutoLand.qa`) runs in detached copies here, under the reviewer's omp setup.
			qaWorktreesDir,
			gateSlot,
			...(this.#options.maxLanes === undefined ? {} : { maxLanes: this.#options.maxLanes }),
			hostSessions: {
				ceiling: resolvedCeiling(gateOptionsFromConfig(config).hostSessionCeiling),
				onPressure: () => this.#startIdleSweep(),
			},
			quotaRefusal: (model) => this.#quota.refusalFor(model),
			...(this.#options.hostLoad === undefined ? {} : { hostLoad: this.#options.hostLoad }),
			...(this.#options.statfs === undefined ? {} : { statfs: this.#options.statfs }),
			...(this.#options.verifyClaim === undefined ? {} : { verify: this.#options.verifyClaim }),
			land: lander,
		});
		this.#monitors = new MonitorScheduler({
			store,
			router: this.#router,
			clock: this.#clock,
			log,
			scriptsRoot: join(config.homeDir, "scripts"),
			workspaceDir: config.workspaceDir,
			homeDir: config.homeDir,
			frozen: this.#frozen,
			watch: watchDepsOf(() => this.#options.config), // read live: a reload replaces the config
		});
		this.#monitors.start();

		const core = this.#inbound.coreSink({
			store,
			sessionsRoot,
			drainDeferNoticed: this.#drainDeferNoticed,
			pending: this.#pending,
			landing: this.#landing,
			picker: this.#picker,
			statusText: (originKey) => this.#statusText(originKey),
		});
		for (const binding of this.#options.channels) {
			const platform = binding.port.platform;
			const adapter = binding.createAdapter({
				core,
				deliveries: deliverySources(store, config, crash)(platform),
				clock: this.#clock,
				log,
				config,
				store,
				detach: (error) => void this.#dropAdapter(adapter, "adapter_detached", error),
			});
			this.#adapters.set(platform, adapter);
		}
		// Expire (and mark) every pending card before any adapter takes clicks: a stale card's click was ACKed and ignored.
		await this.#broker?.expireStale(false).catch((e) => log.warn("approval_expire_failed", { error: String(e) }));
		// One failed platform is stopped and dropped; pending rows stay for next boot unless all adapters fail.
		const started = [...this.#adapters.values()];
		const failed: string[] = [];
		let firstError: unknown;
		await Promise.all(
			started.map((adapter) =>
				adapter.start().then(
					() => undefined,
					(error: unknown) =>
						this.#dropAdapter(adapter, "adapter_start_failed", error).then(() => {
							firstError ??= error;
							failed.push(`${adapter.platform}: ${oneLine(errorText(error), 200)}`);
						}),
				),
			),
		);
		if (started.length > 0 && failed.length === started.length)
			throw new Error(`every chat adapter failed to start: ${failed.join(", ")}`, { cause: firstError });
		// A stop that landed during adapter start ends the boot here: the tail below must not run after the shutdown.
		if (this.#stopped) throw new Error("daemon stopped before start");
		// Missed messages since the last run: one recovery pass per platform now (each reconnect runs another).
		for (const adapter of this.#adapters.values()) adapter.recover();
		// A peer answer posted while down comes back with that pass (`onPeerSeen`): the silence sweep waits for it.
		void (this.#adapters.get("discord")?.recoveryIdle?.() ?? Promise.resolve()).then(() => {
			this.#peerSilenceArmed = true;
			log.info("peer_silence_armed");
		});

		setLocalHerdrBin(config.herdr?.bin);
		// herdr off: the sweep leaves the herdr rows alone (never read or reminded); say so once. Headless rows need no herdr.
		const orphaned = config.herdr === undefined ? store.tasks.listActive().filter((r) => r.runtime === "herdr") : [];
		if (orphaned.length > 0) log.warn("tasks_orphaned", { count: orphaned.length });
		const sweep = createTaskSweep(this.#ctx, {
			store,
			config,
			herdr: config.herdr,
			herdrRun: this.#options.herdrRun,
			requestTaskSweep: (taskId) => this.#requestTaskSweep(taskId),
			repoMatches: (row, repos) => this.repoMatches(row, repos),
			autoLand: (row, gate) => this.autoLand(row, gate),
			landReady: () => this.#landing.landReady(),
			pollTaskPrLand: (row) => this.#landing.pollPrLand(row),
			retryPrLand: (row) => this.#landing.retryPrLand(row),
		});
		this.#herdrHealth = sweep.herdrHealth;
		this.#checkRunner = sweep.checkRunner;
		this.#remoteCheckRunner = sweep.remoteCheckRunner;
		this.#taskSweeper = sweep.taskSweeper;
		this.#ipc = startIpcServer(this.socketPath, (request) => handleIpc(this.#ctx, this, this.#landing, request));
		// After IPC (`apply`'s ready wait polls it during a ≤10 min backup), before the sweep timer (gate sees the stamp).
		await this.#bootBackup();
		// A stop that landed during the backup or the backfill ends the boot: no re-armed timer, no daemon_ready after it.
		if (this.#stopped) throw new Error("daemon stopped before start");
		// Rule (1): rows still pending in the ledger are dispatched again (a frozen bot's mailboxes hold autonomous rows).
		this.#pending.noteFrozenHeld(store.listInbound({ state: "pending" }));
		for (const originKey of new Set(store.listInbound({ state: "pending" }).map((row) => row.originKey)))
			dispatchPending(this.#ctx, originKey);
		await wikiNotes.backfillTasks(); // A [TASK] closed `done` while the daemon was down gets its note now.
		if (this.#stopped) throw new Error("daemon stopped before start");
		// "Back" only once the boot survived the stop check above; a failed start keeps the marker for the next boot.
		this.#announceMarker("back");
		this.#timer = setInterval(() => {
			// A slow sweep sheds the tick instead of queueing it: a queued sweep would re-run every step on stale state.
			if (this.#sweepingNow) return;
			this.#sweepingNow = true;
			this.#sweeping = this.sweep().finally(() => {
				this.#sweepingNow = false;
			});
		}, this.#options.sweepMs ?? DEFAULT_SWEEP_MS);
		this.#nudgePump();
		// Proof of life from the very first moment: a fresh stamp means the sweep_stalled gate starts closed.
		this.#beat();
		this.#phase = "ready";
		log.info("daemon_ready", {
			socket: this.socketPath,
			driver: config.agent ?? "omp",
			herdr: config.herdr === undefined ? "off" : "on",
			discord: this.#adapters.has("discord") ? "on" : "off",
			web: this.#adapters.has("web") ? "on" : "off",
		});
		if (bootConfigText === undefined) log.warn("last_good_config_skipped", { reason: "config_unreadable" });
		else if (readConfigText(config.homeDir) === bootConfigText)
			recordLastGoodConfig(config.homeDir, (error) => log.warn("last_good_config_failed", { error }), bootConfigText);
		else log.warn("last_good_config_skipped", { reason: "config_changed_since_boot" });
	}

	/** Stops one detached/failed platform adapter while keeping the remaining platforms and daemon services up. */
	async #dropAdapter(adapter: ChannelAdapter, event: AdapterDropEvent, error: unknown): Promise<void> {
		this.#log.error(event, { platform: adapter.platform, ...errorFields(error) });
		this.#detachedAdapters.set(adapter.platform, lossOfAdapter(error, this.#clock.now()));
		if (this.#adapters.get(adapter.platform) === adapter) this.#adapters.delete(adapter.platform);
		await adapter.stop().catch((stopError) => {
			this.#log.warn("adapter_stop_failed", { platform: adapter.platform, error: String(stopError) });
		});
	}

	/** Rule (3) plus the periodic work: deliver due rows, update status messages, stop quiet omp children. */
	pump(): Promise<void> {
		this.#pumping = this.#pumping.then(async () => {
			if (this.#stopped) return;
			// One platform's failure leaves the others' deliveries and status upkeep running.
			for (const adapter of this.#adapters.values()) {
				try {
					await adapter.pumpDeliveries();
					await adapter.tick();
				} catch (error) {
					this.#log.error("pump_failed", { platform: adapter.platform, ...errorFields(error) });
				}
			}
		});
		return this.#pumping;
	}

	#nudgePump(): void {
		setImmediate(() => void this.pump());
	}

	/** One sweep of the interval chain; never rejects so a failed step only skips the beat and logs `sweep_failed`. */
	async sweep(): Promise<void> {
		// A stop already landed: no step runs, so the shutdown's idle-waits are not defeated by work starting after them.
		if (this.#stopped) return;
		// The step a failure is attributed to: the outer catch cannot tell pump from the media sweep from the beat.
		let step = "pump";
		const run = async (name: string, work: () => void) => {
			step = name;
			await work();
		};
		try {
			await run("pump", () => this.pump());
			await run("delivery_sweep", () => sweepDeliveries(this.#store, this.#log));
			await run("sweep_stalls", () => this.#router?.sweepStalls());
			await run("lane_tick", () => this.#startLaneTick());
			try {
				// A restart drain fires no monitor: due slots are claimed by the next process's catch-up.
				if (this.#router?.draining !== true) await this.#monitors?.tick();
			} catch (error) {
				this.#log.error("monitor_tick_failed", { ...errorFields(error) });
			}
			await run("followup_sweep", () => sweepFollowups(this.#ctx));
			await run("idle_sweep", () => this.#startIdleSweep());
			await run("task_sweep", () => this.#maybeSweepTasks());
			await run("wiki_turns", () => this.#maybeFlushWikiTurns());
			await run("pending_sweep", () => this.#pending.sweep());
			await run("quota_poll", () => this.#quota.maybePoll());
			await run("morning_brief_tick", () => this.#morningBrief.maybeTick());
			await run("picker_prune", () => this.#picker.pruneExpired());
			await run("feature_health", () => this.#featureHealth.sweep());
			const evaluated = await this.#gates.sweep().catch((error: unknown) => {
				this.#log.error("gate_sweep_failed", { ...errorFields(error) });
				return undefined;
			});
			if (evaluated !== undefined) this.#gateCache.record(evaluated);
			try {
				this.#sweepPeerSilence();
			} catch (error) {
				this.#log.warn("peer_silence_sweep_failed", { error: String(error) });
			}
			step = "approval_expire";
			void this.#broker?.expireStale().catch((e) => this.#log.warn("approval_expire_failed", { error: String(e) }));
			await run("media_sweep", () => this.#media.maybeSweep());
			await run("orphan_reap", () => this.#orphans.maybeSweep());
			await run("experiments_rotate", () => this.#experiments.maybeSweep());
			await run("review_candidates", () => this.#review.maybeProposeCandidates());
			await run("beat", () => this.#beat());
		} catch (error) {
			this.#featureHealth.recordFailure(step, error, this.#clock.now());
			this.#log.error("sweep_failed", { step, ...errorFields(error) });
		}
	}

	/** Run lane tick / idle sweep in the background without awaiting or overlapping them. */
	#runBgSweep(kind: "lane" | "idle", work: () => Promise<unknown>, errEvent: string): void {
		if (this.#bgSweeps.has(kind) || this.#stopped) return;
		const run = work()
			.catch((error: unknown) => this.#log.error(errEvent, { ...errorFields(error) }))
			.finally(() => this.#bgSweeps.delete(kind));
		this.#bgSweeps.set(kind, run);
	}

	#startLaneTick(): void {
		const lanes = this.#lanes;
		if (lanes !== undefined) this.#runBgSweep("lane", () => lanes.tick(), "lane_tick_failed");
	}
	#startIdleSweep(): void {
		const router = this.#router;
		if (router !== undefined) this.#runBgSweep("idle", () => router.sweepIdle(), "sweep_idle_failed");
	}

	/** Records a finished sweep in the heartbeat stamp; a stale stamp opens the `sweep_stalled` gate. */
	#beat(): void {
		if (this.#heartbeat === undefined) return;
		try {
			const loopMs = this.#heartbeat.beat(this.#clock.now(), {
				discord: stampDiscordState(this.#adapters, this.#detachedAdapters),
				draining: this.#router?.draining === true,
			});
			if (loopMs > EVENT_LOOP_WARN_MS) this.#log.warn("event_loop_blocked", { loop_ms: loopMs });
		} catch (error) {
			this.#log.warn("heartbeat_failed", { error: String(error) });
		}
	}

	/** First install without a backup stamp runs one boot backup before the first gate sweep, off-thread: a synchronous backup of a slow, large home would stall the watchdog beat and boot-loop. */
	async #bootBackup(): Promise<void> {
		if (readStamp(join(this.#options.config.homeDir, "backups")) !== undefined) return;
		this.#phase = "boot_backup";
		const worker = startBootBackup(this.#options.config, new Date(this.#clock.now()), this.#options.bootBackup);
		this.#bootBackupWorker = worker;
		try {
			const result = await worker.done;
			this.#log.info("boot_backup_done", { file: result.file, bundle: result.bundle ?? "none" });
		} catch (error) {
			this.#log.warn("boot_backup_failed", { error: String(error) });
		}
		this.#phase = "starting";
	}

	/** Peer silence alerts, from the first sweep after the startup recovery. */
	#sweepPeerSilence(): void {
		if (!this.#peerSilenceArmed) return;
		const alerts = this.#store?.alertSilentPeers() ?? 0;
		if (alerts !== 0) this.#log.info("peer_silence_alerted", { count: alerts });
		if (alerts !== 0) this.#nudgePump();
	}

	/** Once a minute, in the background: the wiki notes of conversation turns whose day (or turn) is over. */
	#maybeFlushWikiTurns(): void {
		const mono = this.#options.monoNow?.() ?? this.#clock.monoNow?.() ?? this.#clock.now();
		if (this.#wikiNotes === undefined || mono - this.#lastWikiFlushAt < WIKI_FLUSH_MS) return;
		this.#lastWikiFlushAt = mono;
		void this.#wikiNotes.flushTurns();
	}

	/** Every `taskSweepMs`, in the background: remote reads can take seconds and must not stall the sweep chain. */
	#maybeSweepTasks(): void {
		const interval = this.#options.taskSweepMs ?? TASK_SWEEP_MS;
		const mono = this.#options.monoNow?.() ?? this.#clock.monoNow?.() ?? this.#clock.now();
		if (interval <= 0 || mono - this.#lastTaskSweepAt < interval) return;
		void this.sweepTasks();
		if (mono - this.#lastHerdrHealthAt < HERDR_HEALTH_CHECK_MS) return;
		this.#lastHerdrHealthAt = mono;
		void this.checkHerdrHealth();
	}

	/** One local herdr reachability check (herdr on, with or without tasks): writes the `herdr-health` stamp. */
	async checkHerdrHealth(): Promise<void> {
		if (this.#herdrHealth === undefined || this.#stopped) return;
		try {
			const health = await this.#herdrHealth.check();
			if (!health.ok) this.#log.warn("herdr_health_failed", { fails: health.fails, error: health.error });
		} catch (error) {
			this.#log.warn("herdr_health_check_failed", { error: String(error) });
		}
	}

	/** One [TASK] sweep (files and git only); overlapping calls collapse into the running one. */
	async sweepTasks(): Promise<void> {
		if (this.#taskSweeping || this.#taskSweeper === undefined || this.#stopped) return;
		this.#taskSweeping = true;
		// Only a sweep that actually starts stamps the cadence: a no-op call while one runs must not eat it.
		this.#lastTaskSweepAt = this.#options.monoNow?.() ?? this.#clock.monoNow?.() ?? this.#clock.now();
		try {
			let again = 0;
			do {
				this.#taskSweepAgain = false;
				const due = new Set(this.#taskSweepDue);
				this.#taskSweepDue.clear();
				await this.#taskSweeper
					.sweep(due)
					.catch((error: unknown) => this.#log.error("task_sweep_failed", { tasks: due.size, ...errorFields(error) }));
				again += 1;
			} while (this.#taskSweepAgain && !this.#stopped && again <= TASK_SWEEP_AGAIN_MAX);
		} finally {
			this.#taskSweeping = false;
		}
	}

	/** A check job of `taskId` ended: sweep now, or right after the sweep in flight; the next cadence is not waited for. */
	#requestTaskSweep(taskId: string): void {
		this.#taskSweepDue.add(taskId);
		if (this.#taskSweeping) this.#taskSweepAgain = true;
		else void this.sweepTasks();
	}

	/** The cheap counts the hourly `service_alive` log line carries. */
	aliveFields(): Record<string, number> {
		return {
			origins: this.#store?.distinctInboundOrigins().length ?? 0,
			busy: this.#router?.busyOrigins().length ?? 0,
			pending: this.#store?.countInboundByState()?.pending ?? 0,
			dispatched: this.#store?.countInboundByState()?.dispatched ?? 0,
		};
	}

	/** Unfinished work a restart drain waits for (a running skill review counts as a turn). */
	drainCounts(): DrainCounts {
		return {
			turns: (this.#router?.busyTurns() ?? 0) + (this.#review.reviewing ? 1 : 0),
			hostTools: this.#router?.hostToolsRunning() ?? 0,
			approvals: this.#broker?.pendingCount ?? 0,
		};
	}

	/** `jabbu-pocket drain`: hold new turns, steers, monitor fires and skill reviews back so a restart cuts nothing (inbound stays `pending`; memory only, the restart ends it, ending it early dispatches what waited). */
	setDraining(on: boolean): void {
		if (this.#router === undefined || this.#router.draining === on) return;
		this.#router.draining = on;
		this.#drainDeferNoticed.clear();
		this.#log.info(on ? "drain_started" : "drain_cancelled", { ...this.drainCounts() });
		if (on) this.#announceDrain();
		else this.#announceMarker("cancelled");
		if (!on) this.#broker?.settleCutWaits();
		for (const originKey of new Set(this.store.listInbound({ state: "pending" }).map((row) => row.originKey)))
			dispatchPending(this.#ctx, originKey);
	}

	/** `apply` past its drain cut, before its restart: every dispatched turn's op_ref (with its origin's pending approval summary) goes to `<home>/restart-cut.json` for the next process, then the cards go; ok once the file is durable. */
	async drainCut(
		applyStamp: string,
	): Promise<{ ok: true; opRefs: number; approvals: number } | { ok: false; error: string }> {
		const store = this.#store;
		const broker = this.#broker;
		if (this.#router?.draining !== true || store === undefined || broker === undefined)
			return { ok: false, error: "not draining" };
		const approvals = new Map<string, string>();
		for (const request of broker.pendingRequests())
			if (request.originKey !== undefined && !approvals.has(request.originKey))
				approvals.set(request.originKey, request.summary);
		const opRefs: RestartCutEntry[] = [];
		const seen = new Set<string>();
		for (const row of store.listInbound({ state: "dispatched" })) {
			// A command op (lane landing, task bookkeeping, `/compact`) is not an omp turn to resume.
			if (row.opRef === null || COMMAND_OP_REF.test(row.opRef) || seen.has(row.opRef)) continue;
			seen.add(row.opRef);
			const approval = approvals.get(row.originKey);
			opRefs.push({ originKey: row.originKey, opRef: row.opRef, ...(approval === undefined ? {} : { approval }) });
		}
		try {
			writeRestartCut(this.#options.config.homeDir, { at: this.#clock.now(), applyStamp, opRefs });
		} catch (error) {
			this.#log.warn("drain_cut_failed", { apply: applyStamp, error: String(error) });
			return { ok: false, error: String(error) };
		}
		const cancelled = await broker.cancelForRestart();
		this.#ctx.lastDrainCut = { applyStamp, opRefs: opRefs.length, approvals: cancelled };
		this.#log.info("drain_cut", { apply: applyStamp, op_refs: opRefs.length, approvals_cancelled: cancelled });
		return { ok: true, opRefs: opRefs.length, approvals: cancelled };
	}

	/** `jabbu-pocket reload` / SIGHUP: re-reads config.json and applies the live fields (see `LIVE_FIELDS`); restart-bound fields are reported, not applied. An unreadable or invalid file keeps the running config untouched. */
	reloadConfig(trigger: "ipc" | "sighup" | "watch"): ReloadResult {
		const current = this.#options.config;
		const text = readConfigText(current.homeDir);
		let plan: ReloadPlan;
		try {
			const fresh = loadConfig(current.homeDir, { checkTokens: false, bootChecks: false });
			plan = planReload(current, fresh);
			// `warnings` is no reload field: carry the new file's own, so a typo'd key is flagged on reload as at boot.
			if (fresh.warnings === undefined) delete plan.next.warnings;
			else plan.next.warnings = fresh.warnings;
			for (const w of fresh.warnings ?? []) this.#log.warn("config_warning", { ...w, trigger });
			this.#options.config = plan.next;
			const discord = plan.next.channels.discord;
			// `channels` stays restart-bound apart from Discord's live policy keys, so these still carry the started values.
			step("logChannelId", () => this.#store?.setLogChannel({ discord: discord?.logChannelId }));
			step("alertChannelId", () => this.#store?.setAlertChannel({ discord: discord?.alertChannelId }));
			if (plan.changed.includes("peerSilenceAlert"))
				step("peerSilenceAlert", () => this.#store?.setPeerCallPolicy(peerCallPolicyOf(plan.next)));
			if (plan.changed.includes("quotaGate")) step("quotaGate", () => this.#quota.maybePoll());
			step("escalationChannelId", () => this.#broker?.setEscalationChannel({ discord: discord?.escalationChannelId }));
			// The reload-carried Discord policy: `channels.discord`'s connection keys plus the top-level peer hop cap.
			step("channels.discord", () => this.#adapters.get("discord")?.setChannelPolicy(discordPolicyOf(plan.next)));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const partial = this.#options.config !== current;
			if (partial) this.#log.warn("config_reload_partial", { trigger, field: currentReloadStep.field, error: message });
			else this.#log.warn("config_reload_failed", { trigger, error: message });
			return partial ? { ok: false, error: message, partial: true } : { ok: false, error: message };
		}
		const changed = plan.changed.join(",") || "-";
		const restartFields = plan.restartRequired.join(",");
		const cli = plan.cli.join(",") || "-";
		this.#log.info("config_reloaded", { trigger, changed, restart_required: restartFields || "-", cli });
		// A reload that turns the wiki notes on backfills like the boot does: tasks closed while they were off.
		if (plan.changed.includes("wikiNotes") && plan.next.wikiNotes !== undefined) void this.#wikiNotes?.backfillTasks();
		// Only a file the running daemon fully applies is a rollback target: restart-bound fields were never booted on.
		if (restartFields !== "")
			this.#log.info("last_good_config_skipped", { reason: "restart_required", fields: restartFields });
		else if (text === undefined || readConfigText(current.homeDir) !== text)
			this.#log.warn("last_good_config_skipped", { reason: "config_changed_during_reload" });
		else recordLastGoodConfig(current.homeDir, (error) => this.#log.warn("last_good_config_failed", { error }), text);
		const warnings = plan.next.warnings ?? [];
		return { ok: true, changed: plan.changed, restartRequired: plan.restartRequired, cli: plan.cli, warnings };
	}

	/** Drain start: tell the active conversations a restart is coming and remember them for the "back" notice. */
	#announceDrain(): void {
		const { config } = this.#options;
		const router = this.#router;
		const store = this.#store;
		if (config.restartNotice === false || router === undefined || store === undefined) return;
		const now = this.#clock.now();
		const threads = pickRestartThreads(
			router.busyOrigins().map((originKey) => router.mailbox(originKey).state.threadRef),
			store.recentConversations(now - RESTART_NOTICE_ACTIVE_MS, RESTART_NOTICE_MAX).map((c) => c.threadRef),
		);
		if (threads.length === 0) return;
		try {
			writeRestartMarker(config.homeDir, { at: now, threads });
		} catch (error) {
			this.#log.warn("restart_notice_marker_failed", { error: String(error) });
		}
		this.#log.info("restart_notice", { kind: "draining", threads: threads.length });
		postThreadNotices(this.#ctx, threads, RESTART_NOTICE_TEXT.draining);
	}

	/** Consumes the drain marker: "back" at the next start (a marker older than {@link RESTART_NOTICE_STALE_MS} is an unrelated leftover and is dropped silently), "cancelled" when the drain ends without a restart. */
	#announceMarker(kind: "back" | "cancelled"): void {
		const { config } = this.#options;
		const marker = takeRestartMarker(config.homeDir, (reason) =>
			this.#log.info("restart_notice_dropped", { kind, reason }),
		);
		if (marker === undefined) return;
		const age = this.#clock.now() - marker.at;
		if (config.restartNotice === false || age > RESTART_NOTICE_STALE_MS) {
			this.#log.info("restart_notice_dropped", { kind, age_ms: age });
			return;
		}
		this.#log.info("restart_notice", { kind, threads: marker.threads.length });
		postThreadNotices(this.#ctx, marker.threads, RESTART_NOTICE_TEXT[kind]);
	}

	/** `!status` / `/status-jabbu`: the asking conversation's context line, then the daemon-wide status text. */
	async #statusText(originKey: string): Promise<string> {
		let state: Parameters<typeof renderContextLine>[0];
		try {
			state = (await this.#router?.driverState(originKey)) ?? "idle";
		} catch (error) {
			this.#log.warn("status_context_failed", { origin: originKey, error: String(error) });
			state = "unknown";
		}
		return `${renderContextLine(state)}\n${renderStatusText(this.status())}`;
	}

	status(): StatusReport {
		const router = this.#router;
		const report = buildStatus(
			this.store,
			this.#options.ompVersion,
			this.#options.config.timezone,
			(originKey) => {
				const state = router?.mailbox(originKey).state;
				return { ompPid: state?.ompPid ?? null, busy: state?.busy ?? false };
			},
			// The gate sweep's last judgement while it is fresh (`GateSummaryCache`): a status poll must not re-collect.
			this.#gateCache.open(this.#clock.now()),
			packageVersion(),
			this.#loadedHead,
		);
		const withFreeze: StatusReport = {
			...report,
			phase: this.#phase,
			...frozenField(this.#options.config.homeDir),
			log: logHealth(this.#options.config.homeDir),
		};
		withFreeze.slo = readSlo(this.#options.config.homeDir, this.#clock.now());
		withFreeze.hostSessions = hostSessionsInfo(gateOptionsFromConfig(this.#options.config).hostSessionCeiling);
		this.#featureHealth.attachReadiness(withFreeze, this.#clock.now());
		const concurrency = this.#concurrency.snapshot();
		if (Object.keys(concurrency).length > 0) withFreeze.providerConcurrency = concurrency;
		const agyAccounts = this.#options.agyStatus?.();
		if (agyAccounts !== undefined) withFreeze.agyAccounts = agyAccounts;
		if (this.#detachedAdapters.size > 0) withFreeze.detachedAdapters = toDetachedAdapters(this.#detachedAdapters);
		return router?.draining ? { ...withFreeze, drain: this.drainCounts() } : withFreeze;
	}

	/** `jabbu-pocket inject`: the bot posts a `🧪 inject <nonce>` root message in the conversation and feeds the owner message through that platform adapter's own path (same normalizeInbound, same fencing of `quoted`), threaded under that root (with `thread`: a reply in that existing thread, and the owner message a reply of it). */
	async inject(request: InjectRequest): Promise<InjectResult> {
		if (this.#adapters.size === 0) throw new Error("daemon not started");
		if (request.asOwner !== true) throw new Error("inject requires --as-owner");
		const ref = parseChatOrigin(request.origin);
		if (ref === undefined || ref.platform !== "discord" || ref.threadId !== undefined)
			throw new Error(`inject origin must be discord/dm/<id> or discord/ch/<id>: ${request.origin}`);
		if (!this.#adapters.has(ref.platform)) throw new Error(`${ref.platform} is not configured`);
		const channel = ref.conversationId;
		if (request.thread !== undefined && !/^\d{17,20}$/.test(request.thread))
			throw new Error(`inject thread is not a message id: ${request.thread}`);
		refuseLongAutoFollowup(this.#ctx, request);
		const nonce = randomBytes(6).toString("hex");
		const preview = injectPreview(request.text);
		const { outcome, markerTs } = await ingestOwnerText(
			this.#ctx,
			{ channel, threadTs: request.thread, kind: ref.kind, injected: true },
			request.text,
			preview === ""
				? `🧪 inject ${nonce}`
				: `🧪 inject ${nonce}\n> ${ref.platform === "discord" ? escapeDiscordMarkdown(preview) : escapeMrkdwn(preview)}`,
			request.quoted === undefined ? undefined : [request.quoted],
		);
		// The marker stays up either way, so the owner sees what was tried.
		if (outcome === "card_rejected")
			throw new Error("inject_rejected: approval/choice card threads take only the owner's own reply");
		if (outcome === "dropped") throw new Error("inject_rejected: message was not accepted");
		return { nonce, threadRef: threadRefOf(channel, request.thread ?? markerTs) };
	}

	/** IPC `notify` (`apply --report-plain`): see `recordReportNotice`. */
	notify(request: NotifyRequest): ReturnType<typeof recordReportNotice> {
		return recordReportNotice(this.#ctx, request);
	}

	/** Whether a task's repository (a task on a host: its local clone) is one of `repos` (the same git common directory). */
	repoMatches(row: TaskRow, repos: readonly string[]): Promise<boolean> {
		return repoMatchesTask(this.#options.config, row, repos);
	}

	quotaIdle(): Promise<void> {
		return this.#quota.idle();
	}

	/** SIGTERM path: stop intake, drain bounded turns, wait for background sweeps/panel, stop children, and close store. */
	async stop(): Promise<void> {
		if (this.#stopPromise === undefined) {
			this.#stopped = true;
			this.#review.stop();
			this.#council.stop();
			this.#router?.stopDispatching();
			// Stop monitors before any await so an in-flight sweep cannot start a new cron command.
			this.#monitors?.stop();
			this.#stopPromise = this.#shutdown();
		}
		return this.#stopPromise;
	}

	async #shutdown(): Promise<void> {
		this.#bootBackupWorker?.terminate(); // a stop requested mid-backup ends the worker, so `start()` resumes
		clearInterval(this.#timer);
		// Drain in-flight away digest before adapters stop so posting and cursor restore still run.
		await this.#boundedIdle(this.#inbound.idle(), "stop_away_timeout");
		await this.#ipc?.stop();
		this.#lanes?.stop();
		this.#landing.stop();
		await this.#taskGates?.stop();
		await Promise.all([this.#checkRunner?.stop(), this.#remoteCheckRunner?.stop()]);
		this.#heartbeat?.slo?.close();
		this.#heartbeat?.stop();
		this.#heartbeat = undefined;
		installProcessAudit(undefined);
		for (const adapter of this.#adapters.values()) await adapter.stop();
		await this.#pumping;
		await this.#boundedIdle(this.#sweeping, "stop_sweep_timeout");
		await this.#boundedIdle(Promise.allSettled(this.#bgSweeps.values()), "stop_sweep_timeout");
		await this.#monitors?.idle();
		await this.#drainRunningTurns();
		// Bounded: `stop()`'s fence starts nothing new; this waits out an in-flight review (a candidate pass, writes done).
		await this.#boundedIdle(this.#review.idle(), "stop_review_timeout");
		await this.#morningBrief.idle();
		await this.#quota.idle();
		await this.#router?.close();
		this.#store?.close();
		this.#log.info("daemon_stop", { boot: this.#options.bootId });
	}

	/** Runs `work` under the stop-drain bound; a bound expiry warns `event` instead of hanging the stop. */
	async #boundedIdle(work: Promise<unknown>, event: string): Promise<void> {
		const boundMs = this.#options.stopDrainMs ?? STOP_DRAIN_MS;
		// A 0 bound waits for nothing (the review/drain pattern); otherwise the race warns instead of hanging the stop.
		const done = boundMs <= 0 || (await Promise.race([work.then(() => true), Bun.sleep(boundMs).then(() => false)]));
		if (!done) this.#log.warn(event, { boundMs });
	}

	/** The bounded wait between intake stop and child stop; a no-op when nothing runs or the bound is 0. */
	async #drainRunningTurns(): Promise<void> {
		const boundMs = this.#options.stopDrainMs ?? STOP_DRAIN_MS;
		if (this.#router === undefined || boundMs <= 0) return;
		const busy = this.#router.busyOrigins();
		if (busy.length === 0) return;
		const startedAt = this.#clock.now();
		const stillBusy = await this.#router.drainRunning(boundMs);
		if (stillBusy.length > 0) this.#log.warn("stop_drain_timeout", { origins: stillBusy, boundMs });
		else this.#log.info("stop_drained", { origins: busy, drainMs: this.#clock.now() - startedAt });
	}
}
