import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ChannelAdapter } from "../channel/adapter";
import { ChannelRegistry } from "../channel/registry";
import { errorFields, errorText, escapeMrkdwn, oneLine } from "../channel/text";
import { primaryOwnerUserId } from "../config";
import { idleKeepOptions } from "../core/idle-keep";
import { coldResumeTokens, formatColdResumeNotice, formatLargeLaneSessionNotice } from "../core/mailbox-cold-resume";
import type { ThreadSource } from "../core/mailbox-thread-context";
import type { DriverStartOptions } from "../core/mailbox-types";
import { threadRefOf } from "../core/normalize";
import { OriginRouter } from "../core/origin";
import { type ChatPlatform, parseChatOrigin, REMOVED_PLATFORM_PREFIXES } from "../core/origin-key";
import { isLaneOrigin } from "../core/origin-prefixes";
import { COMMAND_OP_REF, type MailboxClock } from "../core/types";
import { discordSentAt } from "../discord/backfill";
import { escapeDiscordMarkdown } from "../discord/format";
import { createDispatchAudit, installProcessAudit } from "../dispatch/audit";
import type { CouncilService } from "../dispatch/council-run";
import type { RepairService } from "../dispatch/repair";
import type { LaneManager } from "../lanes/manager";
import { pidAlive } from "../lock";
import type { Logger } from "../log";
import { turnWarningNotice } from "../monitors/monitor-warning";
import { refreshReply } from "../monitors/refresh-button";
import { MonitorScheduler } from "../monitors/scheduler";
import { latestRotationContext } from "../omp/agy-quota";
import type { OmpDialogAnswerer, OmpSessionDriver } from "../omp/driver";
import { applyPathEnv, isExecutableFile, readConfigText, recordLastGoodConfig, spawnRunner } from "../ops/apply";
import { createFreezeProbe, type FreezeState } from "../ops/freeze";
import { gateOptionsFromConfig } from "../ops/gates";
import { DEFAULT_SWEEP_MS, EVENT_LOOP_WARN_MS, SweepHeartbeatWriter } from "../ops/heartbeat";
import { cachedLogHealth } from "../ops/log-health";
import { type RestartCutEntry, writeRestartCut } from "../ops/recovery-restart-cut";
import { tryCreateSloRecorder } from "../ops/slo-recorder";
import { buildStatus, frozenField, readSloQuietly, type StatusReport } from "../ops/status";
import { redact } from "../redact";
import { ApprovalBroker } from "../safety/approval";
import type { HostToolDef } from "../safety/host-tools";
import type { FloorsSurface } from "../safety/prompt";
import type { Store } from "../store/db";
import { retainedTaskRows } from "../store/retained-task-rows";
import { formatCacheMissNotice, formatColdCacheNotice } from "../turn/cache-monitor";
import { hostSessionsInfo } from "../turn/host-sessions";
import type * as WikiNotesModule from "../wiki/notes";
import type { WikiNotes } from "../wiki/notes";
import { type AdapterLoss, lossOfAdapter, stampDiscordState, toDetachedAdapters } from "./adapter-loss";
import { ConfigStatusTracker, type ReloadTrigger, runConfigReload } from "./config-status";
import { BootBackupStep } from "./daemon-boot-backup";
import { DIALOG_AMBIGUOUS_NOTICE, STOP_DRAIN_MS, WIKI_FLUSH_MS } from "./daemon-constants";
import { adapterOfThread, type DaemonContext, dispatchPending, postThreadNotices } from "./daemon-context";
import { deliverySources } from "./daemon-delivery-sources";
import type * as DaemonExperimentsSweepModule from "./daemon-experiments-sweep";
import { closeThreadFollowups } from "./daemon-followups";
import { answerDialogsFor, cwdFor, floorsSurfaceFor, hostToolsFor, peerTouched } from "./daemon-host-tools";
import { injectPreview } from "./daemon-inject";
import { handleIpc } from "./daemon-ipc";
import { LazyLaneRuntime } from "./daemon-lane-lazy";
import { createLaneManager } from "./daemon-lanes";
import { DaemonMediaSweep } from "./daemon-media-sweep";
import type * as DaemonMorningBriefModule from "./daemon-morning-brief";
import { type NotifyRequest, recordReportNotice, sweepFollowups } from "./daemon-notify";
import { seedEstablishedOnboarding } from "./daemon-onboarding";
import { DaemonOrphanSweep } from "./daemon-orphan-sweep";
import { ingestOwnerText } from "./daemon-owner-ingest";
import { escalateTurnFailures, notifyProviderLimit, notifyStall, postOwnerText } from "./daemon-owner-post";
import { PresetReload } from "./daemon-preset-reload";
import { sweepPromises } from "./daemon-promises";
import { DaemonQuotaGate } from "./daemon-quota";
import { DaemonReleaseNotice, handleReleaseUpdateClick } from "./daemon-release-notice";
import { watchRepeatedFailures } from "./daemon-repeated-failures";
import type * as DaemonReviewModule from "./daemon-review";
import type { SecretService } from "./daemon-secret";
import { DaemonInbound } from "./daemon-sink";
import { DaemonStore, peerCallPolicyOf } from "./daemon-store";
import { GateSweep, PendingDispatchSweep } from "./daemon-sweeps";
import { DaemonThreadArchiveSweep } from "./daemon-thread-archive-sweep";
import { handleTurnSettled } from "./daemon-turn-settled";
import type { DaemonOptions, InjectRequest, InjectResult } from "./daemon-types";
import { sweepDeliveries } from "./delivery-sweep";
import { FeatureHealth } from "./feature-health";
import { gateSummaryCacheFor } from "./gate-summary-cache";
import { type HostMcpServer, startHostMcpServer } from "./host-mcp-server";
import { type IpcServer, startIpcServer } from "./ipc";
import { formatSessionMismatchNotice } from "./notices";
import { NamespacedDriver } from "./opref";
import { checkoutHead, packageVersion } from "./package-version";
import { recoverDispatched } from "./recovery";
import type { ReloadResult } from "./reload";
import { discardRemovedPlatformRows } from "./removed-platform";
import { RestartLauncher } from "./restart";
import { announceRestartMarker } from "./restart-announce";
import {
	pickRestartThreads,
	RESTART_NOTICE_ACTIVE_MS,
	RESTART_NOTICE_MAX,
	RESTART_NOTICE_TEXT,
	writeRestartMarker,
} from "./restart-notice";
import { runtimeHasHostTools } from "./runtime";
import { daemonSessionLeaseChecker } from "./session-lease-check";
import { renderContextLine, renderStatusText } from "./status-render";
import { type PendingTeardown, TeardownTracker } from "./teardown";

