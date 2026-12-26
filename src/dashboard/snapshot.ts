import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../config";
import { dispatchEnv } from "../dispatch/omp";
import { LOCAL_GIT_READ_ARGS, LOCAL_GIT_READ_ENV } from "../git-safe";
import { heavyRunPaths, readHeavyRunStates } from "../heavy-run";
import { IpcNoResponse } from "../ipc-errors";
import { pidAlive } from "../lock";
import type { ProcessRunner, RunProcessResult } from "../omp/process-runner-types";
import { readLockStartedAt } from "../ops/apply";
import { readStamp } from "../ops/backup";
import type { DrainCounts } from "../ops/drain-types";
import type { FreezeState } from "../ops/freeze";
import { BACKUP_FUTURE_TOLERANCE_MS } from "../ops/gate-thresholds";
import { collectGates, type Gate, type GatesOptions, gateOptionsFromConfig } from "../ops/gates";
import { readSweepHeartbeat } from "../ops/heartbeat";
import { type HostMetricsInfo, readHostMetrics } from "../ops/host-metrics";
import { OFFSITE_STAMP_FILE } from "../ops/offsite";
import { type Section, section } from "../ops/section";
import { type MonitorsStatus, type OpenGateSummary, readStatusFromDb, type StatusReport } from "../ops/status";
import { withAgyBlockedOverlay } from "../ops/usage-limits-agy";
import { localIso } from "../time";
import { withContextLoad } from "./context-load";
import { type CostLedgerInfo, readCostLedger } from "./cost-ledger";
import { type OverlapView, readEditOverlaps, shownOverlaps } from "./edit-overlap";
import { type HostChecksInfo, readHostChecks } from "./host-checks";
import {
	type AlertInfo,
	type PeerHealthInfo,
	readInstallAlerts,
	readPeerAlerts,
	withInstallSessions,
} from "./peer-health";
import { buildLanesSection } from "./peer-work";
import type { PeerInstall } from "./peers";
import { type DispatchPoolInfo, hasPoolView, readDispatchPool } from "./pool-nodes";
import { mergedPeerHealthSection, startRemotePeerHealth } from "./remote-peer-health";
import { createSessionModelReader } from "./session-model";
import {
	type ApprovalInfo,
	type ApprovalStats,
	type AutoChoices,
	readApprovalsSection,
	readAutoChoicesSection,
} from "./snapshot-approvals";
import { isStatusResponse } from "./snapshot-fetch";
import { JOB_LIMIT, type JobInfo, jobAllowedRoots, readJobs } from "./snapshot-jobs";
import { type MonitorInfo, readMonitorsSection, type TimerInfo } from "./snapshot-monitors";
import { readUnitJobs } from "./snapshot-unit-jobs";
import { maskText } from "./trace-transcript";
import { buildTurnsSection, type PeerTurnError, type ThreadInfo, type TurnInfo } from "./turn-board";
import { readUsageLimits, type UsageLimitsInfo } from "./usage-limits";
import { createFlowReader, type FlowResult } from "./work-flow";
import type { LaneInfo } from "./work-types";

const IPC_TIMEOUT_MS = 10_000;
const GIT_TIMEOUT_MS = 5_000;

/** Every section either carries its data or says why it could not; one failed section never breaks the others. */
export interface HeavyRunInfo {
	running: { label: string; ageMs: number } | null;
	/** Longest waiting first (`since` order; the real lock order is not guaranteed). */
	waiting: Array<{ label: string; waitedMs: number }>;
}

export interface DaemonInfo {
	/** True when the daemon answered over its socket; false = the numbers come from the database file. */
	running: boolean;
	/** True when the socket connected but the daemon gave no answer within the timeout: it may still be running. */
	noAnswer?: boolean;
	/** True when the daemon answered but the answer was not a status response: it is alive, its status handler is broken. */
	badAnswer?: boolean;
	ompVersion: string;
	origins: number;
	busy: number;
	ledger: StatusReport["ledger"];
	inbound: StatusReport["inbound"];
	monitors: MonitorsStatus;
	openGates: OpenGateSummary[];
	frozen?: FreezeState;
	drain?: DrainCounts;
	heartbeat?: {
		at: string;
		ageMs: number;
		loopMs?: number;
		/** Discord gateway; absent on an install without Discord. `connecting` shows as disconnected. */
		discord?: { state: "up" | "down" | "connecting"; since: string };
		draining?: boolean;
	};
	/** `git rev-parse --short HEAD` of the checkout this process runs from; absent when git cannot tell. */
	commit?: string;
	/** When the running daemon took `jabbu.lock`; absent while it is down or the lock is unreadable. */
	started?: { at: string; ageMs: number };
	/** Running omp RPC sessions on this host and the ceiling a lane start is judged against (0 = off). */
	hostSessions?: StatusReport["hostSessions"];
}

