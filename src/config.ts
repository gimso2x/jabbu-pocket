import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { validAllowedHosts } from "./allowed-hosts";
import {
	type AgyAccountsConfig,
	agyAccountsOf,
	agyExecutableOf,
	type DashboardUsageLimitsConfig,
	modelThinkingOf,
	usageLimitsOf,
	type WorkerAgyConfig,
	workerAgyOf,
} from "./config-agy";
import { type AwayConfig, awayOf, isAwayKey } from "./config-away";
import { type CouncilConfig, councilOf } from "./config-council";
import { validateDashboardExtras } from "./config-dashboard";
import {
	type BranchRule,
	checkLaneLandRemotes,
	type DispatchHostConfig,
	type DispatchPoolConfig,
	dispatchHostsOf,
	dispatchPoolOf,
	herdrOf,
} from "./config-dispatch-hosts";
import { assertNoDuplicateKeys } from "./config-json";
import { parseLaneForumId } from "./config-lane-forum";
import { type MorningBriefConfig, morningBriefOf } from "./config-morning-brief";
import { type PeerBotConfig, parsePeerBots } from "./config-peer-bots";
import { type PresetConfig, presetsOf } from "./config-presets";
import { costCapOf, type QuotaGateConfig, quotaGateOf, type TurnTimeoutsConfig, turnTimeoutsOf } from "./config-quota";
import { SLACK_KEYS } from "./config-removed-keys";
import { ROOT_KEYS } from "./config-root-keys";
import { type RoutinesConfig, routinesOf } from "./config-routines";
import {
	asRecord,
	ConfigError,
	type ConfigWarning,
	checkLaneModels,
	gateTimeoutMs,
	invalid,
	isRecordsPath,
	type LaneLandRepoConfig,
	type LoadConfigOptions,
	laneLandOf,
	OMP_PROFILE_PATTERN,
	optionalArgList,
	optionalBool,
	optionalInt,
	optionalString,
	promptLanguageOf,
	requiredString,
} from "./config-validate";
import type { LaneReviewConfident } from "./lane-meta-deps";
import { TASK_RISKS, type TaskRisk } from "./lane-meta-deps";
import type { LaneModelTiers } from "./model-tiers";
import type { PromptLanguage } from "./prompt-language";
import { hostTimezone, isTimezone } from "./time";

export type { BranchRule, DispatchHostConfig, DispatchPoolConfig };
export { ConfigError };
/** Which child process powers a conversation: omp's RPC child (default) or the Antigravity CLI (`agy`). */
export type AgentKind = "omp" | "agy";

/** `channels.discord.idleThreadArchive`: 봇이 만든 스레드를 `hours`시간 동안 조용하면 보관한다. */
export interface IdleThreadArchiveConfig {
	/** 정수 1~23. Discord 자동 보관 기본(24시간)보다 짧은 유휴 시간. */
	hours: number;
	/** true면 보관하지 않고 후보만 로그에 남긴다. */
	dryRun?: boolean;
}

/** `channels.discord`: present → the daemon also talks on Discord (Gateway + REST with the bot token). */
export interface DiscordChannelConfig extends AwayConfig {
	/** The owner's Discord user id (snowflake); only this user's messages are taken. */
	ownerUserId: string;
	/** Absolute, resolved against the config directory; one line, mode 0600. */
	botTokenFile: string;
	applicationId: string;
	/** Servers whose messages are taken (a reload takes a change live); absent: every server the bot is in. DMs are not affected. */
	guildIds?: string[];
	/** Channel ids where the owner's root messages are answered without a mention (a reload takes a change live). */
	mentionFreeChannels?: string[];
	/** Server channels where the owner's root messages get a reply in the channel body (no thread) unless a thread is asked for. */
	inlineReplyChannels?: string[];
	/** In a server channel only a mention addresses the bot. Default false (a reload takes a change live). */
	requireMention?: boolean;
	/** 유휴 스레드 자동 보관 설정(reload로 바로 반영). 없으면 보관 스윕이 돌지 않는다. */
	idleThreadArchive?: IdleThreadArchiveConfig;
	/** Server text channel where lanes asked for from the Discord DM open (a DM has no threads); absent: no DM lanes. */
	laneChannelId?: string;
	/**
	 * Server text channel of the Discord #log ledger: completion reports of Discord conversations and lanes are copied
	 * there and nothing said there (or in its threads) becomes a turn. Never a lane, escalation or mention-free channel.
	 */
	logChannelId?: string;
	/** Server text channel that receives the approval cards of Discord requests; absent: the asking conversation. */
	escalationChannelId?: string;
	/** Server text channel for owner alerts (gate, failing/stalled turns, stuck dispatch, limits, monitors); absent: owner home. */
	alertChannelId?: string;
	/** Server forum (type 15/16) where lanes open as posts instead of a 🔄 root in the lane channel; absent: off. Restart to apply. */
	laneForumId?: string;
	/** The bot's global display name, applied once at daemon start (`PATCH /users/@me`); 1-32 characters, a server nickname wins. */
	displayName?: string;
	/** Peer bots whose server channel messages that mention this bot are taken as review requests; a restart applies it. */
	peerBots?: PeerBotConfig[];
}

/** Per-platform chat settings: Discord. */
export interface ChannelsConfig {
	discord?: DiscordChannelConfig;
}

/** The owner id core-authored mentions use when no platform is implied. */
export function primaryOwnerUserId(channels: ChannelsConfig): string {
	const owner = channels.discord?.ownerUserId;
	if (owner === undefined) throw new Error("no chat channel is configured");
	return owner;
}

/** `coldResumeRotateTokens` when the key is left out. */
export const COLD_RESUME_ROTATE_DEFAULT_TOKENS = 150_000;

/** `peerSilenceAlert.minutes` when the key is left out, and the largest value it takes (one day). */
export const PEER_SILENCE_DEFAULT_MINUTES = 10;
const PEER_SILENCE_MAX_MINUTES = 1440;

/** Minutes a peer may stay silent after a call before the owner hears of it; 0: the alert is off. */
export function peerSilenceMinutes(config: Pick<JabbuConfig, "peerSilenceAlert">): number {
	return config.peerSilenceAlert?.minutes ?? PEER_SILENCE_DEFAULT_MINUTES;
}

function slackRemoved(configPath: string, field: string): never {
	throw new ConfigError("config_invalid", configPath, `field=${field} (Slack 채널은 제거됨: discord만)`);
}
/**
 * `apply.codeRollback`: `push` commits head.last-good on main and pushes it (the owner's repository); `detach` checks it
 * out detached; `off` reverts nothing and only names the revert command.
 */
const CODE_ROLLBACK_MODES = ["push", "detach", "off"] as const;
export type CodeRollbackMode = (typeof CODE_ROLLBACK_MODES)[number];
const DEFAULT_CODE_ROLLBACK: CodeRollbackMode = "detach";

