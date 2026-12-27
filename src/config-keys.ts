// Every `config.json` key, declared once: its place in `LIVE`, `RESTART` or `CLI` is its reload class (I12),
// and its rule gives the type in `JabbuConfig`, the check, the error field and the default. Absent keys stay absent
// unless declared with `need` or `orElse`. A removed key is `removed` (refused) or `ignored` (warned), never dropped silently.
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { validAllowedHosts } from "./allowed-hosts";
import { overlayProblem, requireGitRepo, workspaceConflict } from "./config-files";
import {
	asRecord,
	bool,
	type ConfigContext,
	ConfigError,
	type ConfigWarning,
	check,
	ignored,
	int,
	invalid,
	is,
	type Loaded,
	list,
	mapOf,
	match,
	need,
	obj,
	oneOf,
	orElse,
	positive,
	type Rule,
	removed,
	type Spec,
	text,
	to,
	type Value,
} from "./config-schema";
import { CronError, nextFire, parseCron } from "./cron";
import { LANE_RISKS } from "./lane-meta-deps";
import { PROMPT_LANGUAGES } from "./prompt-language";
import { SHELL_SAFE_PATH } from "./ref-safety";
import { hostTimezone, isTimezone } from "./time";

/** Note on the removed herdr agent board (`herdrBoard`, `dashboard.herdrWebUrl`). */
const HERDR_BOARD_REMOVED = "제거된 herdr 에이전트 보드 설정: 키를 지운다";
/** Note on the removed herdr worker runtime (root `herdr`, `dispatchHosts.<h>.herdrBin`, `dispatchHosts.<h>.runtime: "herdr"`). */
const HERDR_RUNTIME_REMOVED = '제거된 herdr 워커 런타임 설정: 키를 지운다 (원격 호스트는 runtime "ssh-omp")';
/** Note on the removed TASK worker settings (root `workerOmpArgs`, `workerAgy`, `dispatchHosts.<h>.recordsDir`, `dispatchHosts.<h>.branchRules`). */
const TASK_CONFIG_REMOVED = "제거된 TASK 워커 설정: 키를 지운다 (긴 구현은 작업 레인)";
const SLACK_REMOVED = "Slack 채널은 제거됨: discord만";

// Shared value shapes.

/** A Discord id (snowflake): 17–20 digits. */
const snowflake = match(/^[0-9]{17,20}$/);
/**
 * `provider/id`: a non-empty provider before the first `/`, then a non-empty id that may itself hold `/`
 * (proxy providers expose ids like `gemini-web/gemini-4-neon`); no whitespace/control chars. The runtime
 * `setModel` (`rpc-driver.ts`, `agy-driver.ts`) splits on the first `/` the same way.
 */
const model = match(/^[^/\s\p{Cc}]+\/[^\s\p{Cc}]+$/u);
/**
 * `provider/id` or a bare id, which omp also accepts: it lists provider-less models (`doctor.test.ts` pins `local-y`),
 * and `run.ts` passes a bare model through as-is.
 */
const TOP_MODEL = /^[^/\s\p{Cc}]+(\/[^\s\p{Cc}]+)?$/u;
/** The model (`provider/id`) of each tier; a tier left out cannot be picked. */
const laneModels = obj({ high: model, middle: model, low: model });
/** omp's own profile name rule (`OMP_PROFILE`). */
const ompProfile = match(/^[a-z0-9][a-z0-9._-]{0,63}$/);
/** An ssh target (`alias` or `user@host`) usable unquoted in an ssh argv: no leading `-` (option injection), no whitespace or control characters. */
const sshTarget = match(/^[^\s-][^\s\p{Cc}]*$/u);
const absolute = text(isAbsolute);
const notBlank = match((value) => value.trim() !== "");
/** A non-empty argv started as written: no empty part, no control character. */
const argv = list(match(/^\P{Cc}+$/u), { min: 1 });
/** Absolute, shell-inert, no `..`. */
const isRecordsPath = (path: string): boolean => SHELL_SAFE_PATH.test(path) && !path.includes("..");
const recordsPath = match(isRecordsPath);
export const trimTrailing = (path: string): string => path.replace(/(?<=.)\/+$/, "");
export const MEMORY_LIMIT = /^[1-9]\d*[KMG]$/;

/**
 * A path of this user: absolute, `~` or `~/…`. `~other/x` must not be re-read as a directory under this home, and a
 * relative path would be read against the daemon's cwd, which is not the bot's home.
 */
const userPath = to(text(/^(\/|~$|~\/)/), (path) =>
	resolve(path.startsWith("~") ? join(homedir(), path.slice(1)) : path),
);
/** An omp `--config` file, resolved against the bot home; it must be readable at boot. */
const overlay = to(text(), (value, field, ctx) => {
	const path = resolve(ctx.home, value);
	const problem = ctx.boot ? overlayProblem(path) : undefined;
	if (problem !== undefined) throw new ConfigError("config_invalid", path, `field=${field} ${problem}`);
	return path;
});
/** A `path` that must be a repository with a commit at boot. */
const repository = (path: Rule<string>): Rule<string> =>
	to(path, (repo, field, ctx) => {
		if (ctx.boot) requireGitRepo(ctx.path, repo, field);
		return repo;
	});

