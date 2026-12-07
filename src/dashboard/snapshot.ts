import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../config";
import { readSweepHeartbeat } from "../daemon/heartbeat";
import { IpcNoResponse } from "../daemon/ipc";
import { pidAlive } from "../daemon/lock";
import {
	type DrainCounts,
	type MonitorsStatus,
	type OpenGateSummary,
	readStatusFromDb,
	type StatusReport,
} from "../daemon/status";
import { boardCardLink } from "../dispatch/board";
import { herdrAgentStatus, herdrSshArgv, type ProcessRunner, type RunProcessResult } from "../dispatch/omp";
import { heavyRunPaths, readHeavyRunStates } from "../heavy-run";
import { type AssistantTail, pendingToolCall, readLastAssistant, sessionPathOf } from "../omp/session-tail";
import { isRecord } from "../omp/type-guards";
import { readLockStartedAt } from "../ops/apply";
import { readStamp } from "../ops/backup";
import type { FreezeState } from "../ops/freeze";
import { BACKUP_FUTURE_TOLERANCE_MS } from "../ops/gate-thresholds";
import { collectGates, type Gate, type GateState, type GatesOptions, gateOptionsFromConfig } from "../ops/gates";
import { OFFSITE_STAMP_FILE } from "../ops/offsite";
import { redact } from "../redact";
import { evaluateTask } from "../tasks/evaluate";
import type { TaskHostOps } from "../tasks/host";
import { type ReadTask, readTaskSql, type TaskRow, type TaskSql } from "../tasks/ledger";
import { headlessStatusFromLedger, sshOmpAgentStatus } from "../tasks/runtime";
import { localIso } from "../time";
import { type BoardPromptRef, type BoardState, type BoardSummary, type BoardTaskRef, summarizeBoard } from "./board";
import { withContextLoad } from "./context-load";
import { type CostLedgerInfo, readCostLedger } from "./cost-ledger";
import { type OverlapView, readEditOverlaps, shownOverlaps } from "./edit-overlap";
import { type HostChecksInfo, readHostChecks } from "./host-checks";
import { type HostMetricsInfo, readHostMetrics } from "./host-metrics";
import {
	type PeerAlertInfo,
	type PeerHealthInfo,
	readInstallAlerts,
	readPeerAlerts,
	readPeerHealth,
} from "./peer-health";
import {
	baseTask,
	buildFlowsSection,
	buildLanesSection,
	makeDurationOf,
	readPeerTasks,
	withTimeout,
} from "./peer-work";
import type { PeerInstall } from "./peers";
import { countLocalActiveTasks, type DispatchPoolInfo, hasPoolView, readDispatchPool } from "./pool-nodes";
import { ERROR_CHARS, message, type Section, section } from "./section";
import { createSessionModelReader } from "./session-model";
import {
	type ApprovalDecision,
	type ApprovalInfo,
	type ApprovalStats,
	type AutoChoices,
	readApprovalsSection,
	readAutoChoicesSection,
} from "./snapshot-approvals";
import { isStatusResponse, sharedFetch } from "./snapshot-fetch";
import { JOB_LIMIT, type JobInfo, jobAllowedRoots, readJobs } from "./snapshot-jobs";
import { type MonitorInfo, readMonitorsSection } from "./snapshot-monitors";
import { readUnitJobs } from "./snapshot-unit-jobs";
import { withoutTaskThreads } from "./task-work-client";
import { taskTurnFields } from "./turn";
import { buildTurnsSection, type PeerTurnError, rows, type ThreadInfo, type TurnInfo } from "./turn-board";
import { readUsageLimits, type UsageLimitsInfo } from "./usage-limits";
import { withAgyBlockedOverlay } from "./usage-limits-agy";
import type { FlowChainInfo, HerdrState, LaneInfo, TaskInfo } from "./work-types";