type AdapterDropEvent = "adapter_start_failed" | "adapter_detached";
/** Wires store, origin router, channel adapters, unix socket and timers; owns recovery on start and graceful stop. */
export class Daemon {
	readonly #options: DaemonOptions;
	readonly #clock: MailboxClock;
	readonly #clockFormat: Intl.DateTimeFormat; // `HH:MM` in the bot's zone (config.timezone), for a card's result line
	readonly #log: Logger;
	readonly #incarnation = randomUUID().slice(0, 8); // unique per Daemon; `bootId` repeats across daemon restarts
	#driverCount = 0;
	#store: DaemonStore | undefined;
	#router: OriginRouter | undefined;
	#monitors: MonitorScheduler | undefined;
	readonly #adapters = new Map<ChatPlatform, ChannelAdapter>(); // one adapter per bound platform, built at start
	readonly #detachedAdapters = new Map<string, AdapterLoss>(); // tombstones of dropped adapters, kept for status/heartbeat/doctor
	#ipc: IpcServer | undefined;
	#hostMcp: HostMcpServer | undefined;
	#timer: NodeJS.Timeout | undefined;
	#laneRuntime: LazyLaneRuntime | undefined; // lanes 경계(랜더·리뷰어): 첫 사용에 만든다
	#wikiNotes: WikiNotes | undefined;
	#lastWikiFlushAt = -Infinity; // never run in this process: overdue at boot (mono stamp, r50 F4)
	readonly #drainDeferNoticed = new Set<string>(); // threads told "재시작 뒤에 처리" for a message held by the current drain: once each
	/** Background lane tick / mailbox idle sweep in flight: the shutdown awaits them, and the sweep never overlaps them. */
	readonly #bgSweeps = new Map<"lane" | "idle" | "approval", Promise<unknown>>();
	#peerSilenceArmed = false; // the silence sweep waits until startup recovery fed in missed posts
	#pumping: Promise<void> = Promise.resolve();
	#sweeping: Promise<void> = Promise.resolve(); // shutdown waits on it; no step starts after the idle-waits
	#sweepingNow = false; // a tick that finds a sweep running is shed, never queued
	#stopped = false;
	#stopPromise: Promise<void> | undefined; // the in-flight shutdown; a re-entering stop() awaits it instead of returning
	readonly #teardown: TeardownTracker;
	#heartbeat: SweepHeartbeatWriter | undefined;
	#bootBackup: BootBackupStep | undefined;
	#phase: NonNullable<StatusReport["phase"]> = "starting";
	readonly #configStatus = new ConfigStatusTracker(); // 적용 config 본문·리로드 오류·보류 키: status가 보고한다
	readonly #loadedHead = checkoutHead(); // the HEAD this process loaded: `status` reports it to spot a stale daemon
	readonly #frozen: () => FreezeState | undefined; // `<home>/FROZEN`, re-read within seconds; autonomous paths read it
	#broker: ApprovalBroker | undefined;
	#lanesValue: LaneManager | undefined;
	#laneFactory: (() => LaneManager) | undefined;
	/** The lane manager, built on the first read: a home that runs no lanes never loads its module graph. */
	get #lanes(): LaneManager | undefined {
		if (this.#lanesValue === undefined) this.#lanesValue = this.#laneFactory?.();
		return this.#lanesValue;
	}
	/** The lanes boundary; only `start()` stores it, so a read before start is a wiring bug. */
	get #runtime(): LazyLaneRuntime {
		if (this.#laneRuntime === undefined) throw new Error("daemon not started");
		return this.#laneRuntime;
	}
	readonly #channels: ChannelRegistry; // outbound core posts (cards, lanes, uploads), redacted on the way
	readonly #ctx: DaemonContext; // live view of this daemon's state read by the sibling daemon-*.ts parts
	readonly #inbound: DaemonInbound;
	#reviewValue: DaemonReviewModule.DaemonReviewSweep | undefined;
	/** 후보 장부·스킬 지도 모듈은 첫 스윕/종료 때 불러온다: 부팅 import 그래프에서 `review/*`를 뺀다. */
	get #review(): DaemonReviewModule.DaemonReviewSweep {
		if (this.#reviewValue === undefined) {
			const { DaemonReviewSweep } = require("./daemon-review") as typeof DaemonReviewModule;
			this.#reviewValue = new DaemonReviewSweep(this.#ctx);
		}
		return this.#reviewValue;
	}
	#council: CouncilService | undefined;
	#repair: RepairService | undefined;
	#secret: SecretService | undefined;
	readonly #gates: GateSweep;
	/** Open gates of the last gate evaluation, reused by `status` (`GateSummaryCache`); the sweep records every judgement. */
	readonly #gateCache = gateSummaryCacheFor(() => this.#ctx); // field initializers run before the ctor stores #ctx; read lazily
	readonly #featureHealth = new FeatureHealth({ ctx: () => this.#ctx, detached: () => this.#detachedAdapters });
	readonly #pending: PendingDispatchSweep;
	readonly #quota: DaemonQuotaGate;
	#morningBriefValue: DaemonMorningBriefModule.DaemonMorningBrief | undefined;
	/** 아침 요약 모듈은 첫 스윕/종료 때 불러온다. */
	get #morningBrief(): DaemonMorningBriefModule.DaemonMorningBrief {
		if (this.#morningBriefValue === undefined) {
			const { DaemonMorningBrief } = require("./daemon-morning-brief") as typeof DaemonMorningBriefModule;
			this.#morningBriefValue = new DaemonMorningBrief(this.#ctx);
		}
		return this.#morningBriefValue;
	}
	readonly #releaseNotice: DaemonReleaseNotice;
	readonly #media: DaemonMediaSweep;
	readonly #threadArchive: DaemonThreadArchiveSweep;
	#experimentsValue: DaemonExperimentsSweepModule.DaemonExperimentsSweep | undefined;
	/** 실험 회전 모듈은 첫 스윕 때 불러온다: 부팅 import 그래프에서 `review/experiments-rotate`를 뺀다. */
	get #experiments(): DaemonExperimentsSweepModule.DaemonExperimentsSweep {
		if (this.#experimentsValue === undefined) {
			const { DaemonExperimentsSweep } = require("./daemon-experiments-sweep") as typeof DaemonExperimentsSweepModule;
			this.#experimentsValue = new DaemonExperimentsSweep(this.#ctx);
		}
		return this.#experimentsValue;
	}
	readonly #orphans: DaemonOrphanSweep;
	readonly #presetReload: PresetReload;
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
			get lanesAvailable() {
				return daemon.#laneFactory !== undefined;
			},
			get broker() {
				return daemon.#broker;
			},
			get wikiNotes() {
				return daemon.#wikiNotes;
			},
			get hostMcp() {
				return daemon.#hostMcp;
			},
			requestIdleSweep: () => daemon.#startIdleSweep(),
			quotaRefusal: (model, originKey) => daemon.#quota.refusalFor(model, originKey),
			isQuotaHeld: (originKey) => daemon.#quota.holdReasonForOrigin(originKey) !== undefined,
			onQuotaHeldMessage: (originKey, threadRef) => daemon.#quota.noteHeldMessage(originKey, threadRef),
			onQuotaError: (info) => daemon.#quota.noteQuotaError(info),
		};
		this.#inbound = new DaemonInbound(this.#ctx);
		this.#gates = new GateSweep(this.#ctx);
		this.#pending = new PendingDispatchSweep(this.#ctx);
		this.#quota = new DaemonQuotaGate(this.#ctx);
		this.#releaseNotice = new DaemonReleaseNotice(this.#ctx, options.releaseCheck);
		this.#media = new DaemonMediaSweep(this.#ctx);
		this.#threadArchive = new DaemonThreadArchiveSweep(this.#ctx);
		this.#orphans = new DaemonOrphanSweep(this.#ctx);
		this.#presetReload = new PresetReload(this.#ctx);
		this.#options = options;
		this.#channels = new ChannelRegistry();
		for (const binding of options.channels) this.#channels.register(binding.port);
		this.#clock = options.clock ?? { now: () => Date.now() };
		this.#clockFormat = new Intl.DateTimeFormat("en-GB", {
			timeZone: options.config.timezone,
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		});
		this.#log = watchRepeatedFailures(this.#ctx, options.log);
		this.#frozen = createFreezeProbe(options.config.homeDir);
		this.#teardown = new TeardownTracker(options.monoNow);
	}
	/** In-flight shutdown steps and their elapsed monotonic time, oldest first. */
	pendingShutdown(): PendingTeardown[] {
		return this.#teardown.pending();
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
	get hostMcp(): HostMcpServer | undefined {
		return this.#hostMcp;
	}
	answerDialogsFor(originKey: string): OmpDialogAnswerer | undefined {
		return answerDialogsFor(this.#ctx, originKey, () => this.pump());
	}
	cwdFor(originKey: string): string {
		return cwdFor(this.#ctx, originKey);
	}
	rotationContextFor(originKey: string): string | null {
		return latestRotationContext(this.#store, originKey, this.#log);
	}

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

	#makeDriver(originKey: string, sessionDir: string, options?: DriverStartOptions): OmpSessionDriver {
		this.#driverCount += 1;
		return new NamespacedDriver(
			this.#options.driverFactory(originKey, sessionDir, options),
			`${this.#incarnation}-${this.#driverCount}`,
		);
	}

	async start(): Promise<void> {
		if (this.#stopped) throw new Error("daemon stopped before start");
		const config = this.#options.config;
		// The text this boot runs on: recorded as last-good at ready only if nobody edited the file meanwhile.
		const bootConfigText =
			"bootConfigText" in this.#options ? this.#options.bootConfigText : readConfigText(config.homeDir);
		this.#configStatus.applyBoot(bootConfigText);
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
		let wikiNotesValue: WikiNotes | undefined;
		const wikiNotes = new Proxy({} as WikiNotes, {
			get: (_target, prop) => {
				if (wikiNotesValue === undefined) {
					const { WikiNotes: WikiNotesClass } = require("../wiki/notes") as typeof WikiNotesModule;
					wikiNotesValue = new WikiNotesClass({
						config: () => this.#options.config.wikiNotes,
						store,
						log,
						clock: this.#clock,
					});
				}
				const value = Reflect.get(wikiNotesValue, prop);
				return typeof value === "function" ? value.bind(wikiNotesValue) : value;
			},
		});
		this.#wikiNotes = wikiNotes;
		const approvalMs = this.#options.approvalTimeoutMs ?? (config.approvalTimeoutMinutes ?? 0) * 60_000;
		this.#broker = new ApprovalBroker({
			channels: this.#channels,
			ownerUserId: primaryOwnerUserId(config.channels),
			platformOwners: {
				...(config.channels.discord === undefined ? {} : { discord: config.channels.discord.ownerUserId }),
			},
			escalationChannel: { discord: config.channels.discord?.escalationChannelId },
			log,
			store,
			clock: this.#clock,
			timezone: config.timezone,
			onOwnerAnswered: ({ originKey, threadRef: ref }) =>
				this.#router?.mailbox(originKey).state.busy && adapterOfThread(this.#ctx, ref)?.resumeTyping?.(ref),
			...(approvalMs > 0 ? { timeoutMs: approvalMs } : {}),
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
		const checkSessionLease = daemonSessionLeaseChecker(store, () => this.#options.config, log);
		const isAllowedPeer = (peerUserId: string): boolean =>
			this.#options.config.channels.discord?.peerBots?.some((peer) => peer.userId === peerUserId) === true;
		// Rule (2): settle dispatched rows of the dead process before any new child is started.
		const recovered = await recoverDispatched({
			store,
			log,
			checkSessionLease,
			isAllowedPeer,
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
		});
		const { answered, interrupted, continued, unknown = 0 } = recovered;
		log.info("recovery_done", { answered, interrupted, continued, unknown });
		// Rows of the removed TASK feature stay in an old database untouched; say so once (never blocks boot).
		const retained = retainedTaskRows(join(config.homeDir, "jabbu.db"));
		if (retained !== undefined && (retained.tasks > 0 || retained.queued > 0))
			log.warn("task_rows_retained", { ...retained, note: "TASK 기능이 제거됨, 행은 보존" });
		if (this.#stopped) throw new Error("daemon stopped before start");

		const sessionsRoot = join(config.homeDir, "sessions");
		mkdirSync(sessionsRoot, { recursive: true, mode: 0o700 });
		const restart = new RestartLauncher({
			homeDir: config.homeDir,
			// The checkout holding this file (src/daemon/daemon.ts → repo root): the one the daemon runs and apply loads.
			repoDir: resolve(import.meta.dir, "..", ".."),
			pathEnv: applyPathEnv(process.env),
			...(process.env.JABBU_HOME === undefined ? {} : { homeEnv: config.homeDir }), // as `apply --detach`: the unit gets it
			run: spawnRunner,
			isAlive: this.#options.pidAlive ?? pidAlive,
			isExecutable: isExecutableFile,
			now: () => this.#clock.now(),
			turnsRunning: () => (this.#router?.busyTurns() ?? 0) > 0,
			log,
			...this.#options.restart,
		});
		const hasHostTools = (): boolean => runtimeHasHostTools(this.#options.config.agent, this.#hostMcp !== undefined);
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
			// Read on every turn: a reload replaces this.#options.config, a captured local config would not follow it.
			recallEnabled: () => this.#options.config.recallEnabled !== false,
			// Matches bot-driver.ts (runtimeHasHostTools): capabilities + live HostMcpServer.
			hostTools: hasHostTools,
			checkSessionLease,
			isAllowedPeer,
			presets: () => this.#options.config.presets,
			onPresetApplied: () => this.#presetReload.recheck(),
			// Only where the board tools are (`#hostToolSet`): a host-tool-capable child of a lane or a peer-bot-free Discord conversation.
			boardNotice: (originKey) =>
				!hasHostTools() || this.peerTouched(originKey)
					? undefined
					: require("../lanes/board-notice").boardNoticeFor(store, originKey),
			costCap: () => this.#options.config.costCap,
			restartProvider: (originKey, threadRef) => restart.request(originKey, threadRef, "restart"),
			councilProvider: (o, t, q) => {
				if (!this.#council) this.#council = require("./daemon-council").createCouncilService(this.#ctx);
				return (this.#council as CouncilService).request(o, t, q);
			},
			repairProvider: (o, t, f, r) => {
				const st = () => renderStatusText(this.status());
				if (!this.#repair) this.#repair = require("./daemon-repair").createRepairService(this.#ctx, st);
				return (this.#repair as RepairService).request(o, t, f, r);
			},
			secretProvider: (o, t, a) => {
				if (!this.#secret) this.#secret = require("./daemon-secret").createSecretService(this.#ctx);
				return (this.#secret as SecretService).request(o, t, a);
			},
			// Discord channels only (DMs, lanes and monitors have no cached place): the port's cache, no call.
			conversationContext: (originKey) => {
				const ref = parseChatOrigin(originKey);
				if (ref?.platform !== "discord" || ref.kind !== "ch") return undefined;
				return this.#options.channels
					.find((binding) => binding.port.platform === "discord")
					?.port.conversationContext?.(ref.conversationId, ref.threadId);
			},
			threadSource: this.#threadSources(),
			idleStopMs: config.idleTimeoutMinutes === undefined ? undefined : config.idleTimeoutMinutes * 60_000,
			idleKeep: idleKeepOptions(
				config,
				gateOptionsFromConfig(config).hostSessionCeiling,
				this.#options.hostLoad,
				this.#options.standby,
			),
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
			onTurnStarted: ({ originKey, threadRef, rowId }) =>
				adapterOfThread(this.#ctx, threadRef)?.turnStarted?.(threadRef, originKey, rowId),
			onEscalate: (info) => escalateTurnFailures(this.#ctx, info),
			onProviderLimit: (info) => notifyProviderLimit(this.#ctx, info),
			onQuotaError: (info) => this.#quota.noteQuotaError(info),
			quotaHoldReason: (originKey) => this.#quota.holdReasonForOrigin(originKey),
			turnTimeouts: () => this.#options.config.turnTimeouts,
			onCacheMiss: (info) => postThreadNotices(this.#ctx, [info.threadRef], formatCacheMissNotice(info)),
			onColdCache: (info) => postThreadNotices(this.#ctx, [info.threadRef], formatColdCacheNotice(info)),
			coldResumeRotateTokens: () => coldResumeTokens(this.#options.config),
			onColdResumeRotated: (info) => postThreadNotices(this.#ctx, [info.threadRef], formatColdResumeNotice(info)),
			onLargeLaneSession: (info) => postThreadNotices(this.#ctx, [info.threadRef], formatLargeLaneSessionNotice(info)),
			onSessionMismatch: (info) => postThreadNotices(this.#ctx, [info.threadRef], formatSessionMismatchNotice(info)),
			onTurnWarning: (info) => {
				const text = turnWarningNotice(info, (id) => this.#store?.monitors.getMonitor(id)?.name);
				if (text !== undefined) postThreadNotices(this.#ctx, [info.threadRef], text);
			},
			// The registry row is the lane's only hold: a paused lane or one the core is rebasing (not-ff landing) dispatches nothing.
			isFrozen: () => this.#frozen() !== undefined,
			isHeld: (originKey) =>
				isLaneOrigin(originKey) &&
				(this.#store?.getLaneByOrigin(originKey)?.status === "paused" ||
					this.#lanes?.isCoreRebasing(originKey) === true),
			isAttached: (originKey) =>
				isLaneOrigin(originKey) && this.#store?.getLaneByOrigin(originKey)?.meta.attach !== undefined,
			onHeldWork: (info) => (isLaneOrigin(info.originKey) ? this.#lanes?.onHeldWork(info.originKey) : undefined),
			// A new lane session starts with its acceptance criteria as omp todos.
			initialTodos: (originKey) => (isLaneOrigin(originKey) ? this.#lanes?.initialTodos(originKey) : undefined),
			launchRefusal: (originKey, driver) =>
				isLaneOrigin(originKey) ? this.#lanes?.launchRefusal(originKey, driver) : undefined,
			onLaunchRefused: (originKey, reason) => this.#lanes?.failLaunch(originKey, reason) ?? Promise.resolve(),
			onTurnSettled: (info) => {
				handleTurnSettled(this.#ctx, info);
				this.#presetReload.recheck();
			},
			onDispatchFailed: (i) => this.#runtime.handleWorktreeMissing(i),
			onConversationReset: ({ threadRef, receivedAt }) => {
				try {
					closeThreadFollowups(this.#ctx, threadRef, "reset", receivedAt);
				} catch (error) {
					log.error("conversation_reset_close_failed", { thread: threadRef, ...errorFields(error) });
				}
			},
			onStallEscalate: (info) => notifyStall(this.#ctx, info),
			dialogs: {
				open: (originKey, opRef) => this.#approval.openDialogs(originKey, opRef),
				answer: (originKey, text, opRef) => this.#approval.answerDialog(originKey, text, opRef),
				withdraw: (originKey, opRef, reason) => this.#approval.withdrawForTurn(originKey, opRef, reason),
				ambiguous: (info) => postThreadNotices(this.#ctx, [info.threadRef], DIALOG_AMBIGUOUS_NOTICE),
			},
			driverFactory: (origin, dir, options) => {
				this.#presetReload.launched(origin);
				return this.#makeDriver(origin, dir, options);
			},
		});
		// The lanes boundary waits for its first use (`daemon-lane-lazy.ts`): boot's static imports leave `lanes/*` out.
		this.#laneRuntime = new LazyLaneRuntime(this.#ctx, {
			store,
			reviewerConfig: () => this.#options.config,
			laneReviewRun: this.#options.laneReviewRun,
			landLane: this.#options.landLane,
			log,
		});
		// The manager is built at the first lane use (`#lanes`): a home that runs none never pays for its module graph.
		this.#laneFactory = () =>
			createLaneManager(this.#ctx, {
				config,
				sessionsRoot,
				wikiNotes,
				lander: this.#runtime.lander,
				reviewer: this.#runtime.reviewer,
				quotaRefusal: (model, originKey) => this.#quota.refusalFor(model, originKey),
			});
		const monitors = new MonitorScheduler({
			store,
			router: this.#router,
			clock: this.#clock,
			log,
			scriptsRoot: join(config.homeDir, "scripts"),
			workspaceDir: config.workspaceDir,
			homeDir: config.homeDir,
			frozen: this.#frozen,
			draining: () => this.#router?.draining === true,
		});
		this.#monitors = monitors;
		monitors.start();

		const core = this.#inbound.coreSink({
			store,
			sessionsRoot,
			drainDeferNoticed: this.#drainDeferNoticed,
			pending: this.#pending,
			releaseUpdate: (click) =>
				handleReleaseUpdateClick(
					this.#ctx,
					(origin, threadRef, tag) =>
						restart.launch(origin, threadRef, "update", tag === undefined ? undefined : { tag }),
					click,
				),
			monitorRefresh: async (monitorId, replyEphemeral) => {
				const outcome = await monitors.refresh(monitorId);
				await replyEphemeral?.(refreshReply(outcome));
			},
			statusText: (originKey) => this.#statusText(originKey),
		});
		for (const binding of this.#options.channels) {
			const adapter = binding.createAdapter({
				core,
				deliveries: deliverySources(store, () => this.#options.config, crash)(binding.port.platform),
				clock: this.#clock,
				log,
				config,
				store,
				detach: (error) => void this.#dropAdapter(adapter, "adapter_detached", error),
			});
			this.#adapters.set(binding.port.platform, adapter);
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

		this.#ipc = startIpcServer(this.socketPath, (request) => handleIpc(this.#ctx, this, request));
		this.#hostMcp = startHostMcpServer(this.#log);
		this.#bootBackup = new BootBackupStep({
			config,
			now: () => this.#clock.now(),
			...(this.#options.bootBackup === undefined ? {} : { run: this.#options.bootBackup }),
			...(this.#options.bootBackupTarBin === undefined ? {} : { tarBin: this.#options.bootBackupTarBin }),
			log,
		});
		if (this.#bootBackup.start()) this.#phase = "boot_backup";
		if (await this.#bootBackup.done()) this.#phase = "starting";
		if (this.#stopped) throw new Error("daemon stopped before start");
		// Rule (1): rows still pending in the ledger are dispatched again (a frozen bot's mailboxes hold autonomous rows).
		this.#pending.noteFrozenHeld(store.listInbound({ state: "pending" }));
		for (const originKey of new Set(store.listInbound({ state: "pending" }).map((row) => row.originKey)))
			dispatchPending(this.#ctx, originKey);
		if (this.#stopped) throw new Error("daemon stopped before start");
		// "Back" only once the boot survived the stop check above; a failed start keeps the marker for the next boot.
		announceRestartMarker(this.#ctx, "back");
		this.#timer = setInterval(() => {
			// A slow sweep sheds the tick instead of queueing it: a queued sweep would re-run every step on stale state.
			if (this.#sweepingNow) return;
			this.#sweepingNow = true;
			this.#sweeping = this.sweep().finally(() => {
				this.#sweepingNow = false;
			});
		}, this.#options.sweepMs ?? DEFAULT_SWEEP_MS);
		this.#nudgePump();
		this.#beat(); // Proof of life from the very first moment: a fresh stamp means the sweep_stalled gate starts closed.
		this.#phase = "ready";
		log.info("daemon_ready", {
			socket: this.socketPath,
			driver: config.agent ?? "omp",
			discord: this.#adapters.has("discord") ? "on" : "off",
		});
		this.#options.standby?.prepare();
		this.#options.ompNotices?.ready((text) => postOwnerText(this.#ctx, "omp", text));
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
		const run = async (name: string, work: () => unknown) => {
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
				step = "monitor_tick";
				if (this.#router?.draining !== true) await this.#monitors?.tick();
			} catch (error) {
				this.#log.error("monitor_tick_failed", { ...errorFields(error) });
			}
			await run("followup_sweep", () => sweepFollowups(this.#ctx));
			await run("promise_sweep", () => sweepPromises(this.#ctx));
			await run("idle_sweep", () => this.#startIdleSweep());
			await run("preset_reload", () => this.#presetReload.recheck());
			await run("wiki_notes", () => this.#maybeFlushWikiNotes());
			await run("pending_sweep", () => this.#pending.sweep());
			await run("quota_poll", () => this.#quota.maybePoll());
			await run("morning_brief_tick", () => this.#morningBrief.maybeTick());
			await run("release_notice", () => this.#releaseNotice.maybeTick());
			await run("feature_health", () => this.#featureHealth.sweep());
			step = "gate_sweep";
			const evaluated = await this.#gates.sweep().catch((error: unknown) => {
				this.#log.error("gate_sweep_failed", { ...errorFields(error) });
				return undefined;
			});
			if (evaluated !== undefined) this.#gateCache.record(evaluated);
			step = "peer_silence";
			try {
				this.#sweepPeerSilence();
			} catch (error) {
				this.#log.warn("peer_silence_sweep_failed", { error: String(error) });
			}
			step = "approval_expire";
			const broker = this.#broker;
			if (broker !== undefined)
				this.#runBgSweep("approval", () => broker.expireStale(), "approval_expire_failed", "warn", true);
			await run("media_sweep", () => this.#media.maybeSweep());
			await run("thread_archive", () => this.#threadArchive.maybeSweep());
			await run("orphan_reap", () => this.#orphans.maybeSweep());
			await run("experiments_rotate", () => this.#experiments.maybeSweep());
			await run("review_sweep", () => this.#review.maybeSweep());
			await run("beat", () => this.#beat());
		} catch (error) {
			this.#featureHealth.recordFailure(step, error, this.#clock.now());
			this.#log.error("sweep_failed", { step, ...errorFields(error) });
		}
	}

	/** Run lane tick / idle sweep / approval expiry in the background without awaiting or overlapping them. */
	#runBgSweep(
		kind: "lane" | "idle" | "approval",
		work: () => Promise<unknown>,
		errEvent: string,
		level: "error" | "warn" = "error",
		deferred = false,
	): void {
		if (this.#bgSweeps.has(kind) || this.#stopped) return;
		const pending = deferred
			? (() => {
					const { promise, resolve } = Promise.withResolvers<void>();
					setImmediate(resolve);
					return promise.then(work);
				})()
			: work();
		const run = pending
			.catch((error: unknown) => {
				if (level === "warn") this.#log.warn(errEvent, { ...errorFields(error) });
				else this.#log.error(errEvent, { ...errorFields(error) });
			})
			.finally(() => this.#bgSweeps.delete(kind));
		this.#bgSweeps.set(kind, run);
	}

	#startLaneTick(): void {
		if (this.#lanesValue === undefined && this.#store === undefined) return;
		this.#runBgSweep(
			"lane",
			() => {
				// A built manager, or lanes a previous process left open: only then is there anything to tick (a home
				// that never ran a lane must not build the manager just for the tick).
				const lanes = this.#lanesValue ?? (this.#store?.countOpenLanes() ? this.#lanes : undefined);
				return lanes === undefined ? Promise.resolve() : lanes.tick();
			},
			"lane_tick_failed",
		);
	}
	#startIdleSweep(): void {
		const router = this.#router;
		if (router !== undefined) this.#runBgSweep("idle", () => router.sweepIdle(), "sweep_idle_failed");
	}

	#beat(): void {
		if (this.#heartbeat === undefined) return;
		try {
			const loopMs = this.#heartbeat.beat(
				this.#clock.now(),
				{
					discord: stampDiscordState(this.#adapters, this.#detachedAdapters),
					draining: this.#router?.draining === true,
				},
				this.#options.monoNow?.() ?? this.#clock.monoNow?.() ?? performance.now(),
			);
			if (loopMs > EVENT_LOOP_WARN_MS) this.#log.warn("event_loop_blocked", { loop_ms: loopMs });
		} catch (error) {
			this.#log.warn("heartbeat_failed", { error: String(error) });
		}
	}

	#sweepPeerSilence(): void {
		if (!this.#peerSilenceArmed) return;
		const alerts = this.#store?.alertSilentPeers() ?? 0;
		if (alerts !== 0) this.#log.info("peer_silence_alerted", { count: alerts });
		if (alerts !== 0) this.#nudgePump();
	}

	#maybeFlushWikiNotes(): void {
		const mono = this.#options.monoNow?.() ?? this.#clock.monoNow?.() ?? this.#clock.now();
		if (this.#wikiNotes === undefined || mono - this.#lastWikiFlushAt < WIKI_FLUSH_MS) return;
		this.#lastWikiFlushAt = mono;
		void this.#wikiNotes.flush();
	}

	/** The cheap counts the hourly `service_alive` log line carries. */
	aliveFields(): Record<string, number> {
		return {
			origins: this.#store?.listInboundOriginsWithEpoch().length ?? 0,
			busy: this.#router?.busyOrigins().length ?? 0,
			pending: this.#store?.countInboundByState()?.pending ?? 0,
			dispatched: this.#store?.countInboundByState()?.dispatched ?? 0,
		};
	}

	/** Unfinished work a restart drain waits for (a running `!council` counts as a turn: it lives in this process only, so a restart loses it). */
	drainCounts() {
		return {
			turns: (this.#router?.busyTurns() ?? 0) + (this.#council?.running ?? 0),
			hostTools: this.#router?.hostToolsRunning() ?? 0,
			approvals: this.#broker?.pendingCount ?? 0,
		};
	}

	/** `jabbu-pocket drain`: hold new turns, steers and monitor fires back so a restart cuts nothing (inbound stays `pending`; memory only, the restart ends it, ending it early dispatches what waited). */
	setDraining(on: boolean): void {
		if (this.#router === undefined || this.#router.draining === on) return;
		this.#router.draining = on;
		this.#options.standby?.hold(on);
		this.#drainDeferNoticed.clear();
		this.#log.info(on ? "drain_started" : "drain_cancelled", { ...this.drainCounts() });
		if (on) this.#announceDrain();
		else announceRestartMarker(this.#ctx, "cancelled");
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
			// A command op (lane landing, `/compact`) is not an omp turn to resume.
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
	reloadConfig(trigger: ReloadTrigger): ReloadResult {
		const previous = this.#options.config;
		const result = runConfigReload(
			{
				current: () => this.#options.config,
				apply: (next) => {
					this.#options.config = next;
				},
				log: this.#log,
				store: this.#store,
				quota: this.#quota,
				broker: this.#broker,
				adapters: this.#adapters,
				status: this.#configStatus,
			},
			trigger,
		);
		if (this.#options.config !== previous) this.#presetReload.recheck();
		return result;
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
		const now = this.#clock.now();
		const home = this.#options.config.homeDir;
		const report: StatusReport = {
			...buildStatus(
				this.store,
				this.#options.ompVersion,
				this.#options.config.timezone,
				(k) => ({ ompPid: router?.mailbox(k).state.ompPid ?? null, busy: router?.mailbox(k).state.busy ?? false }),
				this.#gateCache.open(now),
				packageVersion(),
				this.#loadedHead,
			),
			phase: this.#phase,
			...frozenField(home), // a live read: a freeze written a moment ago must show at once (the cached probe would hide it)
			log: cachedLogHealth(home),
			slo: readSloQuietly(home, now, {
				readRows: () => this.#heartbeat?.slo?.readRows(now),
				failedNotices: (s) => this.store.failedTurnNoticesSince(s),
				log: this.#log,
			}),
			hostSessions: hostSessionsInfo(gateOptionsFromConfig(this.#options.config).hostSessionCeiling),
			...this.#configStatus.fields(),
		};
		this.#featureHealth.attachReadiness(report, now);
		const agyAccounts = this.#options.agyStatus?.();
		if (agyAccounts !== undefined) report.agyAccounts = agyAccounts;
		if (this.#detachedAdapters.size > 0) report.detachedAdapters = toDetachedAdapters(this.#detachedAdapters);
		return router?.draining ? { ...report, drain: this.drainCounts() } : report;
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

	quotaIdle(): Promise<void> {
		return this.#quota.idle();
	}
	/** SIGTERM path: stop intake, drain bounded turns, wait for background sweeps/panel, stop children, and close store. */
	async stop(): Promise<void> {
		if (this.#stopPromise === undefined) {
			this.#stopped = true;
			this.#review.stop();
			this.#council?.stop();
			this.#repair?.stop();
			this.#secret?.stop();
			this.#router?.stopDispatching();
			this.#monitors?.stop(); // before any await: an in-flight sweep must not start a new cron command
			this.#stopPromise = this.#shutdown();
		}
		return this.#stopPromise;
	}
	async #shutdown(): Promise<void> {
		let hasError = false;
		let firstError: unknown;
		const recordError = (error: unknown): void => {
			if (!hasError) {
				hasError = true;
				firstError = error;
			}
		};
		const runSync = (run: () => void): void => {
			try {
				run();
			} catch (error) {
				recordError(error);
			}
		};
		const step = async (label: string, run: () => unknown): Promise<void> => {
			const done = this.#teardown.track(label);
			try {
				await run();
			} catch (error) {
				recordError(error);
			} finally {
				done();
			}
		};
		const settleAll = async (tasks: readonly (readonly [string, () => unknown])[]): Promise<void> => {
			await Promise.allSettled(tasks.map(([label, run]) => step(label, run)));
		};
		this.#bootBackup?.terminate();
		clearInterval(this.#timer);
		const standbyClosed =
			this.#options.standby === undefined ? undefined : step("standby.close", () => this.#options.standby?.close()); // from now on none is started; awaited below
		const ompNoticesClosed =
			this.#options.ompNotices === undefined
				? undefined
				: step("ompNotices.close", () => this.#options.ompNotices?.close()); // stops a running omp check
		try {
			await settleAll([
				...(this.#ipc === undefined ? [] : ([["ipc.stop", () => this.#ipc?.stop()]] as const)),
				...(this.#hostMcp === undefined ? [] : ([["hostMcp.stop", () => this.#hostMcp?.stop()]] as const)),
			]);
			runSync(() => this.#lanesValue?.stop());
			runSync(() => this.#heartbeat?.slo?.close());
			runSync(() => this.#heartbeat?.stop());
			this.#heartbeat = undefined;
			runSync(() => installProcessAudit(undefined));
			runSync(() => this.#secret?.stop());
			if (this.#secret !== undefined)
				await step("secret.idle", () =>
					this.#boundedIdle(this.#secret?.idle() ?? Promise.resolve(), "stop_secret_timeout"),
				);
			await settleAll(
				[...this.#adapters.entries()].map(([name, adapter]) => [`adapter.${name}.stop`, () => adapter.stop()] as const),
			);
			await step("pumping", () => this.#pumping);
			await step("sweeping", () => this.#boundedIdle(this.#sweeping, "stop_sweep_timeout"));
			await step("bgSweeps", () =>
				this.#boundedIdle(Promise.allSettled(this.#bgSweeps.values()), "stop_sweep_timeout"),
			);
			if (this.#monitors !== undefined) await step("monitors.idle", () => this.#monitors?.idle());
			await step("drainRunningTurns", () => this.#drainRunningTurns());
			await step("morningBrief.idle", () => this.#morningBrief.idle());
			await step("releaseNotice.idle", () => this.#releaseNotice.idle());
			await step("quota.idle", () => this.#quota.idle());
		} finally {
			await standbyClosed;
			await ompNoticesClosed;
			const doneRouter = this.#teardown.track("router.close");
			try {
				await this.#router?.close();
			} catch (error) {
				recordError(error);
			} finally {
				doneRouter();
				const doneStore = this.#teardown.track("store.close");
				try {
					this.#store?.close();
				} catch (error) {
					recordError(error);
				} finally {
					doneStore();
				}
			}
		}
		if (hasError) throw firstError;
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