/** `lanes.models` / `thinking` values that load without a warning for `agent: "omp"` (or unset): the documented union (`docs/guide.md`) plus `auto`, a live omp selector (`src/omp/driver.ts`). */
export const OMP_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"] as const;
/** `thinking` levels the agy driver accepts (`thought_level` values of agy 1.5.16; a model may offer fewer, or none). */
export const AGY_THINKING_LEVELS = ["low", "medium", "high", "xhigh"] as const;

// `channels.discord`

/** One configured peer bot: its Discord user id, the name logs and prompts use, and the argv that wakes it. */
const peerBot = obj(
	{
		userId: need(snowflake),
		name: need(text((name) => name.length <= 32)),
		/** Run without a shell, argv exactly as written, when a live server post mentions this peer; absent: never woken. */
		wakeCommand: list(
			match((arg) => arg.trim() !== "" && arg.length <= 512 && !arg.includes("\0")),
			{ min: 1, max: 16 },
		),
	},
	{ blame: "userId", unknown: "last" },
);
export type PeerBotConfig = Value<typeof peerBot>;

/** The `channels.discord` keys a reload applies live: the owner's connection policy, not a startup resource. */
export const LIVE_DISCORD = {
	/** Servers whose messages are taken; absent: every server the bot is in. DMs are not affected. */
	// An empty list restricts nothing (docs/discord.md): the adapter reads only an absent one that way.
	guildIds: to(list(snowflake), (ids) => (ids.length === 0 ? undefined : ids)),
	/** Channel ids where the owner's root messages are answered without a mention. */
	mentionFreeChannels: list(snowflake),
	/** In a server channel only a mention addresses the bot. Default false. */
	requireMention: bool,
	/** 봇이 만든 스레드를 `hours`시간 동안 조용하면 보관한다. 없으면 보관 스윕이 돌지 않는다. */
	idleThreadArchive: obj({
		/** 정수 1~23. Discord 자동 보관 기본(24시간)보다 짧은 유휴 시간. */
		hours: need(int(1, 23)),
		/** true면 보관하지 않고 후보만 로그에 남긴다. */
		dryRun: bool,
	}),
};

/** `channels.discord`: the daemon talks on Discord (Gateway + REST with the bot token). */
const discord = check(
	obj({
		/** The owner's Discord user id; only this user's messages are taken. */
		ownerUserId: need(snowflake),
		/** Absolute, resolved against the config directory; one line, mode 0600. */
		botTokenFile: need(to(text(), (path, _field, ctx) => resolve(ctx.home, path))),
		applicationId: need(snowflake),
		...LIVE_DISCORD,
		/** Server channels where the owner's root messages get a reply in the channel body (no thread) unless a thread is asked for. */
		inlineReplyChannels: list(snowflake),
		/** Server text channel where lanes asked for from the Discord DM open (a DM has no threads); absent: no DM lanes. */
		laneChannelId: snowflake,
		/**
		 * Server text channel of the Discord #log ledger: completion reports of Discord conversations and lanes are copied
		 * there and nothing said there (or in its threads) becomes a turn. Never a lane, escalation or mention-free channel.
		 */
		logChannelId: snowflake,
		/** Server text channel that receives the approval cards of Discord requests; absent: the asking conversation. */
		escalationChannelId: snowflake,
		/** Server text channel for owner alerts (gate, failing/stalled turns, stuck dispatch, limits, monitors); absent: owner home. */
		alertChannelId: snowflake,
		/** The bot's global display name, applied once at daemon start (`PATCH /users/@me`); 1-32 characters, a server nickname wins. */
		displayName: text((name) => name.length <= 32),
		/** Peer bots whose server channel messages that mention this bot are taken as review requests. */
		peerBots: list(peerBot, { at: true }),
		awayAfter: ignored(),
		awayChannelIds: ignored(),
		laneForumId: ignored(),
	}),
	(d) => {
		// Inbound in the log channel is dropped, so it cannot also be where cards are answered, lanes open, chats run or
		// alerts are answered.
		const used = [d.escalationChannelId, d.alertChannelId, d.laneChannelId].concat(
			d.mentionFreeChannels,
			d.inlineReplyChannels,
		);
		if (d.logChannelId !== undefined && used.includes(d.logChannelId)) return "logChannelId";
		// The owner is never a peer: a peer message carries no owner authority, so listing the owner would only shadow it.
		const owner = d.peerBots?.findIndex((peer) => peer.userId === d.ownerUserId) ?? -1;
		return owner >= 0 && `peerBots.${owner}.userId`;
	},
);
export type DiscordChannelConfig = Value<typeof discord>;

/** Per-platform chat settings: Discord (required). */
const channels = check(
	obj({
		discord,
		slack: removed(SLACK_REMOVED),
		teams: removed("Teams 채널은 제거됨: discord만"),
		web: ignored("unknown_key"),
	}),
	(c) => c.discord === undefined && "",
);
export type ChannelsConfig = Value<typeof channels>;

// Remote hosts and lanes

const RESERVED_HOST_NAMES = ["__proto__", "constructor", "prototype", "local", "auto"];
const sshOmp = oneOf(["ssh-omp"]);
const memory = match(MEMORY_LIMIT);
const hostPath = match(/^[^\p{Cc}]+$/u);
const HOST_DESCRIPTION_MAX = 200;
/** One-line host purpose/hardware note exposed to the model: non-blank, no control chars, trimmed, 200 code points max. */
const hostDescription = to(
	text((value) => [...value.trim()].length <= HOST_DESCRIPTION_MAX),
	(value) => value.trim(),
);