/** A snapshot is reused this long: IPC, herdr, ssh and git are not asked again inside it. */
export const SNAPSHOT_TTL_MS = 10_000;
/** A snapshot build still running after this is given up (answered as a failed snapshot). */
const SNAPSHOT_BUILD_TIMEOUT_MS = 30_000;
const IPC_TIMEOUT_MS = 10_000;
const HERDR_LOCAL_TIMEOUT_MS = 10_000;
const HERDR_SSH_TIMEOUT_MS = 15_000;
const HERDR_LIST_STDOUT_CAP = 1_000_000; // `agent list` stdout cap, the 1 MB of dispatch/omp.ts: a busy host's list fits
const TASK_EVAL_TIMEOUT_MS = 15_000;
const GIT_TIMEOUT_MS = 5_000;
const CLOSED_TASK_DAYS = 7;
const CLOSED_TASK_LIMIT = 20;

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
	/** Running omp RPC sessions on this host and the ceiling a lane/[TASK] start is judged against (0 = off). */
	hostSessions?: StatusReport["hostSessions"];
}

export { taskDurationSamples } from "./peer-work";
export type { PeerTurnError, ThreadInfo, TurnInfo, TurnKind, TurnWaitReason } from "./turn-board";
export type { FlowChainInfo, LaneInfo, TaskInfo } from "./work-types";

export interface HerdrAgentInfo {
	name: string;
	agent: string;
	agentStatus: string;
	cwd: string;
	paneId: string;
	terminalTitle: string;
	taskId?: string;
	/** The pane's omp session jsonl (`agent_session` kind `path`): local host only, absolute, `.jsonl`. */
	sessionPath?: string;
	question?: string;
	options?: string[];
	asks?: AskInfo[];
	blocked?: string;
	lastSay?: string;
	sayError?: string;
}

interface AskInfo {
	question: string;
	options: string[];
}

/**
 * What a local blocked/done omp pane last said, read from its session jsonl (masked): a blocked pane's pending `ask`
 * (`question`: the first question, ` 외 N개` with more; `options`: its choices; `asks`: every question), else why it
 * is blocked (`blocked`: 도구 실행 승인 대기 / 프로바이더 오류); a done pane's last answer, first sentence (`lastSay`).
 * `sayError`: the session file could not be read. Every field is optional: nothing found means nothing shown.
 */
export interface PaneSay {
	status: "blocked" | "done";
	question?: string;
	options?: string[];
	asks?: AskInfo[];
	blocked?: string;
	lastSay?: string;
	sayError?: string;
}

/** A {@link PaneSay} with its pane: the page merges it into the board card of the same host and pane. */
type HerdrSay = PaneSay & { host: string; paneId: string };

type HerdrHostInfo = { host: string } & Section<{ agents: HerdrAgentInfo[] }>;

export interface AlertInfo {
	install?: string;
	scope: string;
	signature: string;
	count: number;
	lastAt: string;
	incidentId: number;
	firstAt: string;
	status: string;
	/** `gate:<name>` rows only: that gate in this snapshot's `gates`; `unknown` when gates failed or lack it. */
	gateState?: GateState | "unknown";
}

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
	daemon: Section<DaemonInfo>;
	/** `peerErrors`: one line per peer install whose open turns could not be read; absent without any. */
	turns: Section<{ items: TurnInfo[]; threads: ThreadInfo[]; peerErrors?: PeerTurnError[] }>;
	tasks: Section<{ items: TaskInfo[] }>;
	/** Always built; optional only so snapshots made before the flow view still type. */
	flows?: Section<{ items: FlowChainInfo[] }>;
	lanes: Section<{ items: LaneInfo[] }>;
	/** `herdr agent list` per host, or live board summary + local pane `says`. */
	herdr: Section<{ hosts: HerdrHostInfo[]; board?: BoardSummary; says?: HerdrSay[] }>;
	/** `items`: the pending ones, oldest first; `recent`: the last settled ones, newest first. */
	approvals: Section<{ items: ApprovalInfo[]; recent: ApprovalDecision[]; stats: ApprovalStats }>;
	/** The `ask` questions the deadline answered; optional so hand-made snapshots still type. */
	autoChoices?: Section<AutoChoices>;
	/** `peerErrors`: one line per peer install whose monitors could not be read in full; absent without any. */
	monitors: Section<{ items: MonitorInfo[]; peerErrors?: Array<{ install: string; error: string }> }>;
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
		| "herdr"
		| "dispatchPool"
		| "dispatchHosts"
		| "herdrBoard"
		| "costCap"
		| "hostSessionCeiling"
		| "dashboard"
	>
