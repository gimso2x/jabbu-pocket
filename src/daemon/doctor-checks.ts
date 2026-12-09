import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, type JabbuConfig, readDiscordToken, requireGitRepo, SECRET_MODE } from "../config";
import { DiscordRest } from "../discord/rest";
import { escapeControl } from "../escape-control";
import { CODE_ROLLBACK_JOURNAL, type CodeRollbackJournal, readCodeRollbackJournal } from "../ops/apply";
import { BUNDLE_SOURCES, readStamp } from "../ops/backup";
import { BACKUP_FUTURE_TOLERANCE_MS, BACKUP_MAX_AGE_MS } from "../ops/gates";
import { readSweepHeartbeat } from "../ops/heartbeat";
import { type HeartbeatObserver, judgeSweepHeartbeat } from "../ops/heartbeat-clock";
import { OWNER_NOTES_MAX_BYTES, PERSONA_MAX_BYTES, SOUL_MAX_BYTES } from "../safety/prompt";
import { CONTEXT_MAP_MAX_BYTES, ROLE_SOUL_MAX_BYTES, ROLE_SOUL_ROLES } from "../safety/prompt-files";

export const modeOf = (path: string): number => statSync(path).mode & 0o777;
export const octal = (mode: number): string => `0${mode.toString(8)}`;

type Report = (ok: boolean, name: string, detail: string) => void;

/**
 * A 401 from Discord means the token itself was rejected (a wrong token, a reset token, a client secret pasted in
 * its place): name where a fresh one goes instead of leaving the bare `401: Unauthorized`.
 */
const discordTokenHint = (detail: string, botTokenFile: string): string =>
	detail.includes("401")
		? `${detail} (token rejected: get a fresh bot token in the Discord Developer Portal and put it in ${botTokenFile}, mode 0600)`
		: detail;

/**
 * Bound for the git probes below: the same 10 s `requireGitRepo` (`config.ts`) gives its `rev-parse` call, so a
 * wedged git cannot hang `doctor` past one probe. Kept local to this file rather than shared with `config.ts` —
 * that file sits exactly on its LOC baseline. The `timeoutMs` parameter on the two checks is the seam for it.
 */
const GIT_TIMEOUT_MS = 10_000;

/**
 * `channels.discord` set: the token file's mode, then the token against `GET /users/@me` (bot id and name) and
 * `GET /gateway/bot` (gateway URL). With `homeDir`, the live gateway from the daemon's heartbeat stamp too: the REST
 * checks validate the token, not the gateway. Only ids, names and URLs are printed. Off: no line at all.
 */
export async function checkDiscord(
	config: JabbuConfig,
	report: Report,
	fetchImpl: typeof fetch = fetch,
	homeDir?: string,
): Promise<void> {
	const discord = config.channels.discord;
	if (discord === undefined) return;
	const tokenMissing = `missing: ${discord.botTokenFile} (put the bot token there, mode 0600)`;
	let token: string;
	try {
		const mode = modeOf(discord.botTokenFile);
		report(mode === SECRET_MODE, "discord token", `mode=${octal(mode)} expected=${octal(SECRET_MODE)}`);
		if (mode !== SECRET_MODE) return;
		token = readDiscordToken(config);
	} catch (error) {
		report(false, "discord token", error instanceof ConfigError ? error.code : tokenMissing);
		return;
	}
	const rest = new DiscordRest({ token, fetchImpl });
	try {
		const user = await rest.getCurrentUser();
		report(true, "discord users/@me", escapeControl(`bot_user_id=${user.id} username=${user.username ?? "?"}`));
	} catch (error) {
		report(
			false,
			"discord users/@me",
			escapeControl(discordTokenHint(error instanceof Error ? error.message : String(error), discord.botTokenFile)),
		);
	}
	try {
		const gateway = await rest.getGatewayBot();
		report(true, "discord gateway/bot", escapeControl(`url=${gateway.url}`));
	} catch (error) {
		report(
			false,
			"discord gateway/bot",
			escapeControl(discordTokenHint(error instanceof Error ? error.message : String(error), discord.botTokenFile)),
		);
	}
	if (homeDir !== undefined) checkDiscordGateway(homeDir, config, report);
}

/**
 * The live Discord gateway, from the daemon's heartbeat stamp: the REST checks above validate the token, not the
 * gateway — a 4014 (disallowed intents, valid token) passes them while the gateway is dead. A fresh stamp whose
 * `discord=` field is `down` means the daemon dropped the adapter (tombstone); a `connecting` stamp means the live
 * adapter is mid-reconnect and heals on its own, so it says nothing. A stale or missing stamp says nothing (the
 * daemon is not running, so there is no live gateway to judge) and neither does a stamp an older daemon wrote
 * without the field. Off: no line at all.
 */