/** One `dispatchHosts` entry: ssh target, remote work directory, runtime, remote binaries, pool and repo mappings. */
const dispatchHost = obj(
	{
		ssh: need(sshTarget),
		workDir: hostPath,
		description: hostDescription,
		runtime: (value, field, ctx) => (value === "herdr" ? removed(HERDR_RUNTIME_REMOVED) : sshOmp)(value, field, ctx),
		ompBin: hostPath,
		ompProfile,
		/** Extra arguments for that host's worker omp, resolved by that host's omp settings. */
		ompArgs: list(match((arg) => arg.trim() !== "" && !arg.includes("\0"))),
		memoryHigh: memory,
		memoryMax: memory,
		/** Pool scheduling metadata (`M2` host picker + `config` validation). */
		pool: obj({
			enabled: need(bool),
			weight: int(-100, 100),
			maxWorkers: int(1, 32),
			minFreeMemGiB: int(1, 256),
			minFreeDiskGiB: int(1, 1024),
			memoryHigh: memory,
			memoryMax: memory,
		}),
		/** Local repository path → its path on this host. Checked at load and kept; nothing reads it now. */
		repos: mapOf(to(recordsPath, trimTrailing), (repo) => (isRecordsPath(repo) ? trimTrailing(repo) : undefined)),
		recordsDir: removed(TASK_CONFIG_REMOVED),
		branchRules: removed(TASK_CONFIG_REMOVED),
		herdrBin: removed(HERDR_RUNTIME_REMOVED),
	},
	{ blame: "ssh", unknown: "last" },
);
export type DispatchHostConfig = Value<typeof dispatchHost>;

const dispatchPool = obj({
	defaultAuto: bool,
	probeTimeoutMs: int(500, 30_000),
	probeTtlMs: int(0, 300_000),
	healthTtlMs: int(60_000, 86_400_000),
	localPenalty: int(-200, 500),
	/**
	 * Display name of the local node on the dashboard (`"local"` when unset, e.g. `"oci"`): control characters would break
	 * markup and "local"/"auto" would collide with reserved `dispatchHosts` keys.
	 */
	localLabel: text((label) => !RESERVED_HOST_NAMES.includes(label)),
	simpleOffload: bool,
	qaOffload: ignored(),
	qaFallbackLocal: ignored(),
});
export type DispatchPoolConfig = Value<typeof dispatchPool>;

/** Default CI wait bounds of a landed PR; `lanes.pr-land` falls back to these when the config leaves them unset. */
export const CI_GRACE_MS = 300_000;
export const CI_TIMEOUT_MS = 3_600_000;

/**
 * How one repository's closed lanes land (`lanes.land[<absolute repo path>]`): `ff`
 * (default) merges and pushes the base branch; `pr` pushes the lane branch to `remote`, opens a PR, waits for its
 * GitHub Actions CI (`requiredChecks`, else the jobs of `.github/workflows/ci.yml`) and squash-merges it.
 */