/** The code rollback mode of a home's config (`DEFAULT_CODE_ROLLBACK` without config or setting). */
export function codeRollbackMode(config: Pick<JabbuConfig, "apply"> | undefined): CodeRollbackMode {
	return config?.apply?.codeRollback ?? DEFAULT_CODE_ROLLBACK;
}
export type { AgyAccountsConfig, WorkerAgyConfig };
export interface JabbuConfig {
	schemaVersion: 1;
	homeDir: string;
	configPath: string;
	channels: ChannelsConfig;
	/**
	 * Settings the file has that load but do nothing or cannot work (the daemon warns about them at startup, field names
	 * only): an unknown top-level key, a `dispatchHosts` name with control characters, an `offsite.remoteDir` that is
	 * only slashes. Absent when there are none.
	 */
	warnings?: ConfigWarning[];
	ompExecutable: string;
	/** omp profile of the bot's own omp children (`OMP_PROFILE`): their agent dir becomes `~/.omp/profiles/<name>/agent`, filled by `jabbu-pocket omp sync`. Unset → the inherited agent dir, as before. */
	ompProfile?: string;
	/** Absolute path of an omp `--config` overlay every omp child of this install gets, resolved against the home (an existing file); its contents are read by each new child. Unset → no `--config`, as before. */
	ompConfigOverlay?: string;
	workspaceDir: string;
	/**
	 * IANA time zone of every day boundary, displayed time and default monitor zone (`Europe/Berlin`). Always set on a
	 * loaded config: the file's value, else the host zone (`UTC` when the host reports none).
	 */
	timezone: string;
	promptLanguage?: PromptLanguage; // safety floors language: "both" (default), "ko" or "en"; restart needed
	/** Child agent behind chat origins: omp (`omp --mode rpc`) or the Antigravity CLI. Default "omp". */
	agent?: AgentKind;
	/** Absolute agy CLI path for `agent: "agy"`; default resolves `agy` on the child PATH. */
	agyExecutable?: string;
	/** Account pool for `agent: "agy"` (`order` + token files + `--app-data-dir` isolation). */
	agyAccounts?: AgyAccountsConfig;
	model?: string;
	thinking?: string;
	sessionRetentionDays?: number;
	/** Combined size ceiling of backup bundle sources in bytes; unset means 512MB default. */
	maxBundleBytes?: number;
	/** Off-site copy of newest backup + bundle (`ssh`, `remoteDir`, `keep` days default 14). */
	offsite?: { ssh: string; remoteDir: string; keep?: number };
	/** Minutes after which an idle omp child becomes a candidate to stop (the session stays); 0 disables. Default 30. */
	idleTimeoutMinutes?: number;
	/** Minutes an approval card waits for the owner before it counts as denied (1..10080). Default 30. */
	approvalTimeoutMinutes?: number;
	/** A conversation of this many tokens resumed past its cache TTL starts a new session (0: off). Default `COLD_RESUME_ROTATE_DEFAULT_TOKENS`. */
	coldResumeRotateTokens?: number;
	/** Keeps idle conversation children resident until 50% context, binary change, or pressure (default true; false for `agent: "agy"`). */
	idleKeepResident?: boolean;
	idStart?: number; // first daily [TASK]/lane number: bots sharing a records repo or repo split the day (default 1)
	/** Peer input cap per thread: more than `turns` peer messages within `windowMinutes` are dropped. Default 3 per 30. */
	peerHopLimit?: { turns: number; windowMinutes: number };
	/** Host-wide ceiling of running omp RPC sessions (all users); default 8, 0 disables. Applies from next boot. */
	hostSessionCeiling?: number;
	/** Peer silence alert timeout in minutes (0 disables, default PEER_SILENCE_DEFAULT_MINUTES). */
	peerSilenceAlert?: { minutes: number };
	/** Cost ceiling in dollars as omp prices it (`turnUsd` warns/3x stops, `dailyUsd` opens `cost_cap` gate). */
	costCap?: { turnUsd?: number; dailyUsd?: number };
	/** Turn timeouts (A-1): `firstEventSeconds` 10..600 (first-output stall), `monitorFirstEventAbortSeconds` 30..1200. */
	turnTimeouts?: TurnTimeoutsConfig;
	/** Per-provider quota gate for new lanes and [TASK] starts (`holdPct`, `pollMinutes`, `providers`). */
	quotaGate?: QuotaGateConfig;
	morningBrief?: MorningBriefConfig;
	council?: CouncilConfig;
	routines?: RoutinesConfig;
	/** herdr switch: `{}` enables herdr/taskSpec and [TASK] sweep (`bin` overrides path). */
	herdr?: { bin?: string };
	/** Extra arguments for the local herdr worker omp (`herdr agent start … -- <args>`), e.g. `["--prewalk"]`. Not applied to `omp -p` simple dispatch nor to remote hosts (those use `dispatchHosts.<h>.ompArgs`). */
	workerOmpArgs?: string[];
	/** The agy (Antigravity CLI) [TASK] worker trial (`taskSpec.worker: "agy"`): `model` is the agy model id, `args` extra agy arguments after the bot's own. Absent → `worker: "agy"` runs on omp instead. */
	workerAgy?: WorkerAgyConfig;
	/** 3-node auto-dispatch pool policy (`defaultAuto`, `probeTimeoutMs`, `probeTtlMs`, `localPenalty`, offload flags). */
	dispatchPool?: DispatchPoolConfig;
	/** Remote dispatch targets for `jabbu_dispatch host=…`: herdr runs on that host over ssh. Needs `herdr`. `ompArgs`: extra arguments for that host's herdr worker omp, resolved by that host's omp settings. */
	dispatchHosts?: Record<string, DispatchHostConfig>;
	/** Records checkout (absolute): [TASK] records go to its `docs/tasks/<id>` (remote: the host's plain `recordsDir`). */
	recordsRepo?: string;
	/** herdr-web-ui task board: `url` is the public board page (card links `<url>?card=<key>` go into dispatch reports), `api` the web UI origin reachable from this host (default `http://127.0.0.1:7317`). Unset → no board links. Needs `herdr`. */
	herdrBoard?: { url: string; api?: string };
	/**
	 * Auto-merge of [TASK]s and work lanes: a local task (never a `dispatchHosts` one) or a closed lane whose
	 * repository shares its git common directory with one of `repos` (absolute, trailing slash dropped), whose risk is
	 * at most `maxRisk` (default L2), and whose outcome stands on at least one passing re-run check without warnings
	 * is merged without a question — a task gets "머지해" from the bot, a lane is landed by the core
	 * (`src/lanes/land.ts`). Unset → every reached task and closed lane waits for the owner. Works without `herdr`
	 * (lanes); the [TASK] sweep itself only runs with it. `review` (lanes, and [TASK]s in the `confident` band): before an auto-merge a fresh read-only
	 * `omp -p --model <model>` reviews the claim commit's diff against the lane's spec, and only its `CLEAR` receipt
	 * for that commit lets the lane merge unasked (`timeoutMs` default 600000, at most 1800000). Unset → no review.
	 * `review.confident` (`{ maxRisk, minConfidence }`): a lane whose explicit risk is above `maxRisk` and at most
	 * `confident.maxRisk` (which must be above `maxRisk`) is reviewed too, and merges unasked when its `CLEAR` receipt
	 * carries a confidence of at least `minConfidence` (0 < x ≤ 1). A lane without a risk is never in that band. A local
	 * [TASK] in that band gets the same review of its branch tip, then `qa`, then the core's landing (src/tasks/gate.ts);
	 * a task at or below `maxRisk` is never reviewed. Turn `review` on alone first and watch the confidences for two
	 * weeks, then add `confident`.
	 * `qa` (`{ minRisk, overlay, model, timeoutMs }`): a reviewed lane or banded [TASK] at `minRisk` (default L3) or above is
	 * also run once by `omp -p --model <model>` under the `overlay` omp yml (absolute, an existing file) in a detached
	 * copy of its claim commit, and only that commit's `PASS` receipt lets it merge unasked (`timeoutMs` default
	 * 600000, at most 1800000). Unset → no QA.
	 */
	taskAutoLand?: {
		repos: string[];
		maxRisk?: TaskRisk;
		review?: { model: string; timeoutMs?: number; confident?: LaneReviewConfident };
		qa?: { minRisk?: TaskRisk; overlay: string; model: string; timeoutMs?: number };
	};
	/**
	 * Work lanes. `models`: the model (`provider/id`) of each tier the session may pick when it starts a lane
	 * (`jabbu_work_start` `model`); a tier left out cannot be picked. `land`: how each repository's lanes land.
	 * `maxConcurrent`: lanes open at once (default `DEFAULT_MAX_LANES`), read at every lane start.
	 */
	lanes?: { models?: LaneModelTiers; land?: Record<string, LaneLandRepoConfig>; maxConcurrent?: number };
	/** Named conversation presets (`config.json` `presets`): a chat origin picks one with `!preset`/`jabbu_set_preset`, a thread inherits its channel's. */
	presets?: Record<string, PresetConfig>;
	/** Post "재시작 중" / "다시 연결됨" / "재시작 취소" notices to recently active conversations; default true. */
	restartNotice?: boolean;
	/** Once a day ask the checkout's `origin` for a newer stable release and tell the owner once per version; default true. */
	releaseNotice?: boolean;
	/** Prepend channel-scoped recall of earlier conversation rows to a turn prompt that points at the past. Default true. */
	recallEnabled?: boolean;
	/**
	 * Work-unit result notes for the wiki (`src/wiki`): `client` is the wiki client root holding `integrations/omp/omp-wiki-session-note.py`,
	 * `agentDir` the omp agent dir whose `wiki-outbox/` it drains (default `~/.omp/agent`), `repos` limits the notes to
	 * work in those repositories. Absent = no note is written.
	 */
	wikiNotes?: { client: string; agentDir?: string; repos?: string[]; turns?: boolean };
	/** Host tools (`jabbu_*`). `extraForbiddenPaths`: paths (`~/…` or absolute) the file tools refuse on top of the built-in list, matched the same way (symlinks resolved, everything under them included). `extraDenyCommands`: owner fnmatch command globs enforced fail-closed ahead of approval cards, queues, agy worker settings, and `[check: command …]` signals. */
	hostTools?: { extraForbiddenPaths?: string[]; extraDenyCommands?: string[] };
	/**
	 * Read-only status page of `jabbu-pocket dashboard` (a separate process; `--port`/`--bind` override). `bind` must be a
	 * loopback address; the default is 127.0.0.1. Absent = the command needs `--port`. `herdrWebUrl` is herdr-web-ui's
	 * address for the agent board's "herdr에서 답하기" links (absent = no link). `opsStatus` is a command printing the
	 * ops-status JSON for the system view's "호스트 점검" card (absent = no card, no command run);
	 * `url` links the card head. `usageLimits` lists the commands of the "모델 한도" card (`omp`: argv per provider, `agy`: one argv, `agyAccount`: argv printing the agy account label, `agyAccountsDir`: multi-account dir; absent = no card, no command run). `peerHomes`: other installs (`name` one word, no `:`; `home` absolute, or `~/…` when `ssh` is set)
	 * whose enabled monitors the monitors view lists read-only beside this install's own. A peer with `ssh` (`alias` or
	 * `user@host`) lives on another host: its bot health, 24h turn count and omp RPC sessions are probed over ssh and its
	 * local filesystem is never read; a peer without `ssh` shares this host and is read locally.
	 */
	dashboard?: {
		port: number;
		bind?: "127.0.0.1" | "::1";
		herdrWebUrl?: string;
		/** Extra `Host` names the page answers (a tunnel's public name); `localhost`, `127.0.0.1` and `::1` always pass. */
		allowedHosts?: string[];
		opsStatus?: { command: string[]; url?: string };
		usageLimits?: DashboardUsageLimitsConfig;
		peerHomes?: Array<{ name: string; home: string; ssh?: string }>;
		channelNames?: Record<string, string>;
	};
	/** `jabbu-pocket apply` (CLI only). `codeRollback`: code fate when a failed apply's config rollback fails too; see `CodeRollbackMode`. */
	apply?: { codeRollback?: CodeRollbackMode };
}