export function checkDiscordGateway(
	homeDir: string,
	config: Pick<JabbuConfig, "channels">,
	report: Report,
	now = Date.now(),
	observer?: HeartbeatObserver,
	monoNow?: number,
): void {
	if (config.channels.discord === undefined) return;
	const heartbeat = readSweepHeartbeat(homeDir);
	const verdict = judgeSweepHeartbeat(homeDir, heartbeat, now, { observer, monoNow });
	if (verdict.status !== "fresh" || heartbeat === undefined) return;
	const discord = heartbeat.discord;
	if (discord === undefined) return;
	// A future discord_since comes from the same untrustworthy stamp.
	if (!verdict.clockJump && discord.since.getTime() - now > BACKUP_FUTURE_TOLERANCE_MS) return;
	if (discord.state === "up") {
		report(true, "discord gateway", `connected since=${discord.since.toISOString()}`);
		return;
	}
	// A live adapter mid-reconnect stamps `connecting`: it heals on its own, so there is nothing to fail.
	if (discord.state === "connecting") return;
	report(
		false,
		"discord gateway",
		`detached since=${discord.since.toISOString()} (fatal gateway close: the adapter is dropped until the daemon restarts; the close code is in status)`,
	);
}

/**
 * The configured workspace, missing or not a directory, is the newuser F1 trap: `loadConfig` accepts it (only
 * overlap is checked there) and the first DM dies as an ENOENT spawn. `undefined` when it is a directory, else
 * the reason it cannot host a turn.
 */
export function workspaceProblem(workspaceDir: string): string | undefined {
	try {
		return statSync(workspaceDir).isDirectory() ? undefined : `${workspaceDir} is not a directory`;
	} catch {
		return `${workspaceDir} missing`;
	}
}

/** The `workspace` doctor line: a missing workspace fails here instead of on the first DM. */
export function checkWorkspaceDir(config: Pick<JabbuConfig, "workspaceDir">, report: Report): void {
	const problem = workspaceProblem(config.workspaceDir);
	if (problem !== undefined) report(false, "workspace", `${problem} (mkdir -p ${config.workspaceDir} to recreate it)`);
}

/**
 * The boot refusal for a missing workspace: `undefined` when it is a directory, otherwise the refusal is already
 * written to stderr and the return value is the process exit code.
 */
export function refuseMissingWorkspace(config: Pick<JabbuConfig, "workspaceDir">): number | undefined {
	const problem = workspaceProblem(config.workspaceDir);
	if (problem === undefined) return undefined;
	process.stderr.write(
		`jabbu-pocket daemon: refusing to start: workspace ${problem} (mkdir -p ${config.workspaceDir} to recreate it)\n`,
	);
	return 1;
}

/**
 * The `backup bundle` line. The bundle carries the conversation memory and operator files (sessions/, config.json,
 * workspace/, scripts/); a home that only backs up the ledger is half protected, so the stamp must name a bundle that
 * still exists and is fresh. A ledger-only home has no bundle sources at all — `runBackup` correctly writes no bundle
 * there, so that stamp passes. The stamp's db file is checked too: a stamp that survives its file (operator cleanup,
 * a prune bug, disk corruption) must not keep reporting a fresh backup.
 */
export function checkBackupBundle(homeDir: string, report: Report, warn: (name: string, detail: string) => void): void {
	// No home yet: the `fail home` line already says to run init, and a first-install warn here would contradict it.
	if (!existsSync(homeDir)) return;
	const stamp = readStamp(join(homeDir, "backups"));
	const bundleSources = BUNDLE_SOURCES.filter((name) => existsSync(join(homeDir, name)));
	if (stamp === undefined && !existsSync(join(homeDir, "jabbu.db"))) {
		// The daemon has never started: there is nothing to back up yet, and its first start makes the first backup.
		warn("backup bundle", "stamp=missing (first install: the daemon makes the first backup when it starts)");
	} else if (stamp === undefined) {
		report(false, "backup bundle", "stamp=missing (run jabbu-pocket backup once and enable jabbu-backup.timer)");
	} else if (stamp.file !== undefined && !existsSync(join(homeDir, "backups", stamp.file))) {
		report(false, "backup bundle", `file=${escapeControl(stamp.file)} missing`);
	} else if (stamp.bundle === undefined && bundleSources.length > 0) {
		report(false, "backup bundle", "bundle=none (run jabbu-pocket backup again)");
	} else if (stamp.bundle === undefined) {
		report(true, "backup bundle", "sources=none (ledger-only home)");
	} else if (!existsSync(join(homeDir, "backups", stamp.bundle))) {
		report(false, "backup bundle", `bundle=${escapeControl(stamp.bundle)} missing`);
	} else {
		const hours = (Date.now() - stamp.ts.getTime()) / 3_600_000;
		if (hours < -BACKUP_FUTURE_TOLERANCE_MS / 3_600_000) {
			// A stamp dated past the future tolerance is a clock jump or corruption, not a fresh backup: the
			// `backup_age` gate opens `ts_in_future` on the same stamp, so doctor must fail it too instead of
			// printing an ok line with a negative age.
			report(false, "backup bundle", `bundle=${escapeControl(stamp.bundle)} ts_in_future hours=${hours.toFixed(1)}`);
		} else {
			report(
				hours <= BACKUP_MAX_AGE_MS / 3_600_000,
				"backup bundle",
				`bundle=${escapeControl(stamp.bundle)} hours=${hours.toFixed(1)}`,
			);
		}
	}
}