const laneLand = check(
	obj({
		mode: orElse(oneOf(["ff", "pr"]), () => "ff" as const),
		/** Remote the lane branch is pushed to and `gh` works on (default `origin`). */
		remote: match(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
		/** After the push, no check run at all still counts as pending this long (default 5 minutes). */
		ciGraceMs: int(1, Number.MAX_VALUE),
		/** CI not green this long after the push: the landing is held for the owner (default 1 hour). */
		ciTimeoutMs: int(1, Number.MAX_VALUE),
		requiredChecks: list(notBlank),
		/** `false`: the PR is left open after CI (the owner merges it); omitted means the core squash-merges it. */
		autoMerge: bool,
		/** Where this repository lives on a `dispatchHosts` host (host name → absolute path). Checked at load and kept; nothing reads it now. */
		remotes: mapOf(to(recordsPath, trimTrailing), (host) => host),
	}),
	(land) => {
		if (land.autoMerge !== undefined && land.mode !== "pr") return "autoMerge";
		// A grace longer than the timeout inverts the CI wait: a PR with no check runs at all waits longer than
		// one whose checks are merely still running. The effective values count: an unset side falls back to its
		// default, so setting only one of the two can invert the wait just the same.
		if ((land.ciGraceMs ?? CI_GRACE_MS) > (land.ciTimeoutMs ?? CI_TIMEOUT_MS))
			return land.ciGraceMs !== undefined ? "ciGraceMs" : "ciTimeoutMs";
		return undefined;
	},
);
export type LaneLandRepoConfig = Value<typeof laneLand>;
/** `lanes.land`, keyed by absolute repository path (trailing slashes dropped). */
const laneLands = mapOf(laneLand, (repo) =>
	isAbsolute(repo) && !/\p{Cc}/u.test(repo) ? trimTrailing(repo) : undefined,
);

/** `taskAutoLand.review.timeoutMs`: default and upper bound of one lane review run. */
export const LANE_REVIEW_TIMEOUT_MS = 600_000;
const LANE_REVIEW_TIMEOUT_MAX_MS = 1_800_000;

const autoLand = check(
	obj(
		{
			repos: need(list(to(repository(match(isAbsolute)), trimTrailing), { min: 1, at: true })),
			maxRisk: oneOf(LANE_RISKS),
			review: obj(
				{
					// `cursor/` is a discovery provider the reviewer's isolation overlay disables, so its models cannot run there.
					model: need(match((id) => TOP_MODEL.test(id) && !id.startsWith("cursor/"))),
					timeoutMs: int(1, LANE_REVIEW_TIMEOUT_MAX_MS),
					confident: obj({ maxRisk: need(oneOf(LANE_RISKS)), minConfidence: need(positive(1)) }, { unknown: "last" }),
				},
				{ unknown: "last" },
			),
			// Removed: the leak check's author denylist covers it.
			commitEmails: ignored(),
		},
		{ unknown: "last" },
	),
	({ maxRisk = "L2", review }) => {
		const band = review?.confident;
		// The band starts above `maxRisk`: at or below it the lane already merges on a plain CLEAR.
		const empty = band !== undefined && LANE_RISKS.indexOf(band.maxRisk) <= LANE_RISKS.indexOf(maxRisk);
		return empty && "review.confident.maxRisk";
	},
);

// Conversation settings

/** 정기 브리핑: 키가 있으면 켜짐. */
export const morningBrief = obj({
	/** 설정 시간대의 5필드 cron. 기본 발송 시각: 매일 09:00. */
	cron: orElse(match(isCron), () => "0 9 * * *"),
	/** 훑는 기간(기본 `DEFAULT_BRIEF_SINCE`). */
	since: match((since) => parseBriefSince(since) !== undefined),
	/** 보낼 Discord 채널 id (없으면 오너 알림 대상). */
	channel: match(/^\d+$/),
});

/** 기간을 주지 않았을 때 브리핑이 훑는 기간. */
export const DEFAULT_BRIEF_SINCE = "24h";

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** `12h`·`30m`·`2d` 형식의 기간(ms). 형식이 틀리거나 0이면 undefined. */
export function parseBriefSince(since: string): number | undefined {
	const match = /^(\d{1,5})([mhd])$/.exec(since.trim());
	if (match === null) return undefined;
	const ms = Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
	return ms > 0 ? ms : undefined;
}

function isCron(cron: string): boolean {
	try {
		return parseCron(cron) !== undefined;
	} catch (error) {
		if (error instanceof CronError) return false;
		throw error;
	}
}

/** omp 모델 id(`provider/id`)에 쓰는 글자만 허용한다: 인자로 그대로 `--model`에 들어간다. */
const councilModel = match(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/);
const distinct = (values: readonly string[]): boolean => new Set(values).size === values.length;
export const COUNCIL_MIN_MODELS = 2;
export const COUNCIL_MAX_MODELS = 4;

/** `!council` 설정: 협의에 참여할 omp 모델 2~4개와 종합 모델·비판 라운드·호출당 제한 시간·대체 모델. */
export const council = check(
	obj({
		models: need(list(councilModel, { min: COUNCIL_MIN_MODELS, max: COUNCIL_MAX_MODELS })),
		/** 참여 모델 → 대체 모델: 그 모델의 독립 답변이 실패(한도 소진·시간 초과 등)로 끝났을 때 대체 모델로 한 번 다시 묻는다. */
		fallbacks: mapOf(councilModel, (id) => id, { at: false }),
		synthModel: councilModel,
		/** 도구 호출을 지원하지 않는 텍스트 전용 모델 id 목록: `--tools` 대신 `--no-tools`로 호출한다. */
		noToolModels: list(councilModel),
		critiqueRounds: oneOf([0, 1]),
		timeoutSec: int(10, 3600),
	}),
	({ models, fallbacks = {}, synthModel, noToolModels = [] }) => {
		if (!distinct(models)) return "models";
		// 대체 모델의 키는 참여 모델이고, 값은 참여 모델이 아니며 서로 달라야 한다.
		const spare = Object.values(fallbacks);
		if (!Object.keys(fallbacks).every((id) => models.includes(id))) return "fallbacks";
		if (spare.some((id) => models.includes(id)) || !distinct(spare)) return "fallbacks";
		// 협의에 나오지 않는 모델을 적으면 오타다.
		const taking = [...models, ...spare, synthModel];
		if (!distinct(noToolModels) || !noToolModels.every((id) => taking.includes(id))) return "noToolModels";
		return undefined;
	},
);
export type CouncilConfig = Value<typeof council>;

/** Neither the user's home itself nor a path ending in `/`. */
const isFilePath = (path: string): boolean => path !== "~" && !path.endsWith("/");

/** `agyAccounts`: account pool for `agent: "agy"` (`order` + `<name>.token` directory + per-account `--app-data-dir` prefix). */
export const agyAccounts = obj({
	dir: need(userPath),
	appDataPrefix: match((prefix) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(prefix) && !prefix.includes("..")),
	statePath: to(text(isFilePath), userPath),
	autoResumeMidTurn: bool,
	/** omp model id (`provider/id`) a conversation turn runs on when every pool account is blocked; unset = no fallback. */
	fallbackModel: model,
});
export type AgyAccountsConfig = Value<typeof agyAccounts>;

/** Named conversation preset (e.g. "claude" for Opus + WSL) that overrides default omp settings per origin. */
const preset = obj({
	label: text(),
	model: match(TOP_MODEL),
	thinking: match((level) => (OMP_THINKING_LEVELS as readonly string[]).includes(level)),
	ompProfile,
	ompConfigOverlay: overlay,
	laneModels,
	defaultDispatchHost: text(),
});
export type PresetConfig = Value<typeof preset>;
const isPresetName = (name: string): boolean =>
	/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(name) && !["default", "reset", "off", "none"].includes(name.toLowerCase());

/** 프로바이더별 쿼터 게이트 설정(`config.quotaGate`). */
const quotaGate = obj({
	holdPct: int(1, 100),
	pollMinutes: int(1, 60),
	providers: to(list(match(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/), { min: 1 }), (names) => [
		...new Set(names.map((name) => name.toLowerCase())),
	]),
	/** `hold`(새 작업 차단, 기본값) 또는 `warn`(경보·기록 전용). */
	mode: oneOf(["hold", "warn"]),
});
export type QuotaGateConfig = Value<typeof quotaGate>;
export type QuotaGateMode = NonNullable<QuotaGateConfig["mode"]>;

// Operations

/** An ssh alias or `user@host`: never starts with `-` (no option injection), no spaces or shell characters. */
export const OFFSITE_SSH = /^([A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Absolute or `~/` path of plain characters, so it can sit unquoted in the remote shell command; no `..` segment (`a..b` is a plain name). */
const isRemoteDir = (dir: string): boolean =>
	/^(\/|~\/)[A-Za-z0-9._+=@%:/-]+$/.test(dir) && !dir.split("/").includes("..");
/** `~//x` would make scp's path absolute and `//` leave no directory: repeated slashes are collapsed. */
const collapse = (dir: string): string => dir.replace(/\/{2,}/g, "/");

/** The one `offsite.remoteDir` predicate for config load and the off-site run: something is left besides `/` or `~`. */
export const isOffsiteDir = (dir: string): boolean =>
	isRemoteDir(dir) && !["", "~"].includes(collapse(dir).replace(/\/$/, ""));

/**
 * Whether `src/safety/command-glob.ts` can compile a denied command: at most 256 characters, and every `[…]` closed, not
 * empty and with its ranges in order.
 */
function isCommandGlob(pattern: string): boolean {
	const lower = pattern.toLowerCase();
	if (pattern.length > 256 || !/^(?:[^[]|\[(?![!^]\])[!^]?[^\]]+\])+$/.test(lower)) return false;
	const classes = [...lower.matchAll(/\[[!^]?([^\]]+)\]/g)].map(([, inside = ""]) => inside);
	// Left to right, `a-c` is a range and anything else one character.
	const parts = classes.flatMap((inside) => [...inside.matchAll(/(.)-(.)|./gs)]);
	return parts.every(([, from = "", till = ""]) => from <= till);
}

/**
 * Read-only status page of `jabbu-pocket dashboard` (a separate process; `--port`/`--bind` override). Absent = the command
 * needs `--port`.
 */
const dashboard = check(
	obj(
		{
			port: need(int(1, 65535)),
			/** A loopback address (I10); default 127.0.0.1. */
			bind: oneOf(["127.0.0.1", "::1"]),
			/** Extra `Host` names the page answers (a tunnel's public name); `localhost`, `127.0.0.1` and `::1` always pass. */
			allowedHosts: is<string[]>(validAllowedHosts),
			/** A command printing the ops-status JSON for the system view's "호스트 점검" card (absent = no card, no command run); `url` links the card head. */
			opsStatus: obj({ command: need(argv), url: match(/^https?:\/\/\S+$/) }, { unknown: "last" }),
			/** The commands of the "모델 한도" card (`omp`: argv per provider, `agy`: one argv, `agyAccount`: argv printing the agy account label, `agyAccountsDir`: multi-account dir; absent = no card, no command run). */
			usageLimits: obj({ omp: list(argv), agy: argv, agyAccount: argv, agyAccountsDir: userPath }),
			/**
			 * Other installs (`name` one word, no `:`; `home` absolute, or `~/…` when `ssh` is set) whose enabled monitors the
			 * monitors view lists read-only beside this install's own. A peer with `ssh` lives on another host: its bot health, 24h
			 * turn count and omp RPC sessions are probed over ssh and its local filesystem is never read; a peer without `ssh`
			 * shares this host and is read locally.
			 */
			peerHomes: list(
				check(
					obj({ name: need(match(/^[^:\s]{1,20}$/)), home: need(match(/^(~?\/)/)), ssh: sshTarget }),
					(peer) => peer.ssh === undefined && !isAbsolute(peer.home) && "home",
				),
				{ at: true },
			),
			channelNames: mapOf(
				match((name) => name.trim() !== "" && name.length <= 40),
				(id) => id || undefined,
				{ at: false },
			),
			herdrWebUrl: removed(HERDR_BOARD_REMOVED),
		},
		{ unknown: "last" },
	),
	({ peerHomes = [] }) => {
		const again = peerHomes.findIndex(({ name }, i) => peerHomes.findIndex((peer) => peer.name === name) !== i);
		return again >= 0 && `peerHomes.${again}.name`;
	},
);

// The keys of the file, by reload class.

/** Read by the running daemon on every use (after reload: the next inbound, card, answer, omp child or sweep). */
export const LIVE = {
	/** 3-node auto-dispatch pool policy. */
	dispatchPool,
	/** Remote dispatch targets for `jabbu_dispatch host=…`: the worker omp runs on that host over ssh (`runtime: "ssh-omp"`, the default). */
	dispatchHosts: to(
		mapOf(dispatchHost, (name) => (name.trim() === "" || RESERVED_HOST_NAMES.includes(name) ? undefined : name)),
		(hosts, field, ctx) => {
			if (Object.keys(hosts).some((name) => /[\p{Cc}\p{Cf}]/u.test(name)))
				ctx.warnings.push({ field, reason: "unsafe_name" });
			return hosts;
		},
	),
	/** Records checkout (absolute): records go to its `docs/…` tree. */
	recordsRepo: recordsPath,
	/** First daily lane number: bots working the same repo split the day (default 1). */
	// Each new lane start reads it through a getter (`idStart`), never a captured copy.
	idStart: int(1, 9_000),
	// Account pool order and dir, read on each child spawn or turn-start check.
	agyAccounts,
	/**
	 * Auto-merge of work lanes: a closed lane whose
	 * repository shares its git common directory with one of `repos` (absolute, trailing slash dropped), whose risk is
	 * at most `maxRisk` (default L2), and whose outcome stands on at least one passing re-run check without warnings
	 * is landed by the core without a question (`src/lanes/land.ts`). Unset → every closed lane waits for the owner.
	 * `review`: before an auto-merge a fresh read-only
	 * `omp -p --model <model>` reviews the claim commit's diff against the lane's spec, and only its `CLEAR` receipt
	 * for that commit lets the lane merge unasked (`timeoutMs` default 600000, at most 1800000). Unset → no review.
	 * `review.confident` (`{ maxRisk, minConfidence }`): a lane whose explicit risk is above `maxRisk` and at most
	 * `confident.maxRisk` (which must be above `maxRisk`) is reviewed too, and merges unasked when its `CLEAR` receipt
	 * carries a confidence of at least `minConfidence` (0 < x ≤ 1). A lane without a risk is never in that band. A lane
	 * at or below `maxRisk` is never reviewed. Turn `review` on alone first and watch the confidences for two
	 * weeks, then add `confident`.
	 */
	taskAutoLand: (value, field, ctx) => {
		// The removed `qa` takes the whole block with it: lanes that were to merge only after a QA must not merge without one.
		if (!Object.hasOwn(asRecord(value) ?? {}, "qa")) return autoLand(value, field, ctx);
		for (const key of [".qa", ""]) ctx.warnings.push({ field: `${field}${key}`, reason: "config_key_ignored" });
		return undefined;
	},
	/** Post "재시작 중" / "다시 연결됨" / "재시작 취소" notices to recently active conversations; default true. */
	restartNotice: bool,
	/** Once a day ask the checkout's `origin` for a newer stable release and tell the owner once per version; default true. */
	// Read on every sweep before it asks the remote (`DaemonReleaseNotice`).
	releaseNotice: bool,
	/** Prepend channel-scoped recall of earlier conversation rows to a turn prompt that points at the past. Default true. */
	recallEnabled: bool,
	/** Peer input cap per thread: more than `turns` peer messages within `windowMinutes` are dropped. Default 3 per 30. */
	peerHopLimit: obj({ turns: need(int(1)), windowMinutes: need(int(1)) }, { unknown: "last" }),
	/** Minutes a peer may stay silent after a call before the owner hears of it, at most a day (0 disables, default `PEER_SILENCE_DEFAULT_MINUTES`). */
	// The peer silence sweep and the call recording read it after every reload.
	peerSilenceAlert: obj({ minutes: need(int(0, 1440)) }),
	/**
	 * Host tools (`jabbu_*`). `extraForbiddenPaths`: paths (`~/…` or absolute) the file tools refuse on top of the built-in
	 * list, matched the same way (symlinks resolved, everything under them included). `extraDenyCommands`: owner fnmatch
	 * command globs enforced fail-closed ahead of approval cards, queues, agy worker settings, and `[check: command …]` signals.
	 */
	// Every upload reads `extraForbiddenPaths` through a getter (`daemon-host-tools`), never a captured copy.
	hostTools: obj({
		// `~/…` resolves against the user's home where it is checked.
		extraForbiddenPaths: list(match(/^~?\/\P{Cc}*$/u), { at: true }),
		extraDenyCommands: list(
			to(
				text((command) => isCommandGlob(command.trim())),
				(command) => command.trim(),
			),
			{ at: true },
		),
	}),
	/**
	 * Work-unit result notes for the wiki (`src/wiki`): `client` is the wiki client root holding `integrations/omp/omp-wiki-session-note.py`,
	 * `agentDir` the omp agent dir whose `wiki-outbox/` it drains (default `~/.omp/agent`), `repos` limits the notes to
	 * work in those repositories. Absent = no note is written.
	 */
	// Every note write reads it, so an added or removed block turns the notes on or off.
	wikiNotes: obj({
		client: need(userPath),
		agentDir: userPath,
		repos: list(repository(userPath)),
		turns: ignored(),
	}),
	/** Cost ceiling in dollars as omp prices it (`turnUsd` warns/3x stops, `dailyUsd` opens `cost_cap` gate). */
	costCap: obj({ turnUsd: positive(), dailyUsd: positive() }),
	/** Seconds (A-1): the first-output stall, and the abort of a monitor turn without a first event. */
	// The stall sweep reads it per sweep through a getter (`MailboxDeps.turnTimeouts`).
	turnTimeouts: obj({ firstEventSeconds: int(10, 600), monitorFirstEventAbortSeconds: int(30, 1200) }),
	/** A conversation of this many tokens resumed past its cache TTL starts a new session (0: off). Default `COLD_RESUME_ROTATE_DEFAULT_TOKENS`. */
	// Each new conversation turn reads it through a getter, never a captured copy.
	coldResumeRotateTokens: int(0),
	/** Per-provider quota gate for new lanes. */
	quotaGate,
	// The daemon's sweep reads cron and since on every beat, so adding, changing or removing the block applies at once.
	morningBrief,
	// Each `!council` command reads it when it starts, never a captured copy.
	council,
	/**
	 * Work lanes. `models`: the model of each tier the session may pick when it starts a lane (`jabbu_work_start` `model`).
	 * `land`: how each repository's lanes land. `maxConcurrent`: lanes open at once (default `DEFAULT_MAX_LANES`); each is a
	 * resident omp session on this host, and `hostSessionCeiling` still gates every start.
	 */
	// The lane manager reads it at every lane start.
	lanes: obj({
		models: laneModels,
		land: (value, field, ctx) => {
			const land = laneLands(value, field, ctx);
			if (ctx.boot)
				for (const repo of Object.keys(asRecord(value) ?? {})) requireGitRepo(ctx.path, repo, `${field}.${repo}`);
			return land;
		},
		maxConcurrent: int(1, 64),
		// Removed: lanes no longer get automatic nudges.
		completionNudges: ignored(),
	}),
	/** Named conversation presets: a chat origin picks one with `!preset`/`jabbu_set_preset`, a thread inherits its channel's. */
	// Each `!preset`/`jabbu_set_preset` and the per-child overrides read it live, so a reload changes the list and the settings at once.
	presets: to(
		mapOf(preset, (name) => (isPresetName(name) ? name : undefined)),
		(presets) => (Object.keys(presets).length === 0 ? undefined : presets),
	),
} satisfies Spec;

/** Bound when the daemon starts (tokens, socket, omp children, scheduler). */
export const RESTART = {
	/** Only 1 loads, so a reload never sees it change. */
	schemaVersion: need(oneOf([1])),
	/** The adapters and the approval broker take the owner when they start; `LIVE_DISCORD` still applies on reload. */
	channels: need(channels),
	ompExecutable: need(absolute),
	/** omp profile of the bot's own omp children (`OMP_PROFILE`): their agent dir becomes `~/.omp/profiles/<name>/agent`, filled by `jabbu-pocket omp sync`. Unset → the inherited agent dir, as before. */
	ompProfile,
	/** An omp `--config` overlay every omp child of this install gets; its contents are read by each new child, so editing the file needs no restart. Unset → no `--config`, as before. */
	ompConfigOverlay: overlay,
	workspaceDir: need(
		to(text(), (value, field, ctx) => {
			const dir = resolve(ctx.home, value);
			const conflict = workspaceConflict(ctx.home, dir);
			return conflict === undefined ? dir : invalid(ctx.path, `${field} ${conflict}`);
		}),
	),
	/**
	 * IANA time zone of every day boundary, displayed time and default monitor zone (`Europe/Berlin`). Always set on a
	 * loaded config: the file's value, else the host zone (`UTC` when the host reports none).
	 */
	// Day keys, prompts and monitor tool descriptions take it when the daemon starts.
	timezone: orElse(text(isTimezone), hostTimezone),
	/** Safety floors language (default "both"); the text is pinned per conversation epoch and built when a child spawns. */
	promptLanguage: oneOf(PROMPT_LANGUAGES),
	/** Which child process powers a conversation: omp's RPC child (default) or the Antigravity CLI (`agy`). */
	agent: oneOf(["omp", "agy"], "omp·agy만; claude 에이전트는 제거됨"),
	/** Absolute agy CLI path for `agent: "agy"`; default resolves `agy` on the child PATH. */
	agyExecutable: absolute,
	model: text(TOP_MODEL),
	thinking: text(),
	/** Minutes after which an idle omp child becomes a candidate to stop (the session stays); 0 disables. Default 30. */
	// Read, like `idleKeepResident`, when the daemon builds the router.
	idleTimeoutMinutes: int(0),
	/** Minutes an approval card waits for the owner before it counts as denied. Default 30. */
	// The approval broker takes its wait when the daemon builds it.
	approvalTimeoutMinutes: int(1, 10_080),
	/** Keeps idle conversation children resident until 50% context, binary change, or pressure (default true; false for `agent: "agy"`). */
	idleKeepResident: bool,
	/** Keeps one omp child ready for the next new conversation (default false; omp agent only). */
	// The child kept ready is built with the driver factory at boot.
	standbyOmp: bool,
	/** Host-wide ceiling of running omp RPC sessions (all users); default 8, 0 disables. */
	// The lane manager and the dispatch tool deps take the ceiling when the daemon starts.
	hostSessionCeiling: int(0),
	/** Off-site copy of newest backup + bundle (`keep` days default 14). The daemon reads it only to decide whether the `offsite_age` gate exists; the CLI re-reads it on every run. */
	offsite: obj(
		{
			ssh: need(match(OFFSITE_SSH)),
			remoteDir: need(
				to(match(isRemoteDir), (dir, field, ctx) => {
					if (!isOffsiteDir(dir)) ctx.warnings.push({ field, reason: "unusable" });
					return collapse(dir);
				}),
			),
			keep: int(1),
		},
		{ blame: "ssh", unknown: "last" },
	),
	// Read only when the `jabbu-pocket dashboard` service starts.
	dashboard,
} satisfies Spec;

/**
 * Read by the CLI levers on every run, so a change needs no daemon action. The daemon reads only `maxBundleBytes`, once,
 * for its first-boot backup (`#bootBackup`); a changed value reaches that backup after a restart.
 */
export const CLI = {
	sessionRetentionDays: int(1, 100_000),
	/** Combined size ceiling of backup bundle sources in bytes; unset means 512MB default. */
	maxBundleBytes: int(1),
	/**
	 * `jabbu-pocket apply`. `codeRollback`: code fate when a failed apply's config rollback fails too: `push` commits
	 * head.last-good on main and pushes it (the owner's repository); `detach` (default) checks it out detached; `off` reverts
	 * nothing and only names the revert command.
	 */
	apply: obj({ codeRollback: oneOf(["push", "detach", "off"]) }),
} satisfies Spec;

export const REMOVED = {
	slack: removed(SLACK_REMOVED, "channels.slack"),
	mentionFreeChannels: removed(SLACK_REMOVED),
	peerBots: removed(SLACK_REMOVED),
	requireMention: removed(SLACK_REMOVED),
	escalationChannel: removed(SLACK_REMOVED),
	logChannel: removed(SLACK_REMOVED),
	runtime: removed("제거된 에이전트 런타임 설정: agent는 omp·agy만"),
	herdrBoard: removed(HERDR_BOARD_REMOVED),
	herdr: removed(HERDR_RUNTIME_REMOVED),
	workerOmpArgs: removed(TASK_CONFIG_REMOVED),
	workerAgy: removed(TASK_CONFIG_REMOVED),
	routines: ignored(),
	tern: ignored(),
} satisfies Spec;

export interface JabbuConfig extends Loaded<typeof LIVE>, Loaded<typeof RESTART>, Loaded<typeof CLI> {
	homeDir: string;
	configPath: string;
	/**
	 * Settings the file has that load but do nothing or cannot work (the daemon warns about them at startup, field names
	 * only). Absent when there are none.
	 */
	warnings?: ConfigWarning[];
}
export type AgentKind = NonNullable<JabbuConfig["agent"]>;
export type CodeRollbackMode = NonNullable<NonNullable<JabbuConfig["apply"]>["codeRollback"]>;

const configFile = obj({ ...REMOVED, ...RESTART, ...CLI, ...LIVE }, { unknown: "warn", blame: "<root>" });

/** The whole file: every key by its rule, then the checks between keys. */
export function settingsOf(value: unknown, ctx: ConfigContext): Value<typeof configFile> {
	const config = configFile(value, "", ctx);
	const { agent, thinking, dispatchHosts: hosts } = config;
	const warn = (field: string, reason: ConfigWarning["reason"]) => void ctx.warnings.push({ field, reason });
	const hasHost = (host: string): boolean => hosts !== undefined && Object.hasOwn(hosts, host);

	// The agy pool is only built when `agent` is "agy"; with "omp" it would be silently dead.
	if (agent !== "agy" && config.agyAccounts !== undefined) invalid(ctx.path, "agent");
	// Loads as before, but `run.ts` hands agy only a bare or `agy/` id: any other provider runs agy's default model.
	if (agent === "agy" && config.model?.includes("/") && !config.model.startsWith("agy/"))
		warn("model", "non_agy_model");
	// The agy driver silently drops a level it does not know, so the file would claim a level no turn runs. For omp the
	// levels are model-dependent (and `auto` is a live selector), so an undocumented value only warns.
	const levels: readonly string[] = agent === "agy" ? AGY_THINKING_LEVELS : OMP_THINKING_LEVELS;
	if (thinking !== undefined && !levels.includes(thinking)) {
		if (agent === "agy") invalid(ctx.path, "thinking");
		warn("thinking", "unknown_thinking_level");
	}
	// 문법은 맞지만 오지 않는 날짜(`0 0 30 2 *`): 봇은 떠야 하므로 경고만 남긴다.
	if (config.morningBrief && nextFire(parseCron(config.morningBrief.cron), config.timezone, Date.now()) === undefined)
		warn("morningBrief.cron", "never_fires");
	for (const [name, { defaultDispatchHost: host }] of Object.entries(config.presets ?? {}))
		if (host !== undefined && hosts !== undefined && !hasHost(host))
			invalid(ctx.path, `presets.${name}.defaultDispatchHost`);
	// Every host of a `remotes` must be configured, and one (host, path) may belong to one repository only.
	const claimed = new Set<string>();
	for (const [repo, { remotes = {} }] of Object.entries(config.lanes?.land ?? {}))
		for (const [host, path] of Object.entries(remotes)) {
			const remote = JSON.stringify([host, path]);
			if (!hasHost(host) || claimed.has(remote)) invalid(ctx.path, `lanes.land.${repo}.remotes.${host}`);
			claimed.add(remote);
		}
	return config;
}