/** An ssh alias or `user@host`: never starts with `-` (no option injection), no spaces or shell characters. */
export const OFFSITE_SSH = /^([A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Absolute or `~/` path of plain characters, so it can sit unquoted in the remote shell command. */
export const OFFSITE_DIR = /^(\/|~\/)[A-Za-z0-9._+=@%:/-]+$/;

/**
 * The one `offsite.remoteDir` predicate for config load and the off-site run: `OFFSITE_DIR`, no `..` segment
 * (`a..b` is a plain name), and something left besides `/` or `~` once repeated and trailing slashes go.
 */
export function isOffsiteDir(dir: string): boolean {
	if (!OFFSITE_DIR.test(dir) || dir.split("/").some((part) => part === "..")) return false;
	const collapsed = dir.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
	return collapsed !== "" && collapsed !== "~";
}

function isValidCommandGlobSyntax(pattern: string): boolean {
	if (pattern.length === 0 || pattern.length > 256 || /\p{Cc}/u.test(pattern)) return false;
	const lower = pattern.toLowerCase();
	for (let i = 0; i < lower.length; ) {
		if (lower.charAt(i) !== "[") {
			i += 1;
			continue;
		}
		let j = i + 1;
		if (lower.charAt(j) === "!" || lower.charAt(j) === "^") j += 1;
		let count = 0;
		while (j < lower.length && lower.charAt(j) !== "]") {
			const startCode = lower.charCodeAt(j);
			if (j + 2 < lower.length && lower.charAt(j + 1) === "-" && lower.charAt(j + 2) !== "]") {
				if (startCode > lower.charCodeAt(j + 2)) return false;
				j += 3;
			} else {
				j += 1;
			}
			count += 1;
		}
		if (j >= lower.length || count === 0) return false;
		i = j + 1;
	}
	return true;
}

export const HOME_MODE = 0o700;
export const SECRET_MODE = 0o600;
/** `taskAutoLand.review.timeoutMs`: default of one lane review run. */
export const LANE_REVIEW_TIMEOUT_MS = 600_000;

export function defaultHomeDir(env: Record<string, string | undefined> = process.env): string {
	// An empty value is "unset", never "" (which `resolve` would turn into the current directory).
	const raw = env.JABBU_HOME;
	if (!raw) return join(homedir(), ".jabbu");
	if (raw === "~") return homedir();
	if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
	// A relative value would resolve against the process cwd (and "~other/…" is never expanded): refuse it.
	if (!isAbsolute(raw)) throw new ConfigError("home_relative", "JABBU_HOME", "JABBU_HOME must be absolute");
	return raw;
}

function modeString(mode: number): string {
	return `0${(mode & 0o777).toString(8)}`;
}

/** `channels`: `discord` (leftover `slack` or `teams` is refused with the removal note; the removed `web` is warned and ignored); `discord` is required. */
function parseChannels(
	configPath: string,
	root: Record<string, unknown>,
	home: string,
	warnings: ConfigWarning[],
): ChannelsConfig {
	for (const key of SLACK_KEYS) {
		if (root[key] !== undefined) slackRemoved(configPath, key === "slack" ? "channels.slack" : key);
	}
	const channels = asRecord(root.channels ?? {});
	if (channels === undefined) invalid(configPath, "channels");
	for (const key of Object.keys(channels)) {
		if (key === "slack") slackRemoved(configPath, "channels.slack");
		if (key === "teams") {
			throw new ConfigError("config_invalid", configPath, "field=channels.teams (Teams 채널은 제거됨: discord만)");
		}
		if (key === "web") warnings.push({ field: `channels.${key}`, reason: "unknown_key" });
		else if (key !== "discord") invalid(configPath, `channels.${key}`);
	}
	if (channels.discord === undefined) invalid(configPath, "channels");
	return { discord: parseDiscordChannel(configPath, channels.discord, home) };
}

/** A Discord id (snowflake): 17–20 digits. */
const SNOWFLAKE = /^[0-9]{17,20}$/;
const DISCORD_KEYS: Record<string, true> = {
	ownerUserId: true,
	botTokenFile: true,
	applicationId: true,
	guildIds: true,
	mentionFreeChannels: true,
	inlineReplyChannels: true,
	requireMention: true,
	idleThreadArchive: true,
	laneChannelId: true,
	logChannelId: true,
	escalationChannelId: true,
	alertChannelId: true,
	laneForumId: true,
	displayName: true,
	peerBots: true,
};

function parseIdleThreadArchive(configPath: string, value: unknown): IdleThreadArchiveConfig | undefined {
	if (value === undefined) return undefined;
	const record = asRecord(value);
	if (record === undefined) invalid(configPath, "channels.discord.idleThreadArchive");
	for (const key of Object.keys(record)) {
		if (key !== "hours" && key !== "dryRun") invalid(configPath, `channels.discord.idleThreadArchive.${key}`);
	}
	const hours = record.hours;
	if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 23)
		invalid(configPath, "channels.discord.idleThreadArchive.hours");
	const dryRun = record.dryRun;
	if (dryRun !== undefined && typeof dryRun !== "boolean")
		invalid(configPath, "channels.discord.idleThreadArchive.dryRun");
	return { hours, ...(dryRun === undefined ? {} : { dryRun }) };
}

function parseDiscordChannel(configPath: string, value: unknown, home: string): DiscordChannelConfig {
	const record = asRecord(value);
	if (record === undefined) invalid(configPath, "channels.discord");
	for (const key of Object.keys(record)) {
		if (!Object.hasOwn(DISCORD_KEYS, key) && !isAwayKey(key)) invalid(configPath, `channels.discord.${key}`);
	}
	const snowflake = (key: string): string => {
		const id = record[key];
		if (typeof id !== "string" || !SNOWFLAKE.test(id)) invalid(configPath, `channels.discord.${key}`);
		return id;
	};
	const snowflakes = (key: string): string[] | undefined => {
		const ids = record[key];
		if (ids === undefined) return undefined;
		if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !SNOWFLAKE.test(id))) {
			invalid(configPath, `channels.discord.${key}`);
		}
		return [...(ids as string[])];
	};
	const ownerUserId = snowflake("ownerUserId");
	const botTokenFile = resolve(
		home,
		requiredString(configPath, record, "botTokenFile", "channels.discord.botTokenFile"),
	);
	const applicationId = snowflake("applicationId");
	const guildIds = snowflakes("guildIds");
	const mentionFreeChannels = snowflakes("mentionFreeChannels");
	const inlineReplyChannels = snowflakes("inlineReplyChannels");
	const laneChannelId = record.laneChannelId === undefined ? undefined : snowflake("laneChannelId");
	const logChannelId = record.logChannelId === undefined ? undefined : snowflake("logChannelId");
	const escalationChannelId = record.escalationChannelId === undefined ? undefined : snowflake("escalationChannelId");
	const alertChannelId = record.alertChannelId === undefined ? undefined : snowflake("alertChannelId");
	// Inbound in the log channel is dropped, so it cannot also be where cards are answered, lanes open, chats run or
	// alerts are answered.
	if (
		logChannelId !== undefined &&
		(logChannelId === escalationChannelId ||
			logChannelId === alertChannelId ||
			logChannelId === laneChannelId ||
			mentionFreeChannels?.includes(logChannelId) === true ||
			inlineReplyChannels?.includes(logChannelId) === true)
	) {
		invalid(configPath, "channels.discord.logChannelId");
	}
	const laneForumId = parseLaneForumId(configPath, record);
	const requireMention = record.requireMention;
	if (requireMention !== undefined && typeof requireMention !== "boolean")
		invalid(configPath, "channels.discord.requireMention");
	const idleThreadArchive = parseIdleThreadArchive(configPath, record.idleThreadArchive);
	const displayName = record.displayName;
	if (
		displayName !== undefined &&
		(typeof displayName !== "string" || displayName.length < 1 || displayName.length > 32)
	) {
		invalid(configPath, "channels.discord.displayName");
	}
	const peerBots = parsePeerBots(configPath, record.peerBots, ownerUserId);
	return {
		ownerUserId,
		botTokenFile,
		applicationId,
		...(guildIds === undefined ? {} : { guildIds }),
		...(mentionFreeChannels === undefined ? {} : { mentionFreeChannels }),
		...(inlineReplyChannels === undefined ? {} : { inlineReplyChannels }),
		...(requireMention === undefined ? {} : { requireMention }),
		...(idleThreadArchive === undefined ? {} : { idleThreadArchive }),
		...(laneChannelId === undefined ? {} : { laneChannelId }),
		...(logChannelId === undefined ? {} : { logChannelId }),
		...(escalationChannelId === undefined ? {} : { escalationChannelId }),
		...(alertChannelId === undefined ? {} : { alertChannelId }),
		...(laneForumId === undefined ? {} : { laneForumId }),
		...(displayName === undefined ? {} : { displayName }),
		...(peerBots === undefined ? {} : { peerBots }),
		...awayOf(configPath, record),
	};
}