> & {
	/**
	 * Only the server ids are read, for the Discord links of the turn panels, the Discord peer bots, for the flow's
	 * review node, and the Discord log, escalation and board channels, for the monitor channel labels.
	 */
	channels?: {
		discord?: {
			guildIds?: string[];
			peerBots?: Array<{ userId: string; name: string }>;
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
	/** Absent for a home without config.json: no herdr, no board, local tasks only. */
	config: DashboardConfig | undefined;
	/** The bot's zone (`config.timezone`; the host zone for a home without config.json): every time is written in it. */
	timezone: string;
	now(): number;
	callDaemon(socketPath: string, request: unknown, timeoutMs: number): Promise<unknown>;
	/** herdr, ssh and git calls. */
	run: ProcessRunner;
	/** omp version line for the database fallback (the daemon reports its own). */
	ompVersion(): Promise<string>;
	/** Peer installs whose monitors are listed read-only (config `dashboard.peerHomes`); absent = none. */
	peers?: PeerInstall[];
	/** File and git access of a task's host (`null` = local); throws for an unknown host. */
	hostOps(host: string | null): TaskHostOps;
	/** fetch used to resolve board card links. */
	fetch?: typeof fetch;
	/** The live agent board (config has `herdrBoard`); undefined before its first list or while it is down. */
	board?: () => BoardState | undefined;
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

/** Identical commands inside one snapshot share one process (one `herdr agent list` per host). */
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
		monitors: report.monitors,
		openGates: report.openGates,
		...(report.frozen === undefined ? {} : { frozen: { ...report.frozen, reason: redact(report.frozen.reason) } }),
		...(report.drain === undefined ? {} : { drain: report.drain }),
		...(report.hostSessions === undefined ? {} : { hostSessions: report.hostSessions }),
	};
}

interface HerdrTarget {
	/** `local` or the `dispatchHosts` name. */
	host: string;
	herdrBin: string;
	sshTarget?: string;
	timeoutMs: number;
}

type HerdrListing = { ok: true; agents: HerdrAgentInfo[] } | { ok: false; error: string };

function herdrTargets(config: DashboardConfig | undefined): HerdrTarget[] {
	if (config?.herdr === undefined) return [];
	const targets: HerdrTarget[] = [
		{ host: "local", herdrBin: config.herdr.bin ?? "herdr", timeoutMs: HERDR_LOCAL_TIMEOUT_MS },
	];
	for (const [host, entry] of Object.entries(config.dispatchHosts ?? {})) {
		if (entry.runtime === "ssh-omp") continue;
		targets.push({ host, herdrBin: entry.herdrBin ?? "herdr", sshTarget: entry.ssh, timeoutMs: HERDR_SSH_TIMEOUT_MS });
	}
	return targets;
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** One `herdr agent list` of a host, parsed at this boundary (outside-controlled JSON). */
async function listHerdrAgents(target: HerdrTarget, run: ProcessRunner): Promise<HerdrListing> {
	const args = ["agent", "list"];
	const cmd =
		target.sshTarget === undefined ? [target.herdrBin, ...args] : herdrSshArgv(target.sshTarget, target.herdrBin, args);
	const result = await run(cmd, { timeoutMs: target.timeoutMs, stdoutCap: HERDR_LIST_STDOUT_CAP });
	if (result.code !== 0 || result.timedOut) {
		const detail = result.timedOut
			? "timed out"
			: result.stderr?.trim() || result.stdout.trim() || `exit ${result.code}`;
		return { ok: false, error: `agent list failed: ${message(detail)}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(result.stdout);
	} catch {
		return { ok: false, error: "agent list output is not JSON" };
	}
	const agents = (parsed as { result?: { agents?: unknown } } | null)?.result?.agents;
	if (!Array.isArray(agents)) return { ok: false, error: "agent list output has no agents" };
	// Session files are read on this machine only: a remote host's path never leaves its listing.
	const local = target.host === "local";
	return {
		ok: true,
		agents: agents.map((entry: Record<string, unknown>) => {
			const sessionPath = local ? sessionPathOf(entry?.agent_session) : undefined;
			return {
				name: str(entry?.name),
				agent: str(entry?.agent),
				agentStatus: str(entry?.agent_status),
				cwd: str(entry?.cwd),
				paneId: str(entry?.pane_id),
				terminalTitle: redact(str(entry?.terminal_title)),
				...(sessionPath === undefined ? {} : { sessionPath }),
			};
		}),
	};
}

/** At most this many panes' files are read per snapshot, all of them within {@link SAY_READ_BUDGET_MS}. */
const SAY_PANES = 12;
const SAY_READ_BUDGET_MS = 1_500;
/** A last answer, an error line: one sentence or line of at most this many characters. */
const SAY_TEXT_CHARS = 120;
/** A question or choice is kept whole up to this many characters (a page is no place for a whole essay). */
const SAY_QUESTION_CHARS = 400;
const SAY_CACHE_LIMIT = 64;

/** Per session file: what it said at that mtime and size, so an unchanged file is not read again. */
const sayCache = new Map<string, { mtimeMs: number; size: number; status: PaneSay["status"]; say: PaneSay }>();

/** Masked, whitespace folded, cut to `limit` characters (the last one `…` when cut). */
function sayText(text: string, limit: number): string {
	const chars = Array.from(redact(text).replace(/\s+/g, " ").trim());
	return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : chars.join("");
}

/** The first sentence (up to its `.`/`!`/`?` or the line end) of a text, masked, at most {@link SAY_TEXT_CHARS}. */
function firstSentence(text: string): string {
	const line = redact(text).trim().split("\n")[0] ?? "";
	const end = /[.!?。](?=\s|$)/.exec(line);
	return sayText(end === null ? line : line.slice(0, end.index + 1), SAY_TEXT_CHARS);
}

/** The questions of an `ask` call's arguments (`questions[].question`, `options[].label`); unreadable ones are left out. */
function asksOf(args: unknown): AskInfo[] {
	const questions = isRecord(args) && Array.isArray(args.questions) ? args.questions : [];
	return questions.flatMap((entry): AskInfo[] => {
		if (!isRecord(entry) || typeof entry.question !== "string" || entry.question.trim() === "") return [];
		const options = (Array.isArray(entry.options) ? entry.options : [])
			.map((option) => (isRecord(option) && typeof option.label === "string" ? option.label : ""))
			.filter((label) => label.trim() !== "")
			.map((label) => sayText(label, SAY_QUESTION_CHARS));
		return [{ question: sayText(entry.question, SAY_QUESTION_CHARS), options }];
	});
}

/**
 * What the pane's last assistant message says. Blocked: the first tool call without a result after it — an `ask`
 * gives its questions, any other tool `도구 실행 승인 대기: <name>` — else an error end `프로바이더 오류: <first line>`.
 * Done: the first sentence of its text.
 */
function sayOf(found: AssistantTail, status: PaneSay["status"]): PaneSay {
	if (status === "done") {
		const content = Array.isArray(found.message.content) ? found.message.content.filter(isRecord) : [];
		const text = content.find((block) => block.type === "text" && typeof block.text === "string" && block.text.trim());
		const lastSay = text === undefined ? "" : firstSentence(text.text as string);
		return lastSay === "" ? { status } : { status, lastSay };
	}
	const pending = pendingToolCall(found);
	if (pending !== undefined) {
		const asks = pending.name === "ask" ? asksOf(pending.arguments) : [];
		const [first] = asks;
		if (first !== undefined) {
			const more = asks.length > 1 ? ` 외 ${asks.length - 1}개` : "";
			return { status, question: `${first.question}${more}`, options: first.options, asks };
		}
		// An ask with no readable question still waits on the tool call.
		return { status, blocked: `도구 실행 승인 대기: ${sayText(str(pending.name) || "?", SAY_TEXT_CHARS)}` };
	}
	const error = typeof found.message.errorMessage === "string" ? found.message.errorMessage : "";
	if (found.message.stopReason === "error" || error !== "") {
		const line = sayText(error.trim().split("\n")[0] ?? "", SAY_TEXT_CHARS);
		return { status, blocked: `프로바이더 오류: ${line || "알 수 없음"}` };
	}
	return { status };
}

/** One pane's say, from the cache while its file keeps its mtime and size; a read failure stays on this pane. */
function paneSay(path: string, status: PaneSay["status"]): PaneSay {
	try {
		const stat = statSync(path);
		const cached = sayCache.get(path);
		if (cached?.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.status === status) return cached.say;
		const found = readLastAssistant(path);
		const say = found === undefined ? { status } : sayOf(found, status);
		sayCache.delete(path);
		sayCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, status, say });
		if (sayCache.size > SAY_CACHE_LIMIT) {
			const oldest = sayCache.keys().next().value;
			if (oldest !== undefined) sayCache.delete(oldest);
		}
		return say;
	} catch (error) {
		return { status, sayError: sayText(`세션 파일을 읽지 못했습니다: ${message(error)}`, ERROR_CHARS) };
	}
}

/**
 * The says of the local blocked/done omp panes with a session file, blocked ones first (then in the given order): at
 * most {@link SAY_PANES} files, and no new file once {@link SAY_READ_BUDGET_MS} has passed (the rest wait for the next
 * snapshot, mostly from the cache then).
 */
function localSays(agents: HerdrAgentInfo[], now: () => number): HerdrSay[] {
	const wanted = agents
		.filter(
			(agent) =>
				agent.agent === "omp" &&
				agent.sessionPath !== undefined &&
				(agent.agentStatus === "blocked" || agent.agentStatus === "done"),
		)
		.sort((a, b) => Number(b.agentStatus === "blocked") - Number(a.agentStatus === "blocked"))
		.slice(0, SAY_PANES);
	const started = now();
	const says: HerdrSay[] = [];
	for (const [index, agent] of wanted.entries()) {
		if (index > 0 && now() - started > SAY_READ_BUDGET_MS) break;
		const say = paneSay(agent.sessionPath as string, agent.agentStatus as PaneSay["status"]);
		says.push({ host: "local", paneId: agent.paneId, ...say });
	}
	return says;
}

/**
 * One read-only picture of the bot. Never opens a `Store` or the task ledger (both write on open: the store re-queues
 * inflight deliveries); every table is read through a `readonly` handle. Of message bodies only the turns of the board's
 * threads are read (open ones, and the last {@link THREAD_WINDOW_MS}'s), and only their masked one-line preview leaves
 * this function.
 */
export async function buildSnapshot(deps: SnapshotDeps): Promise<DashboardSnapshot> {
	const now = deps.now();
	const run = sharedRunner(deps.run);
	const machinesFetch = sharedFetch(deps.fetch ?? fetch);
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
		const hostMetrics = deps.usageLimits === true ? readHostMetrics(deps.run, deps.now) : undefined;
		const dispatchPool =
			deps.usageLimits === true && config !== undefined && hasPoolView(config)
				? readDispatchPool(config, deps.run, deps.now, deps.homeDir, countLocalActiveTasks(db))
				: undefined;

		const targets = herdrTargets(config);
		// Run on first use only: with a live board and no open TASK on a host, that host's `herdr agent list` is not needed.
		const listings = new Map<string, Promise<HerdrListing>>();
		const listingOf = (host: string): Promise<HerdrListing> | undefined => {
			const target = targets.find((candidate) => candidate.host === host);
			if (target === undefined) return undefined;
			const listing =
				listings.get(host) ??
				listHerdrAgents(target, run).catch((error: unknown) => ({ ok: false as const, error: message(error) }));
			listings.set(host, listing);
			return listing;
		};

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
			const head = await run(["git", "-C", repoDir, "rev-parse", "--short", "HEAD"], { timeoutMs: GIT_TIMEOUT_MS });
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
				running: running === undefined ? null : { label: running.label, ageMs: Math.max(0, now - running.since) },
				waiting: states
					.filter((state) => state.state === "waiting")
					.map((state) => ({ label: state.label, waitedMs: Math.max(0, now - state.since) })),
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
			readEditOverlaps({ db, now, peers: deps.peers ?? [], threads: t.ok ? t.threads : [], listing: listingOf }),
		);

		const herdrStateOf = async (row: TaskRow): Promise<HerdrState> => {
			if (row.runtime === "headless") return { ok: true, status: headlessStatusFromLedger(needDb(), row) };
			if (row.runtime === "ssh-omp") return sshOmpAgentStatus(config?.dispatchHosts, row, run);
			if (config?.herdr === undefined) return { ok: false, error: "herdr is not configured" };
			const target = targets.find((candidate) => candidate.host === (row.host ?? "local"));
			if (target === undefined) return { ok: false, error: `unknown host: ${row.host}` };
			return herdrAgentStatus(row.agent, {
				herdrBin: target.herdrBin,
				timeoutMs: target.timeoutMs,
				run,
				...(target.sshTarget === undefined ? {} : { sshTarget: target.sshTarget }),
			});
		};

		const linkOf = async (row: TaskRow): Promise<string | undefined> => {
			const board = config?.herdrBoard;
			if (board === undefined || row.runtime !== "herdr") return undefined;
			const listing = await listingOf(row.host ?? "local");
			const paneId = listing?.ok === true ? listing.agents.find(({ name }) => name === row.agent)?.paneId : undefined;
			return boardCardLink(board, row.host, paneId, { fetch: machinesFetch });
		};

		/** `typical` and `elapsedMs` of a `working` TASK; neither for another status or under 10 samples. */
		const durationOf = makeDurationOf(() => needDb(), now);

		const describeOpen = async ({ row, broken }: ReadTask): Promise<TaskInfo> => {
			const info: TaskInfo = { ...baseTask({ row, broken }, timezone), ...durationOf(row) };
			const [evaluation, herdr, link] = await Promise.all([
				withTimeout(
					(async () => evaluateTask(row, deps.hostOps(row.host)))(),
					TASK_EVAL_TIMEOUT_MS,
					`${row.taskId} evaluation`,
				).catch((error: unknown) => ({ ok: false as const, error: message(error) })),
				// One row's herdr failure shows as that row's herdr error, never as a missing tasks section.
				herdrStateOf(row).catch((error: unknown): HerdrState => ({ ok: false, error: message(error) })),
				linkOf(row),
			]);
			if (evaluation.ok) {
				const j = evaluation.judgement;
				info.acChecked = j.acChecked;
				info.stepsDone = j.stepsDone;
				info.stepsTotal = j.stepsTotal;
				info.progress = {
					status: j.status,
					updated: j.updatedAt,
					current: redact(j.current),
					blockedReason: redact(j.blockedReason),
				};
				info.acceptance = j.acceptance.map((item) => ({ ...item, text: redact(item.text) }));
				info.steps = j.steps.map((step) => ({ ...step, text: redact(step.text) }));
			} else info.error = [info.error ?? [], message(evaluation.error)].flat().join(" · ");
			info.herdr = herdr.ok ? herdr : { ok: false, error: message(herdr.error) };
			if (link !== undefined) info.link = link;
			info.overlap = (await editOverlaps).overlaps?.hints[`task:${row.taskId}`];
			return Object.assign(info, taskTurnFields(row, evaluation.ok ? evaluation.judgement : undefined));
		};

		const tasks = section(async () => {
			const handle = needDb();
			const open = rows<TaskSql>(
				handle,
				"SELECT * FROM tasks WHERE status IN ('working','blocked','review') ORDER BY task_id",
			).map(readTaskSql);
			const closed = rows<TaskSql>(
				handle,
				"SELECT * FROM tasks WHERE status IN ('done','cancelled') AND closed_at >= ? ORDER BY closed_at DESC LIMIT ?",
				now - CLOSED_TASK_DAYS * 86_400_000,
				CLOSED_TASK_LIMIT,
			).map(readTaskSql);
			const [ownOpen, peerTasks] = await Promise.all([
				Promise.all(open.map(describeOpen)),
				readPeerTasks(deps.peers ?? [], {
					now,
					timezone,
					closedDays: CLOSED_TASK_DAYS,
					closedLimit: CLOSED_TASK_LIMIT,
					evalTimeoutMs: TASK_EVAL_TIMEOUT_MS,
					localHostOps: () => deps.hostOps(null),
					message,
				}),
			]);
			const allClosed = [...closed.map((read) => baseTask(read, timezone)), ...peerTasks.closed]
				.sort((a, b) => Date.parse(b.closedAt ?? b.updatedAt) - Date.parse(a.closedAt ?? a.updatedAt))
				.slice(0, CLOSED_TASK_LIMIT);
			return { items: [...ownOpen, ...peerTasks.open, ...allClosed] };
		});

		const flows = section(() =>
			buildFlowsSection(needDb(), {
				now,
				timezone,
				iso,
				peerReview: (config?.channels?.discord?.peerBots?.length ?? 0) > 0,
				...(config?.dashboard?.channelNames === undefined ? {} : { channelNames: config.dashboard.channelNames }),
				discordGuild,
				...(deps.peers === undefined ? {} : { peers: deps.peers }),
			}),
		);

		const lanes = section(() =>
			buildLanesSection(needDb(), {
				now,
				iso,
				...(deps.peers === undefined ? {} : { peers: deps.peers }),
			}),
		);

		const herdr = section(async () => {
			const live = deps.board?.();
			if (live !== undefined) {
				// The board hides the agent list; the local one is still asked when a local pane is blocked or done, for its session file.
				const asking = live.cards.some((card) => card.local && (card.status === "blocked" || card.status === "done"));
				const listing = asking ? await listingOf("local") : undefined;
				const says = listing?.ok ? localSays(listing.agents, deps.now) : [];
				return {
					hosts: [] as HerdrHostInfo[],
					board: summarizeBoard(live),
					...(says.length === 0 ? {} : { says }),
				};
			}
			const owners =
				db === undefined
					? []
					: rows<{ task_id: string; agent: string; host: string | null }>(
							db,
							"SELECT task_id, agent, host FROM tasks WHERE status IN ('working','blocked','review') ORDER BY created_at DESC",
						);
			if (targets.length === 0)
				return { hosts: [{ host: "local", ok: false as const, error: "herdr is not configured" }] };
			const says: HerdrSay[] = [];
			const hosts = await Promise.all(
				targets.map(async (target): Promise<HerdrHostInfo> => {
					const listing = (await listingOf(target.host)) as HerdrListing;
					if (!listing.ok) return { host: target.host, ok: false, error: listing.error };
					const own = target.host === "local" ? localSays(listing.agents, deps.now) : [];
					says.push(...own);
					return {
						host: target.host,
						ok: true,
						agents: listing.agents.map((agent) => {
							const owner = owners.find((task) => task.agent === agent.name && (task.host ?? "local") === target.host);
							const found = own.find((say) => say.paneId === agent.paneId);
							const { host: _h, paneId: _p, status: _s, ...said } = found ?? { host: "", paneId: "", status: "" };
							return { ...agent, ...said, ...(owner === undefined ? {} : { taskId: owner.task_id }) };
						}),
					};
				}),
			);
			return { hosts, ...(says.length === 0 ? {} : { says }) };
		});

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
			}).map((gate) => ({ ...gate, detail: redact(gate.detail) })),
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
			const peer: PeerAlertInfo[] = readPeerAlerts(deps.peers ?? [], now, iso, deps.collectGates ?? collectGates);
			return { items: [...own, ...peer].sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt)) };
		});
		const peerHealth =
			(deps.peers?.length ?? 0) === 0
				? undefined
				: await section(() => ({ items: readPeerHealth(deps.peers ?? [], now) }));

		const resolvedUsage =
			usageLimits === undefined ? undefined : withAgyBlockedOverlay(await usageLimits, deps.homeDir, deps.peers, now);
		return {
			generatedAt: iso(now),
			timezone,
			daemon: await daemon,
			turns: withoutTaskThreads(await turns),
			tasks: await tasks,
			flows: await flows,
			lanes: await lanes,
			herdr: await herdr,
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
			...(peerHealth === undefined ? {} : { peerHealth }),
			...(hostChecks === undefined ? {} : { hostChecks: await hostChecks }),
			...(opsStatus?.url === undefined ? {} : { hostChecksUrl: opsStatus.url }),
			...(resolvedUsage === undefined ? {} : { usageLimits: resolvedUsage }),
			...(deps.usageLimits === true ? { costLedger: await readCostLedger(deps.homeDir, deps.now, timezone) } : {}),
			...(hostMetrics === undefined ? {} : { hostMetrics: await hostMetrics }),
			...(dispatchPool === undefined ? {} : { dispatchPool: await dispatchPool }),
			...shownOverlaps((await editOverlaps).overlaps, await turns, await lanes),
		};
	} finally {
		db?.close();
	}
}

/**
 * Open TASKs (working, blocked, review) the board cards are matched against, through a read-only handle. A home
 * without a database or a tasks table has none.
 */
export function readBoardTasks(homeDir: string): BoardTaskRef[] {
	const dbPath = join(homeDir, "jabbu.db");
	if (!existsSync(dbPath)) return [];
	const db = new Database(dbPath, { readonly: true, strict: true });
	try {
		return rows<{ task_id: string; agent: string; worktree: string }>(
			db,
			"SELECT task_id, agent, worktree FROM tasks WHERE status IN ('working','blocked','review') ORDER BY task_id",
		).map((r) => ({ taskId: r.task_id, agent: r.agent, worktree: r.worktree }));
	} finally {
		db.close();
	}
}

/**
 * The newest recorded herdr prompt of every (host, agent) through a read-only handle, for the board cards'
 * 마지막 지시; none without a database or before the daemon created the table.
 */
export function readBoardPrompts(homeDir: string): BoardPromptRef[] {
	const dbPath = join(homeDir, "jabbu.db");
	if (!existsSync(dbPath)) return [];
	const db = new Database(dbPath, { readonly: true, strict: true });
	try {
		const table = rows<{ n: number }>(
			db,
			"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'herdr_prompts'",
		);
		if ((table[0]?.n ?? 0) === 0) return [];
		return rows<BoardPromptRef>(
			db,
			`SELECT id, host, agent, kind, preview, at FROM herdr_prompts
				WHERE id IN (SELECT MAX(id) FROM herdr_prompts GROUP BY host, agent)`,
		);
	} finally {
		db.close();
	}
}

/** The snapshot behind every request: reused for `ttlMs` after it was built, and requests that arrive while one is
 * being built wait for that same build. The timeout only bounds each waiter's wait: a build still running after
 * `buildTimeoutMs` stays shared until it settles, and only then may the next request start a new build.
 */
export function createSnapshotCache(
	build: () => Promise<DashboardSnapshot>,
	now: () => number,
	ttlMs: number = SNAPSHOT_TTL_MS,
	buildTimeoutMs: number = SNAPSHOT_BUILD_TIMEOUT_MS,
): () => Promise<DashboardSnapshot> {
	let cached: { at: number; snapshot: DashboardSnapshot } | undefined;
	let pending: Promise<DashboardSnapshot> | undefined;
	return () => {
		if (cached !== undefined) {
			const age = now() - cached.at;
			if (age >= 0 && age < ttlMs) return Promise.resolve(cached.snapshot);
		}
		if (pending === undefined) {
			pending = build()
				.then((snapshot) => {
					cached = { at: now(), snapshot };
					return snapshot;
				})
				.finally(() => {
					pending = undefined;
				});
		}
		return withTimeout(pending, buildTimeoutMs, "snapshot build");
	};
}