export type { PeerTurnError, ThreadInfo, TurnInfo } from "./turn-board";
export type { LaneInfo } from "./work-types";

/** A backup stamp's time and age. */
interface StampAge {
	at: string;
	ageMs: number;
}

interface BackupInfo {
	/** `<home>/backups/last-backup.ok`; absent when no backup has stamped yet. */
	local?: StampAge;
	/** `null` when config has no `offsite`; absent when it has one but no `offsite.ok` stamp exists. */
	offsite?: StampAge | null;
}

export interface DashboardSnapshot {
	/** Build time as an ISO string with the offset of `timezone`, like every other time in the snapshot. */
	generatedAt: string;
	/** The bot's zone (`config.timezone`): the page shows and groups times in it. */
	timezone: string;
	botName?: string; // this bot's own label (`channels.discord.displayName`); absent = views fall back to "본체"
	daemon: Section<DaemonInfo>;
	/** `peerErrors`: one line per peer install whose open turns could not be read; absent without any. */
	turns: Section<{ items: TurnInfo[]; threads: ThreadInfo[]; peerErrors?: PeerTurnError[] }>;
	lanes: Section<{ items: LaneInfo[] }>;
	/** The running work of this install, sorted and cut; `flowsTotal` counts all of it, `cut` names the rest. */
	flows?: Section<FlowResult>;
	/** `items`: the pending ones, oldest first. */
	approvals: Section<{ items: ApprovalInfo[]; stats: ApprovalStats }>;
	/** The `ask` questions the deadline answered; optional so hand-made snapshots still type. */
	autoChoices?: Section<AutoChoices>;
	/** `timers`: open owner-thread timers, next first; `peerErrors`: one line per peer install whose monitors could not be read in full; both absent without any. */
	monitors: Section<{
		items: MonitorInfo[];
		timers?: TimerInfo[];
		peerErrors?: Array<{ install: string; error: string }>;
	}>;
	alerts: Section<{ items: AlertInfo[] }>;
	/** Every health gate, as `jabbu-pocket gates` lists them. */
	gates: Section<{ items: Gate[] }>;
	backup: Section<BackupInfo>;
	/** Progress files of long-running jobs outside the bot (`<home>/jobs/*.json`), newest update first. */
	jobs: Section<{ items: JobInfo[] }>;
	/** CLI argv (`bun`, `<repoDir>/src/main.ts`) shown in terminal helper panels; always built. */
	jabbuCli?: string[];
	/** Single configured Discord guild id for thread deep-links; null otherwise. */
	discordGuild?: string | null;
	/** Configured channel ID -> human-readable channel label map (`dashboard.channelNames`). */
	channelNames?: Record<string, string>;
	/** Per-peer install status, 24h turns, alerts, and active AGY quota account. */
	peerHealth?: Section<{ items: PeerHealthInfo[] }>;
	/** The top-bar test chip: the full test run holding this host's heavy-run lock and those queued behind it. Read fresh every time. */
	heavyRun?: Section<HeavyRunInfo>;
	/** The "호스트 점검" card: only with config `dashboard.opsStatus` (absent otherwise, and in hand-made snapshots). */
	hostChecks?: Section<HostChecksInfo>;
	/** Config `dashboard.opsStatus.url`: the card head links it. */
	hostChecksUrl?: string;
	/** "모델 한도" (also needs config `dashboard.usageLimits`) and "7일 비용" cards: only with `SnapshotDeps.usageLimits`. */
	usageLimits?: Section<UsageLimitsInfo>;
	costLedger?: Section<CostLedgerInfo>;
	/** Local host CPU/memory/browser metrics: only with `SnapshotDeps.usageLimits`. */
	hostMetrics?: Section<HostMetricsInfo>;
	/** 3-node dispatch pool capacity (`SnapshotDeps.usageLimits` + configured pool/`ssh-omp` host). */
	dispatchPool?: Section<DispatchPoolInfo>;
	/** 겹침 marks ({@link OverlapView}); absent when nothing overlaps and no agy session exists. */
	overlaps?: OverlapView;
}