/**
 * The `sweep stalled` line: the daemon's sweep heartbeat is its proof of life — a loop blocked mid-sweep, a sweep
 * that throws before the beat, or a dead process behind a still-`active` unit all leave the stamp ageing, while the
 * supervisor check only sees the unit. Judged only once the daemon has run before (`jabbu.db` exists — a fresh
 * install has neither stamp nor ledger and stays silent, like `checkBackupBundle`'s first-install warn). A `warn`,
 * never a failure: a deliberately stopped daemon must not fail doctor. A fresh stamp says nothing is wrong; a stale,
 * missing, or future-dated one cannot say why, only that the sweep chain is not beating (the future case mirrors
 * the `sweep_stalled` gate's `ts_in_future`).
 */
export function checkSweepHeartbeat(
	homeDir: string,
	warn: (name: string, detail: string) => void,
	now = Date.now(),
	observer?: HeartbeatObserver,
	monoNow?: number,
): void {
	if (!existsSync(join(homeDir, "jabbu.db"))) return;
	const heartbeat = readSweepHeartbeat(homeDir);
	if (heartbeat === undefined) {
		warn("sweep stalled", "stamp=missing (jabbu.db exists but no sweep heartbeat: the daemon may be wedged or dead)");
		return;
	}
	const verdict = judgeSweepHeartbeat(homeDir, heartbeat, now, { observer, monoNow });
	if (verdict.status === "future") {
		warn(
			"sweep stalled",
			`ts_in_future seconds=${Math.round((verdict.rawAgeMs ?? 0) / 1000)} (the heartbeat stamp is dated in the future)`,
		);
		return;
	}
	if (verdict.status === "stalled") {
		const seconds = Math.max(0, Math.round((verdict.ageMs ?? 0) / 1000));
		warn("sweep stalled", `seconds=${seconds} (last sweep ${seconds}s ago: the daemon may be wedged or dead)`);
	}
}

/** Share of an injected file's cap from which doctor warns that it is about to be cut. */
const INJECTED_WARN_RATIO = 0.9;

/**
 * The `records` line: task records are committed into `recordsRepo`, but nothing pushes them and the daily bundle
 * does not include the checkout — so a `recordsRepo` with no git remote and outside every bundle source has no second
 * copy anywhere. That is a `warn` line (never a failure): the records still exist locally. Nothing when `recordsRepo`
 * is unset, when git is missing, or when the path is not a readable git checkout (that is `checkConfigRepos`' or
 * `loadConfig`'s concern, not this check's).
 */