/**
 * The realpath of `path`, or of its deepest existing ancestor with the missing rest appended (it may not exist yet).
 * `undefined` when a symlink loop (ELOOP) makes it unresolvable: such a path can never be created or used.
 */
function realOrPending(path: string, depth = 0): string | undefined {
	if (depth >= 40) return undefined;
	const absolute = resolve(path);
	try {
		return realpathSync(absolute);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ELOOP") return undefined;
		try {
			if (lstatSync(absolute).isSymbolicLink())
				return realOrPending(resolve(dirname(absolute), readlinkSync(absolute)), depth + 1);
			// catch-ok: not a readable link here; fall through to resolve the parent directory
		} catch {}
		const parent = dirname(absolute);
		if (parent === absolute) return absolute;
		const resolved = realOrPending(parent, depth);
		return resolved === undefined ? undefined : join(resolved, basename(absolute));
	}
}

/** Whether `child` is `parent` or lies below it (both already resolved). */
function within(parent: string, child: string): boolean {
	const rel = relative(parent, child);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Whether `workspaceDir` is the home, `config.json` or `secrets/` (or inside one), or holds the home or `secrets/`
 * below it, compared by realpath (qa-j #6/#1: a symlinked workspace or an ancestor of the home): the workspace root
 * would then hold the config or the token files (a procedure file under it could be a secret), or `mkdir` would
 * collide with config.json.
 */
export function workspaceOverlapsHome(homeDir: string, workspaceDir: string): boolean {
	const workspace = realOrPending(workspaceDir);
	const home = realOrPending(homeDir);
	const secrets = realOrPending(join(homeDir, "secrets"));
	const configFile = realOrPending(join(homeDir, "config.json"));
	// A symlink loop leaves nothing to compare (qa-l #3): the workspace cannot be created, so refuse it like an overlap.
	if (workspace === undefined || home === undefined || secrets === undefined || configFile === undefined) return true;
	return (
		within(workspace, home) || within(workspace, secrets) || within(configFile, workspace) || within(secrets, workspace)
	);
}

/** Why `overlay` cannot be handed to omp as `--config`: not a regular file or not readable (qa-l #1/#2), else undefined. */
function overlayProblem(overlay: string): string | undefined {
	try {
		if (!statSync(overlay).isFile()) return "not a file";
		// A procfs "regular file" like /proc/self/mem stats as a file but fails to read.
		const fd = openSync(overlay, "r");
		try {
			readSync(fd, Buffer.alloc(1), 0, 1, 0);
		} finally {
			closeSync(fd);
		}
		return undefined;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ENOENT" ? "not a file" : `unreadable (${code ?? "error"})`;
	}
}

function checkHome(homeDir: string): void {
	let mode: number;
	try {
		const stat = statSync(homeDir);
		if (!stat.isDirectory()) throw new ConfigError("home_missing", homeDir, "not a directory");
		mode = stat.mode;
	} catch (error) {
		if (error instanceof ConfigError) throw error;
		throw new ConfigError("home_missing", homeDir);
	}
	if ((mode & 0o777) !== HOME_MODE) {
		throw new ConfigError("home_permissions", homeDir, `mode=${modeString(mode)} expected=${modeString(HOME_MODE)}`);
	}
}

/** A 0600 secret file's trimmed content (`secret_missing` / `secret_permissions` otherwise). */
function readSecretFile(path: string): string {
	let mode: number;
	try {
		const stat = statSync(path);
		// A FIFO or device in the file's place would block the read below for good.
		if (!stat.isFile()) throw new ConfigError("secret_missing", path, "not a regular file");
		mode = stat.mode;
	} catch (error) {
		if (error instanceof ConfigError) throw error;
		throw new ConfigError("secret_missing", path);
	}
	if ((mode & 0o777) !== SECRET_MODE) {
		throw new ConfigError("secret_permissions", path, `mode=${modeString(mode)} expected=${modeString(SECRET_MODE)}`);
	}
	let value: string;
	try {
		value = readFileSync(path, "utf8").trim();
	} catch {
		throw new ConfigError("secret_missing", path);
	}
	return value;
}

/**
 * Reads the Discord bot token file again (permission check included). Discord tokens carry no fixed prefix, so the
 * only shape check is one non-empty line; a wrong token shows up as gateway close 4004.
 */
export function readDiscordToken(config: JabbuConfig): string {
	const discord = config.channels.discord;
	if (discord === undefined) throw new Error("channels.discord is not configured");
	const value = readSecretFile(discord.botTokenFile);
	if (value === "" || /[\r\n]/.test(value)) {
		throw new ConfigError("config_invalid", discord.botTokenFile, "field=channels.discord.botTokenFile");
	}
	return value;
}

/** A repository entry must be a git work tree with a commit now: a wrong path would otherwise fail mid-turn, long after startup. `boundMs` is how long git may take (tests shorten it). */
export function requireGitRepo(configPath: string, repo: string, field: string, boundMs = 10_000): void {
	let workTree = false;
	try {
		workTree = statSync(join(repo, ".git")).isDirectory() || statSync(join(repo, ".git")).isFile();
	} catch {
		workTree = false;
	}
	if (!workTree) invalid(configPath, field);
	// A repo without a commit never yields a HEAD (qa-l #19): require HEAD to resolve; the 10 s bound stops a wedged git hanging boot before any watchdog exists.
	if (
		spawnSync("git", ["-C", repo, "rev-parse", "--verify", "-q", "HEAD"], { stdio: "ignore", timeout: boundMs })
			.status !== 0
	)
		invalid(configPath, field);
}

/**
 * Loads and validates `<homeDir>/config.json`. Credential-file and workspace paths resolve against the config dir.
 * `checkTokens: false` skips the token files (dashboard); `bootChecks: false` skips the boot-only existence checks (omp overlay, wiki repos) and the git-repo checks for `taskAutoLand.repos` / `lanes.land` keys (live-field reload; callers that report those repos themselves).
 */
/** A CLI's zone: the home's `config.timezone`, or the zone a config without the key gets when there is no usable one. */
export function timezoneOfHome(homeDir: string): string {
	try {
		return loadConfig(homeDir, { checkTokens: false }).timezone;
	} catch {
		return hostTimezone();
	}
}

export function loadConfig(homeDir: string = defaultHomeDir(), options: LoadConfigOptions = {}): JabbuConfig {
	const home = resolve(homeDir);
	checkHome(home);

	const configPath = join(home, "config.json");
	let raw: string;
	try {
		// A FIFO or device would block this synchronous read (the daemon's event loop on a reload) for good.
		const kind = statSync(configPath);
		if (!kind.isFile() && !kind.isDirectory())
			throw Object.assign(new Error("not a regular file"), { code: "ENOTREG" });
		raw = readFileSync(configPath, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") throw new ConfigError("config_missing", configPath);
		throw new ConfigError("config_unreadable", configPath, code ?? "read failed");
	}
	let parsed: unknown;
	// `JSON.parse` silently keeps the last of a duplicated key; scan first so a stale duplicate fails loudly.
	assertNoDuplicateKeys(configPath, raw.replace(/^\uFEFF/, ""));
	try {
		// A Windows editor may save a byte-order mark first; JSON.parse refuses it as an unnamed token.
		parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
	} catch (error) {
		// The parser names what it expected but not where; quoted text can be file content, so it is masked.
		const reason = (error instanceof Error ? error.message : String(error)).replace(/(["'])[^"']{2,}\1/g, "…");
		throw new ConfigError(
			"config_invalid_json",
			configPath,
			`${reason}; look for a trailing comma, a missing comma between keys, or unquoted keys`,
		);
	}

	const root = asRecord(parsed);
	if (!root) invalid(configPath, "<root>");
	if (root.schemaVersion !== 1) invalid(configPath, "schemaVersion");
	// 최상위 `runtime` 키는 제거된 에이전트 런타임의 설정이다: 남아 있으면 조용히 무시하지 않고 거부한다(I12).
	if (root.runtime !== undefined) invalid(configPath, "runtime (제거된 에이전트 런타임 설정: agent는 omp·agy만)");
	const warnings: ConfigWarning[] = [];
	for (const key of Object.keys(root)) if (!ROOT_KEYS.has(key)) warnings.push({ field: key, reason: "unknown_key" });

	const ompExecutable = requiredString(configPath, root, "ompExecutable");
	if (!isAbsolute(ompExecutable)) invalid(configPath, "ompExecutable");
	const workspaceDir = resolve(home, requiredString(configPath, root, "workspaceDir"));
	if (workspaceOverlapsHome(home, workspaceDir)) invalid(configPath, "workspaceDir");
	const ompProfile = optionalString(configPath, root, "ompProfile");
	if (ompProfile !== undefined && !OMP_PROFILE_PATTERN.test(ompProfile)) invalid(configPath, "ompProfile");
	const overlayValue = optionalString(configPath, root, "ompConfigOverlay");
	const ompConfigOverlay = overlayValue === undefined ? undefined : resolve(home, overlayValue);
	const problem = ompConfigOverlay === undefined ? undefined : overlayProblem(ompConfigOverlay);
	if (ompConfigOverlay !== undefined && problem !== undefined && options.bootChecks !== false)
		throw new ConfigError("config_invalid", ompConfigOverlay, `field=ompConfigOverlay ${problem}`);

	const agent = root.agent;
	if (agent !== undefined && agent !== "omp" && agent !== "agy")
		throw new ConfigError("config_invalid", configPath, "field=agent (omp·agy만; claude 에이전트는 제거됨)");
	const agyExecutable = agyExecutableOf(configPath, root);
	const agyAccounts = agyAccountsOf(configPath, root.agyAccounts);

	const timezoneRaw = optionalString(configPath, root, "timezone");
	if (timezoneRaw !== undefined && !isTimezone(timezoneRaw)) invalid(configPath, "timezone");

	const sessionRetentionDays = optionalInt(configPath, root, "sessionRetentionDays", 1, 100_000);
	const maxBundleBytes = optionalInt(configPath, root, "maxBundleBytes", 1);
	const idStart = optionalInt(configPath, root, "idStart", 1, 9_000);
	const idleTimeoutMinutes = optionalInt(configPath, root, "idleTimeoutMinutes", 0);
	const approvalTimeoutMinutes = optionalInt(configPath, root, "approvalTimeoutMinutes", 1, 10_080);
	const coldResumeRotateTokens = optionalInt(configPath, root, "coldResumeRotateTokens", 0);
	const idleKeepResident = root.idleKeepResident;
	if (idleKeepResident !== undefined && typeof idleKeepResident !== "boolean") invalid(configPath, "idleKeepResident");
	const hostSessionCeiling = optionalInt(configPath, root, "hostSessionCeiling", 0);

	const channels = parseChannels(configPath, root, home, warnings);

	const costCap = costCapOf(configPath, root.costCap);
	const turnTimeouts = turnTimeoutsOf(configPath, root.turnTimeouts);
	const quotaGate = quotaGateOf(configPath, root.quotaGate);
	const morningBrief = morningBriefOf(configPath, root.morningBrief);
	const council = councilOf(configPath, root.council);

	const lanes = root.lanes;
	const keptLanes: Record<string, unknown> = {};
	if (lanes !== undefined) {
		const record = asRecord(lanes);
		if (record === undefined) invalid(configPath, "lanes");
		for (const key of Object.keys(record)) {
			const value = record[key];
			if (key === "completionNudges") {
				// Removed (lanes no longer get automatic nudges): an old file still loads, the setting does nothing.
				warnings.push({ field: `lanes.${key}`, reason: "config_key_ignored" });
				continue;
			}
			if (key === "models") checkLaneModels(configPath, value);
			else if (key === "maxConcurrent") {
				// Each open lane is a resident omp session on this host; `hostSessionCeiling` still gates every start.
				if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 64)
					invalid(configPath, "lanes.maxConcurrent");
			} else if (key !== "land") invalid(configPath, `lanes.${key}`);
			keptLanes[key] = key === "land" ? laneLandOf(configPath, value) : value;
			if (key === "land" && options.bootChecks !== false)
				for (const repo of Object.keys(asRecord(value) ?? {})) requireGitRepo(configPath, repo, `lanes.land.${repo}`);
		}
	}

	const peerHopLimit = root.peerHopLimit;
	if (peerHopLimit !== undefined) {
		const record = asRecord(peerHopLimit);
		if (record === undefined) invalid(configPath, "peerHopLimit");
		for (const key of ["turns", "windowMinutes"])
			if (!Number.isSafeInteger(record[key]) || (record[key] as number) < 1) invalid(configPath, `peerHopLimit.${key}`);
		for (const key of Object.keys(record)) {
			if (key !== "turns" && key !== "windowMinutes") invalid(configPath, `peerHopLimit.${key}`);
		}
	}
	let peerSilenceAlert: { minutes: number } | undefined;
	if (root.peerSilenceAlert !== undefined) {
		const record = asRecord(root.peerSilenceAlert);
		if (record === undefined) invalid(configPath, "peerSilenceAlert");
		for (const key of Object.keys(record)) {
			if (key !== "minutes") invalid(configPath, `peerSilenceAlert.${key}`);
		}
		const minutes = record.minutes;
		if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 0 || minutes > PEER_SILENCE_MAX_MINUTES)
			invalid(configPath, "peerSilenceAlert.minutes");
		peerSilenceAlert = { minutes };
	}

	const dispatchPool = dispatchPoolOf(configPath, root.dispatchPool);
	const dispatchHosts = dispatchHostsOf(configPath, root.dispatchHosts, warnings);
	const presets = presetsOf(configPath, home, root.presets, { overlayProblem, ...options, dispatchHosts });
	checkLaneLandRemotes(configPath, keptLanes.land as Record<string, LaneLandRepoConfig> | undefined, dispatchHosts);
	if (root.recordsRepo !== undefined && !isRecordsPath(root.recordsRepo)) invalid(configPath, "recordsRepo");
	const workerOmpArgs = optionalArgList(configPath, root, "workerOmpArgs");
	const workerAgy = workerAgyOf(configPath, root.workerAgy);
	// The agy pool is only built when `agent` is "agy"; with "omp" it would be silently dead.
	if (agent !== "agy" && agyAccounts !== undefined) invalid(configPath, "agent");

	const offsiteRaw = root.offsite;
	let offsite: JabbuConfig["offsite"];
	if (offsiteRaw !== undefined) {
		const record = asRecord(offsiteRaw);
		if (record === undefined || typeof record.ssh !== "string" || !OFFSITE_SSH.test(record.ssh))
			invalid(configPath, "offsite.ssh");
		if (
			typeof record?.remoteDir !== "string" ||
			!OFFSITE_DIR.test(record.remoteDir) ||
			record.remoteDir.split("/").some((part) => part === "..")
		)
			invalid(configPath, "offsite.remoteDir");
		// `~//x` would make scp's path absolute and `//` leave no directory: repeated slashes are collapsed here.
		const remoteDir = (record.remoteDir as string).replace(/\/{2,}/g, "/");
		if (!isOffsiteDir(remoteDir)) warnings.push({ field: "offsite.remoteDir", reason: "unusable" });
		if (record?.keep !== undefined && (!Number.isSafeInteger(record.keep) || (record.keep as number) < 1)) {
			invalid(configPath, "offsite.keep");
		}
		for (const key of Object.keys(record ?? {})) {
			if (key !== "ssh" && key !== "remoteDir" && key !== "keep") invalid(configPath, `offsite.${key}`);
		}
		offsite = {
			ssh: record?.ssh as string,
			remoteDir,
			...(record?.keep === undefined ? {} : { keep: record.keep as number }),
		};
	}

	const herdrBoard = root.herdrBoard;
	if (herdrBoard !== undefined) {
		const record = asRecord(herdrBoard);
		if (record === undefined || typeof record.url !== "string" || !/^https?:\/\/\S+$/.test(record.url))
			invalid(configPath, "herdrBoard.url");
		if (record?.api !== undefined && (typeof record.api !== "string" || !/^https?:\/\/\S+$/.test(record.api)))
			invalid(configPath, "herdrBoard.api");
		for (const key of Object.keys(record ?? {})) {
			if (key !== "url" && key !== "api") invalid(configPath, `herdrBoard.${key}`);
		}
	}

	let taskAutoLand: JabbuConfig["taskAutoLand"];
	if (root.taskAutoLand !== undefined) {
		const record = asRecord(root.taskAutoLand);
		if (record === undefined) invalid(configPath, "taskAutoLand");
		const repos = record.repos;
		if (!Array.isArray(repos) || repos.length === 0) invalid(configPath, "taskAutoLand.repos");
		for (const [i, repo] of repos.entries())
			if (typeof repo !== "string" || !isAbsolute(repo)) invalid(configPath, `taskAutoLand.repos.${i}`);
			else if (options.bootChecks !== false) requireGitRepo(configPath, repo, `taskAutoLand.repos.${i}`);
		const maxRisk = record.maxRisk;
		if (maxRisk !== undefined && !(TASK_RISKS as readonly unknown[]).includes(maxRisk)) {
			invalid(configPath, "taskAutoLand.maxRisk");
		}
		for (const key of Object.keys(record)) {
			if (key === "commitEmails") {
				// Removed (the leak check's author denylist covers it): an old file still loads, the setting does nothing.
				warnings.push({ field: `taskAutoLand.${key}`, reason: "config_key_ignored" });
			} else if (key !== "repos" && key !== "maxRisk" && key !== "review" && key !== "qa")
				invalid(configPath, `taskAutoLand.${key}`);
		}
		let qa: NonNullable<JabbuConfig["taskAutoLand"]>["qa"];
		if (record.qa !== undefined) {
			const qaRecord = asRecord(record.qa);
			if (qaRecord === undefined) invalid(configPath, "taskAutoLand.qa");
			for (const key of Object.keys(qaRecord)) {
				if (key !== "minRisk" && key !== "overlay" && key !== "model" && key !== "timeoutMs") {
					invalid(configPath, `taskAutoLand.qa.${key}`);
				}
			}
			const minRisk = qaRecord.minRisk;
			if (minRisk !== undefined && !(TASK_RISKS as readonly unknown[]).includes(minRisk)) {
				invalid(configPath, "taskAutoLand.qa.minRisk");
			}
			const overlay = qaRecord.overlay;
			if (typeof overlay !== "string" || !isAbsolute(overlay)) invalid(configPath, "taskAutoLand.qa.overlay");
			const overlayIssue = overlayProblem(overlay);
			if (overlayIssue !== undefined && options.bootChecks !== false)
				throw new ConfigError("config_invalid", overlay, `field=taskAutoLand.qa.overlay ${overlayIssue}`);
			const model = qaRecord.model;
			// Like the reviewer: `cursor` is a discovery provider the isolation overlay disables.
			if (typeof model !== "string" || model.trim() === "" || model.trim().startsWith("cursor/")) {
				invalid(configPath, "taskAutoLand.qa.model");
			}
			const timeoutMs = gateTimeoutMs(configPath, qaRecord.timeoutMs, "taskAutoLand.qa.timeoutMs");
			qa = {
				overlay,
				model,
				...(minRisk === undefined ? {} : { minRisk: minRisk as TaskRisk }),
				...(timeoutMs === undefined ? {} : { timeoutMs }),
			};
		}
		let review: NonNullable<JabbuConfig["taskAutoLand"]>["review"];
		if (record.review !== undefined) {
			const reviewRecord = asRecord(record.review);
			if (reviewRecord === undefined) invalid(configPath, "taskAutoLand.review");
			const model = reviewRecord.model;
			// `cursor` is in the reviewer's disabledProviders overlay (its discovery), which also disables that model provider.
			if (typeof model !== "string" || model.trim() === "" || model.trim().startsWith("cursor/")) {
				invalid(configPath, "taskAutoLand.review.model");
			}
			const timeoutMs = gateTimeoutMs(configPath, reviewRecord.timeoutMs, "taskAutoLand.review.timeoutMs");
			for (const key of Object.keys(reviewRecord)) {
				if (key !== "model" && key !== "timeoutMs" && key !== "confident") {
					invalid(configPath, `taskAutoLand.review.${key}`);
				}
			}
			let confident: LaneReviewConfident | undefined;
			if (reviewRecord.confident !== undefined) {
				const confidentRecord = asRecord(reviewRecord.confident);
				if (confidentRecord === undefined) invalid(configPath, "taskAutoLand.review.confident");
				const confidentRisk = confidentRecord.maxRisk;
				// The band starts above `maxRisk`: at or below it the lane already merges on a plain CLEAR.
				if (
					!(TASK_RISKS as readonly unknown[]).includes(confidentRisk) ||
					TASK_RISKS.indexOf(confidentRisk as TaskRisk) <= TASK_RISKS.indexOf((maxRisk ?? "L2") as TaskRisk)
				) {
					invalid(configPath, "taskAutoLand.review.confident.maxRisk");
				}
				const minConfidence = confidentRecord.minConfidence;
				if (
					typeof minConfidence !== "number" ||
					!Number.isFinite(minConfidence) ||
					minConfidence <= 0 ||
					minConfidence > 1
				) {
					invalid(configPath, "taskAutoLand.review.confident.minConfidence");
				}
				for (const key of Object.keys(confidentRecord)) {
					if (key !== "maxRisk" && key !== "minConfidence") invalid(configPath, `taskAutoLand.review.confident.${key}`);
				}
				confident = { maxRisk: confidentRisk as TaskRisk, minConfidence };
			}
			review = {
				model,
				...(timeoutMs === undefined ? {} : { timeoutMs }),
				...(confident === undefined ? {} : { confident }),
			};
		}
		taskAutoLand = {
			repos: (repos as string[]).map((repo) => repo.replace(/(?<=.)\/+$/, "")),
			...(maxRisk === undefined ? {} : { maxRisk: maxRisk as TaskRisk }),
			...(review === undefined ? {} : { review }),
			...(qa === undefined ? {} : { qa }),
		};
	}

	const herdr = herdrOf(configPath, root.herdr, dispatchHosts, herdrBoard, workerOmpArgs, workerAgy);

	const restartNotice = optionalBool(configPath, root, "restartNotice");
	const recallEnabled = optionalBool(configPath, root, "recallEnabled");
	const releaseNotice = optionalBool(configPath, root, "releaseNotice");
	const hostToolsRaw = root.hostTools;
	let hostTools: JabbuConfig["hostTools"];
	if (hostToolsRaw !== undefined) {
		const record = asRecord(hostToolsRaw);
		if (record === undefined) invalid(configPath, "hostTools");
		for (const key of Object.keys(record)) {
			if (key !== "extraForbiddenPaths" && key !== "extraDenyCommands") invalid(configPath, `hostTools.${key}`);
		}
		const extra = record.extraForbiddenPaths;
		if (extra !== undefined) {
			if (!Array.isArray(extra)) invalid(configPath, "hostTools.extraForbiddenPaths");
			// `~/…` resolves against the user's home where it is checked; anything else must be absolute.
			extra.forEach((path: unknown, i: number) => {
				if (typeof path !== "string" || !(path.startsWith("~/") || isAbsolute(path)) || /\p{Cc}/u.test(path)) {
					invalid(configPath, `hostTools.extraForbiddenPaths.${i}`);
				}
			});
		}
		const denyRaw = record.extraDenyCommands;
		let extraDenyCommands: string[] | undefined;
		if (denyRaw !== undefined) {
			if (!Array.isArray(denyRaw)) invalid(configPath, "hostTools.extraDenyCommands");
			extraDenyCommands = denyRaw.map((cmd: unknown, i: number) => {
				if (typeof cmd !== "string" || /\p{Cc}/u.test(cmd)) invalid(configPath, `hostTools.extraDenyCommands.${i}`);
				const trimmed = cmd.trim();
				if (!isValidCommandGlobSyntax(trimmed)) invalid(configPath, `hostTools.extraDenyCommands.${i}`);
				return trimmed;
			});
		}
		hostTools = {
			...(extra === undefined ? {} : { extraForbiddenPaths: extra as string[] }),
			...(extraDenyCommands === undefined ? {} : { extraDenyCommands }),
		};
	}

	const wikiNotesRaw = root.wikiNotes;
	let wikiNotes: { client: string; agentDir?: string; repos?: string[]; turns?: boolean } | undefined;
	if (wikiNotesRaw !== undefined) {
		const record = asRecord(wikiNotesRaw);
		if (record === undefined) invalid(configPath, "wikiNotes");
		for (const key of Object.keys(record)) {
			if (!["client", "agentDir", "repos", "turns"].includes(key)) invalid(configPath, `wikiNotes.${key}`);
		}
		const { client, agentDir, repos, turns } = record;
		if (turns !== undefined && typeof turns !== "boolean") invalid(configPath, "wikiNotes.turns");
		if (typeof client !== "string" || client.trim() === "" || /\p{Cc}/u.test(client)) {
			invalid(configPath, "wikiNotes.client");
		}
		if (
			agentDir !== undefined &&
			(typeof agentDir !== "string" || agentDir.trim() === "" || /\p{Cc}/u.test(agentDir))
		) {
			invalid(configPath, "wikiNotes.agentDir");
		}
		if (
			repos !== undefined &&
			(!Array.isArray(repos) ||
				repos.some((repo) => typeof repo !== "string" || repo.trim() === "" || /\p{Cc}/u.test(repo)))
		) {
			invalid(configPath, "wikiNotes.repos");
		}
		// Only `~` and `~/…` mean this user's home; `~other/x` must not be re-read as a directory under it.
		const home = (path: string, field: string): string => {
			if (path === "~" || path.startsWith("~/")) return resolve(join(homedir(), path.slice(1)));
			// A relative path would be read against the daemon's cwd, which is not the bot's home.
			if (path.startsWith("~") || !isAbsolute(path)) invalid(configPath, `wikiNotes.${field}`);
			return resolve(path);
		};
		wikiNotes = { client: home(client as string, "client") };
		if (agentDir !== undefined) wikiNotes.agentDir = home(agentDir as string, "agentDir");
		if (turns !== undefined) wikiNotes.turns = turns as boolean;
		if (repos !== undefined) {
			wikiNotes.repos = (repos as string[]).map((repo) => home(repo, "repos"));
			if (options.bootChecks !== false)
				for (const repo of wikiNotes.repos) requireGitRepo(configPath, repo, "wikiNotes.repos");
		}
	}

	const applyRaw = root.apply;
	let apply: NonNullable<JabbuConfig["apply"]> | undefined;
	if (applyRaw !== undefined) {
		const record = asRecord(applyRaw);
		if (record === undefined) invalid(configPath, "apply");
		for (const key of Object.keys(record)) if (key !== "codeRollback") invalid(configPath, `apply.${key}`);
		const mode = record.codeRollback;
		if (mode !== undefined && !CODE_ROLLBACK_MODES.some((known) => known === mode)) {
			invalid(configPath, "apply.codeRollback");
		}
		apply = mode === undefined ? {} : { codeRollback: mode as CodeRollbackMode };
	}

	const dashboard = root.dashboard;
	let dashboardUsageLimits: DashboardUsageLimitsConfig | undefined;
	if (dashboard !== undefined) {
		const record = asRecord(dashboard);
		if (record === undefined) invalid(configPath, "dashboard");
		if (!Number.isInteger(record.port) || (record.port as number) < 1 || (record.port as number) > 65535) {
			invalid(configPath, "dashboard.port");
		}
		if (record.bind !== undefined && record.bind !== "127.0.0.1" && record.bind !== "::1") {
			invalid(configPath, "dashboard.bind");
		}
		if (
			record.herdrWebUrl !== undefined &&
			(typeof record.herdrWebUrl !== "string" || !/^https?:\/\/\S+$/.test(record.herdrWebUrl))
		) {
			invalid(configPath, "dashboard.herdrWebUrl");
		}
		if (record.allowedHosts !== undefined && !validAllowedHosts(record.allowedHosts)) {
			invalid(configPath, "dashboard.allowedHosts");
		}
		if (record.usageLimits !== undefined) dashboardUsageLimits = usageLimitsOf(configPath, record.usageLimits);
		validateDashboardExtras(configPath, record);
	}

	const config: JabbuConfig = {
		schemaVersion: 1,
		homeDir: home,
		configPath,
		channels,
		ompExecutable,
		workspaceDir,
		timezone: timezoneRaw ?? hostTimezone(),
	};
	const { model, thinking } = modelThinkingOf(configPath, root, agent as string | undefined, warnings);
	if (model !== undefined) config.model = model;
	if (thinking !== undefined) config.thinking = thinking;
	if (warnings.length > 0) config.warnings = warnings;
	if (agent !== undefined) config.agent = agent;
	const promptLanguage = promptLanguageOf(configPath, root.promptLanguage);
	if (promptLanguage !== undefined) config.promptLanguage = promptLanguage;
	if (agyExecutable !== undefined) config.agyExecutable = agyExecutable;
	if (agyAccounts !== undefined) config.agyAccounts = agyAccounts;
	if (ompProfile !== undefined) config.ompProfile = ompProfile;
	if (ompConfigOverlay !== undefined) config.ompConfigOverlay = ompConfigOverlay;
	if (sessionRetentionDays !== undefined) config.sessionRetentionDays = sessionRetentionDays;
	if (offsite !== undefined) config.offsite = offsite;
	const plain = { maxBundleBytes, idleTimeoutMinutes, idleKeepResident, idStart, hostSessionCeiling };
	if (approvalTimeoutMinutes !== undefined) config.approvalTimeoutMinutes = approvalTimeoutMinutes;
	for (const [key, value] of Object.entries(plain)) if (value !== undefined) Object.assign(config, { [key]: value });
	for (const [k, v] of Object.entries({ restartNotice, recallEnabled, releaseNotice }))
		if (v !== undefined) config[k as "restartNotice"] = v;
	if (coldResumeRotateTokens !== undefined) config.coldResumeRotateTokens = coldResumeRotateTokens;
	if (peerHopLimit !== undefined) config.peerHopLimit = peerHopLimit as { turns: number; windowMinutes: number };
	if (peerSilenceAlert !== undefined) config.peerSilenceAlert = peerSilenceAlert;
	for (const [key, value] of Object.entries({
		costCap,
		turnTimeouts,
		quotaGate,
		morningBrief,
		council,
		routines: routinesOf(configPath, root.routines),
	}))
		if (value !== undefined) Object.assign(config, { [key]: value });
	if (hostTools !== undefined) config.hostTools = hostTools;
	if (wikiNotes !== undefined) config.wikiNotes = wikiNotes;
	if (apply !== undefined) config.apply = apply;
	if (dashboard !== undefined) {
		const dash = dashboard as NonNullable<JabbuConfig["dashboard"]>;
		config.dashboard = dashboardUsageLimits === undefined ? dash : { ...dash, usageLimits: dashboardUsageLimits };
	}
	if (herdr !== undefined) config.herdr = herdr;
	if (dispatchPool !== undefined) config.dispatchPool = dispatchPool;
	if (dispatchHosts !== undefined) config.dispatchHosts = dispatchHosts;
	if (presets !== undefined) config.presets = presets;
	if (workerOmpArgs !== undefined) config.workerOmpArgs = workerOmpArgs;
	if (workerAgy !== undefined) config.workerAgy = workerAgy;
	if (root.recordsRepo !== undefined) config.recordsRepo = root.recordsRepo as string;
	if (herdrBoard !== undefined) config.herdrBoard = herdrBoard as { url: string; api?: string };
	if (taskAutoLand !== undefined) config.taskAutoLand = taskAutoLand;
	if (lanes !== undefined) config.lanes = keptLanes as NonNullable<JabbuConfig["lanes"]>;

	if (options.checkTokens !== false) {
		// Fail at startup on permissions/prefix/shape; values are discarded here.
		if (config.channels.discord !== undefined) readDiscordToken(config);
	}
	return config;
}