export type DashboardConfig = Partial<
	Pick<
		JabbuConfig,
		| "agent"
		| "ompExecutable"
		| "ompProfile"
		| "offsite"
		| "dispatchPool"
		| "dispatchHosts"
		| "costCap"
		| "hostSessionCeiling"
		| "dashboard"
	>
> & {
	/**
	 * Only the server ids are read, for the Discord links of the turn panels and the Discord log, escalation and board channels, for the monitor channel labels.
	 */
	channels?: {
		discord?: {
			displayName?: string; // the primary bot's label in the per-bot host session counts
			guildIds?: string[];
			logChannelId?: string;
			escalationChannelId?: string;
			alertChannelId?: string;
		};
	};
};

export interface SnapshotDeps {
	homeDir: string;
	/** Checkout whose short HEAD is shown. */
	repoDir: string;
	/** Absent for a home without config.json: local data only. */
	config: DashboardConfig | undefined;
	/** The bot's zone (`config.timezone`; the host zone for a home without config.json): every time is written in it. */
	timezone: string;
	now(): number;
	callDaemon(socketPath: string, request: unknown, timeoutMs: number): Promise<unknown>;
	/** ssh and git calls. */
	run: ProcessRunner;
	/** omp version line for the database fallback (the daemon reports its own). */
	ompVersion(): Promise<string>;
	/** Peer installs whose monitors are listed read-only (config `dashboard.peerHomes`); absent = none. */
	peers?: PeerInstall[];
	/** The health gates; default {@link collectGates}. */
	collectGates?: (options: GatesOptions) => Gate[];
	/** Whether a job's `pid` still runs; default {@link pidAlive}. */
	isAlive?: (pid: number) => boolean;
	/** User home for allowed job roots (`$HOME/work`, `$HOME/.jabbu-*`); defaults to `process.env.HOME ?? homedir()`. */
	userHome?: string;
	/** Dashboard server only (default false): the model limit commands, the cost ledger, live context. */
	usageLimits?: boolean;
}

const sharedSessionModel = createSessionModelReader();
const sharedFlows = createFlowReader();

/** Identical commands inside one snapshot share one process (one `ps` per host). */
function sharedRunner(run: ProcessRunner): ProcessRunner {
	const calls = new Map<string, Promise<RunProcessResult>>();
	return (cmd, opts) => {
		const key = JSON.stringify(cmd);
		let call = calls.get(key);
		call ??= run(cmd, opts);
		calls.set(key, call);
		return call;
	};
}

function summarizeStatus(report: StatusReport): Omit<DaemonInfo, "heartbeat" | "commit"> {
	return {
		running: report.daemonRunning,
		ompVersion: report.ompVersion,
		origins: report.origins.length,
		busy: report.origins.filter((origin) => origin.busy).length,
		ledger: report.ledger,
		inbound: report.inbound,
		monitors:
			report.monitors.next === null
				? report.monitors
				: { ...report.monitors, next: { ...report.monitors.next, name: maskText(report.monitors.next.name) } },
		openGates: report.openGates.map((gate) => ({ ...gate, detail: maskText(gate.detail) })),
		...(report.frozen === undefined ? {} : { frozen: { ...report.frozen, reason: maskText(report.frozen.reason) } }),
		...(report.drain === undefined ? {} : { drain: report.drain }),
		...(report.hostSessions === undefined ? {} : { hostSessions: report.hostSessions }),
	};
}

/**
 * One read-only picture of the bot. Never opens a `Store` (it writes on open: the store re-queues
 * inflight deliveries); every table is read through a `readonly` handle. Of message bodies only the turns of the board's
 * threads are read (open ones, and the last {@link THREAD_WINDOW_MS}'s), and only their masked one-line preview leaves this function.
 */