export function checkRecordsBackup(
	config: Pick<JabbuConfig, "configPath" | "recordsRepo">,
	homeDir: string,
	warn: (name: string, detail: string) => void,
	timeoutMs = GIT_TIMEOUT_MS,
): void {
	const repo = config.recordsRepo;
	if (repo === undefined) return;
	// qa-z #62: without git on PATH the spawn throws ENOENT and would kill the whole doctor run.
	if (Bun.which("git") === null) return;
	try {
		requireGitRepo(config.configPath, repo, "recordsRepo");
	} catch {
		return;
	}
	// A wedged git used to hang the whole doctor run here: the bound kills the probe, and a timeout reports
	// exitCode null, which the check below already reads as an unreadable repo — so this stays silent.
	const remotes = Bun.spawnSync(["git", "-C", repo, "remote"], { stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
	if (remotes.exitCode !== 0 || remotes.stdout.toString().trim() !== "") return;
	if (isUnderBundleSource(repo, homeDir)) return;
	warn(
		"records",
		`${repo} has no git remote and is not in the daily bundle (task records are only committed locally: add a remote, or move recordsRepo under workspace/ or sessions/)`,
	);
}

/** Whether `path` sits inside one of the daily bundle's directory sources (`BUNDLE_SOURCES` minus `config.json`). */
function isUnderBundleSource(path: string, homeDir: string): boolean {
	let real: string;
	try {
		real = realpathSync(path);
	} catch {
		real = path;
	}
	for (const source of BUNDLE_SOURCES) {
		if (source === "config.json") continue;
		let base: string;
		try {
			base = realpathSync(join(homeDir, source));
		} catch {
			continue;
		}
		if (real === base || real.startsWith(`${base}/`)) return true;
	}
	return false;
}

/**
 * `warn` lines for the workspace files the floors prompt injects (`persona.md`, `soul.md`, `owner.md`, `context-map.md`,
 * `souls/<role>.md`) at or over 90% of their cap, or past it (then their tail is cut off). Sizes are of the symlink
 * target; a missing file says nothing. A file in `souls/` that is no known role (never injected) is a `warn` of its own.
 */
export function checkInjectedFiles(homeDir: string, warn: (name: string, detail: string) => void): void {
	const caps: ReadonlyArray<[string, number]> = [
		["persona.md", PERSONA_MAX_BYTES],
		["soul.md", SOUL_MAX_BYTES],
		["owner.md", OWNER_NOTES_MAX_BYTES],
		["context-map.md", CONTEXT_MAP_MAX_BYTES],
		...ROLE_SOUL_ROLES.map((role): [string, number] => [`souls/${role}.md`, ROLE_SOUL_MAX_BYTES]),
	];
	const known = new Set<string>(ROLE_SOUL_ROLES.map((role) => `${role}.md`));
	try {
		for (const entry of readdirSync(join(homeDir, "workspace", "souls"))) {
			if (!known.has(entry))
				warn(`injected souls/${entry}`, `unknown role: never injected (roles: ${ROLE_SOUL_ROLES.join(", ")})`);
		}
	} catch {
		// no souls/ directory: nothing to check
	}
	for (const [name, cap] of caps) {
		let size: number;
		try {
			const stat = statSync(join(homeDir, "workspace", name));
			if (!stat.isFile()) {
				warn(`injected ${name}`, `${stat.isDirectory() ? "EISDIR: " : ""}not a regular file`);
				continue;
			}
			size = stat.size;
		} catch {
			continue;
		}
		const percent = Math.floor((size / cap) * 100);
		if (size > cap) {
			warn(`injected ${name}`, `${size}/${cap} bytes (${percent}%): over the cap, injected with its tail cut off`);
		} else if (size >= cap * INJECTED_WARN_RATIO) {
			warn(`injected ${name}`, `${size}/${cap} bytes (${percent}%): near the cap, trim it before it is cut off`);
		}
	}
}

/**
 * The `code rollback` line: a `detach` code rollback left the checkout on head.last-good (journal in the absolute git
 * dir), so the owner learns how to come back. Nothing when there is no journal or `repoDir` is not a git checkout.
 */
export function checkCodeRollbackJournal(
	repoDir: string,
	warn: (name: string, detail: string) => void,
	timeoutMs = GIT_TIMEOUT_MS,
): void {
	// qa-z #62: without git on PATH the spawn throws ENOENT and would kill the whole doctor run before the discord
	// check; a host without git has no checkout to report on anyway.
	if (Bun.which("git") === null) return;
	const gitDir = Bun.spawnSync(["git", "-C", repoDir, "rev-parse", "--absolute-git-dir"], {
		stdout: "pipe",
		stderr: "pipe",
		timeout: timeoutMs,
	});
	if (gitDir.exitedDueToTimeout) {
		// Unlike a non-repo (silent below), a timeout means the checkout could not be read at all: say so.
		warn(
			"code rollback",
			`${repoDir} unreadable (git rev-parse timed out): check the checkout, then bun src/main.ts apply --clear-rollback`,
		);
		return;
	}
	if (gitDir.exitCode !== 0) return;
	const path = join(gitDir.stdout.toString().trim(), CODE_ROLLBACK_JOURNAL);
	let journal: CodeRollbackJournal | undefined;
	try {
		journal = readCodeRollbackJournal(gitDir.stdout.toString().trim());
	} catch (error) {
		warn(
			"code rollback",
			`${path} unreadable (${error instanceof Error ? error.message : String(error)}): check the checkout, then bun src/main.ts apply --clear-rollback`,
		);
		return;
	}
	if (journal === undefined) return;
	warn(
		"code rollback",
		`${escapeControl(journal.lastGood.slice(0, 7))}로 되돌린 상태(원인 ${escapeControl(journal.head.slice(0, 7))}, apply ${escapeControl(journal.stamp)}), 복귀: git checkout main && git pull --ff-only && bun src/main.ts apply`,
	);
}