export async function buildSnapshot(deps: SnapshotDeps): Promise<DashboardSnapshot> {
	const now = deps.now();
	const run = sharedRunner(deps.run);
	const { config, repoDir, timezone } = deps;
	const guildIds = config?.channels?.discord?.guildIds;
	const discordGuild = guildIds?.length === 1 ? (guildIds[0] ?? null) : null;
	const iso = (ms: number): string => localIso(ms, timezone);
	const dbPath = join(deps.homeDir, "jabbu.db");
	const db = existsSync(dbPath) ? new Database(dbPath, { readonly: true, strict: true }) : undefined;
	try {
		const needDb = (): Database => {
			if (db === undefined) throw new Error(`no database at ${dbPath}`);
			return db;
		};

		const opsStatus = config?.dashboard?.opsStatus;
		const hostChecks = opsStatus === undefined ? undefined : readHostChecks(opsStatus.command, deps.run, deps.now);
		const usageConfig = deps.usageLimits === true ? config?.dashboard?.usageLimits : undefined;
		const usageLimits = usageConfig && readUsageLimits(usageConfig, deps.run, deps.now);
		const hostMetrics = deps.usageLimits === true ? readHostMetrics(run, deps.now) : undefined;
		const dispatchPool =
			deps.usageLimits === true && config !== undefined && hasPoolView(config)
				? readDispatchPool(config, run, deps.now, deps.homeDir, db)
				: undefined;
		void startRemotePeerHealth(deps.peers ?? [], { run, now: () => now });
		const costLedger = deps.usageLimits === true ? readCostLedger(deps.homeDir, deps.now, timezone) : undefined;
		const daemon = section(async (): Promise<DaemonInfo> => {
			let report: StatusReport | undefined;
			let noAnswer = false,
				badAnswer = false;
			try {
				const response = await deps.callDaemon(join(deps.homeDir, "jabbu.sock"), { op: "status" }, IPC_TIMEOUT_MS);
				if (isStatusResponse(response)) report = { ...response.status, daemonRunning: true };
				else if (response !== undefined) badAnswer = true;
			} catch (error) {
				noAnswer = error instanceof IpcNoResponse;
				report = undefined; // no daemon answering: the database file tells the rest
			}
			if (report === undefined) {
				needDb();
				report = readStatusFromDb(dbPath, await deps.ompVersion(), timezone, gateOptionsFromConfig(config, timezone));
			}
			const info: DaemonInfo = { ...summarizeStatus(report), ...(noAnswer ? { noAnswer: true } : {}) };
			if (badAnswer) info.badAnswer = true;
			const beat = readSweepHeartbeat(deps.homeDir);
			if (beat !== undefined && beat.ts.getTime() <= now + BACKUP_FUTURE_TOLERANCE_MS) {
				info.heartbeat = {
					at: iso(beat.ts.getTime()),
					ageMs: now - beat.ts.getTime(),
					...(beat.loopMs === undefined ? {} : { loopMs: beat.loopMs }),
					...(beat.discord === undefined
						? {}
						: { discord: { state: beat.discord.state, since: iso(beat.discord.since.getTime()) } }),
					...(beat.draining === undefined ? {} : { draining: beat.draining }),
				};
			}
			const head = await run(["git", ...LOCAL_GIT_READ_ARGS, "-C", repoDir, "rev-parse", "--short", "HEAD"], {
				timeoutMs: GIT_TIMEOUT_MS,
				env: { ...dispatchEnv(process.env), ...LOCAL_GIT_READ_ENV },
			});
			const commit = head.stdout.trim();
			if (head.code === 0 && !head.timedOut && /^[0-9a-f]{4,40}$/.test(commit)) info.commit = commit;
			const startedAt = info.running ? readLockStartedAt(deps.homeDir) : undefined;
			if (startedAt !== undefined) info.started = { at: iso(startedAt), ageMs: now - startedAt };
			return info;
		});

		const jobs = section(async () => {
			const userHome = deps.userHome ?? process.env.HOME ?? homedir();
			const allowedRoots = jobAllowedRoots(deps.homeDir, userHome);
			const files = readJobs(deps.homeDir, now, deps.isAlive ?? pidAlive, timezone, allowedRoots);
			const units = await readUnitJobs(run, files, now, timezone);
			return { items: [...units, ...files].slice(0, JOB_LIMIT) };
		});

		// No cache and no config: the state directory is read on every snapshot.
		const heavyRun = section((): HeavyRunInfo => {
			const states = readHeavyRunStates(heavyRunPaths());
			const running = states.find((state) => state.state === "running");
			return {
				running:
					running === undefined ? null : { label: maskText(running.label), ageMs: Math.max(0, now - running.since) },
				waiting: states
					.filter((state) => state.state === "waiting")
					.map((state) => ({ label: maskText(state.label), waitedMs: Math.max(0, now - state.since) })),
			};
		});

		const turns = section(async () => {
			const handle = needDb();
			// A failed daemon section leaves drain and freeze unknown: the other wait reasons still apply.
			const status = await daemon;
			const jobSection = await jobs;
			const activeJobs = !jobSection.ok
				? []
				: jobSection.items
						.filter(
							(j) => j.state === "running" && (j.health === "ok" || j.health === "stale") && j.thread !== undefined,
						)
						.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
			const built = buildTurnsSection(handle, {
				now,
				iso,
				draining: status.ok && (status.drain !== undefined || status.heartbeat?.draining === true),
				frozen: status.ok && status.frozen !== undefined,
				activeJobs,
				...(deps.peers === undefined ? {} : { peers: deps.peers }),
				sessionModel: sharedSessionModel,
			});
			return withContextLoad(built, handle, deps);
		});
		const editOverlaps = turns.then((t) =>
			readEditOverlaps({ db, now, peers: deps.peers ?? [], threads: t.ok ? t.threads : [] }),
		);

		const lanes = section(() =>
			buildLanesSection(needDb(), {
				now,
				iso,
				...(deps.peers === undefined ? {} : { peers: deps.peers }),
			}),
		);

		const flows = section(() => sharedFlows({ db: needDb(), now, iso }));

		const approvals = section(() =>
			readApprovalsSection(needDb(), { now, iso, channelNames: config?.dashboard?.channelNames }),
		);

		const autoChoices = section(() => readAutoChoicesSection(needDb(), { now, iso }));

		const monitors = section(() => readMonitorsSection(needDb(), { timezone, config, iso, now, peers: deps.peers }));

		const gates = await section(() => ({
			items: (deps.collectGates ?? collectGates)({
				homeDir: deps.homeDir,
				now,
				...gateOptionsFromConfig(config, timezone),
			}).map((gate) => ({ ...gate, detail: maskText(gate.detail) })),
		}));

		const backup = section((): BackupInfo => {
			const dir = join(deps.homeDir, "backups");
			const age = (name?: string): StampAge | undefined => {
				const ts = readStamp(dir, name)?.ts.getTime();
				// A stamp beyond the sweep heartbeat's future tolerance reads as no stamp (r52 F2).
				if (ts === undefined || ts > now + BACKUP_FUTURE_TOLERANCE_MS) return undefined;
				return { at: iso(ts), ageMs: now - ts };
			};
			const local = age();
			const offsite = config?.offsite === undefined ? null : age(OFFSITE_STAMP_FILE);
			return { ...(local === undefined ? {} : { local }), ...(offsite === undefined ? {} : { offsite }) };
		});

		const alerts = section(() => {
			const own = readInstallAlerts(needDb(), iso, () => (gates.ok ? gates.items : undefined));
			const peer: AlertInfo[] = readPeerAlerts(deps.peers ?? [], now, iso, deps.collectGates ?? collectGates);
			return { items: [...own, ...peer].sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt)) };
		});
		const botName = config?.channels?.discord?.displayName;
		const primary = botName ?? "본 봇";
		const peers = deps.peers ?? [];
		const installed = withInstallSessions(await daemon, deps.homeDir, primary, peers);
		const bot = { homeDir: deps.homeDir, primary, timezone };
		const peerHealth = await mergedPeerHealthSection(bot, peers, installed.peerSessions, now, deps.run);

		const resolvedUsage =
			usageLimits === undefined ? undefined : withAgyBlockedOverlay(await usageLimits, deps.homeDir, deps.peers, now);
		return {
			generatedAt: iso(now),
			timezone,
			daemon: installed.daemon,
			turns: await turns,
			lanes: await lanes,
			flows: await flows,
			approvals: await approvals,
			autoChoices: await autoChoices,
			monitors: await monitors,
			alerts: await alerts,
			gates,
			backup: await backup,
			jobs: await jobs,
			heavyRun: await heavyRun,
			jabbuCli: ["bun", join(repoDir, "src", "main.ts")],
			discordGuild,
			...(config?.dashboard?.channelNames === undefined ? {} : { channelNames: config.dashboard.channelNames }),
			...(botName === undefined ? {} : { botName }),
			...(peerHealth === undefined ? {} : { peerHealth }),
			...(hostChecks === undefined ? {} : { hostChecks: await hostChecks }),
			...(opsStatus?.url === undefined ? {} : { hostChecksUrl: opsStatus.url }),
			...(resolvedUsage === undefined ? {} : { usageLimits: resolvedUsage }),
			...(costLedger === undefined ? {} : { costLedger: await costLedger }),
			...(hostMetrics === undefined ? {} : { hostMetrics: await hostMetrics }),
			...(dispatchPool === undefined ? {} : { dispatchPool: await dispatchPool }),
			...shownOverlaps((await editOverlaps).overlaps, await turns, await lanes),
		};
	} finally {
		db?.close();
	}
}
