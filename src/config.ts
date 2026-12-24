import { lstatSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkEntry, defaultHomeDir, readSecretFile } from "./config-files";
import { type ChannelsConfig, type CodeRollbackMode, type JabbuConfig, settingsOf } from "./config-keys";
import { ConfigError, type ConfigWarning } from "./config-schema";
import { hostTimezone } from "./time";

export * from "./config-files";
export * from "./config-keys";
export { ConfigError, type ConfigWarning };

/** The owner id core-authored mentions use when no platform is implied. */
export function primaryOwnerUserId(channels: ChannelsConfig): string {
	const owner = channels.discord?.ownerUserId;
	if (owner === undefined) throw new Error("no chat channel is configured");
	return owner;
}

/** `coldResumeRotateTokens` when the key is left out. */
export const COLD_RESUME_ROTATE_DEFAULT_TOKENS = 150_000;

/** `peerSilenceAlert.minutes` when the key is left out. */
export const PEER_SILENCE_DEFAULT_MINUTES = 10;

/** Minutes a peer may stay silent after a call before the owner hears of it; 0: the alert is off. */
export function peerSilenceMinutes(config: Pick<JabbuConfig, "peerSilenceAlert">): number {
	return config.peerSilenceAlert?.minutes ?? PEER_SILENCE_DEFAULT_MINUTES;
}

/** The code rollback mode of a home's config (`detach` without config or setting). */
export function codeRollbackMode(config: Pick<JabbuConfig, "apply"> | undefined): CodeRollbackMode {
	return config?.apply?.codeRollback ?? "detach";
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

/** `loadConfig` options: `checkTokens: false` skips reading the token files; `bootChecks: false` skips the boot-only existence checks (omp overlay, wiki repos) and the git-repo checks for `taskAutoLand.repos` / `lanes.land` keys — for a live-field reload, which validates `config.json` only, and for callers that report those repos themselves. */
export interface LoadConfigOptions {
	checkTokens?: boolean;
	bootChecks?: boolean;
}

/**
 * For a command that reads settings and starts nothing: a missing token file, repository or overlay must not stop a
 * backup, a prune or a report. Broken JSON and wrong values still throw.
 */
export const SETTINGS_ONLY: LoadConfigOptions = { checkTokens: false, bootChecks: false };

/** A CLI's zone: the home's `config.timezone`, or the zone a config without the key gets when there is no usable one. */
export function timezoneOfHome(homeDir: string): string {
	try {
		return loadConfig(homeDir, SETTINGS_ONLY).timezone;
	} catch {
		return hostTimezone();
	}
}

function readConfigFile(configPath: string): string {
	try {
		// A FIFO or device would block this synchronous read (the daemon's event loop on a reload) for good.
		const kind = statSync(configPath);
		if (!kind.isFile() && !kind.isDirectory())
			throw Object.assign(new Error("not a regular file"), { code: "ENOTREG" });
		// A Windows editor may save a byte-order mark first; JSON.parse refuses it as an unnamed token.
		return readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// Missing only when nothing is there: a dangling link is a config that cannot be read.
		if (code === "ENOENT" && lstatSync(configPath, { throwIfNoEntry: false }) === undefined)
			throw new ConfigError("config_missing", configPath);
		throw new ConfigError("config_unreadable", configPath, code ?? "read failed");
	}
}

/**
 * `JSON.parse` silently keeps the last occurrence of a duplicated key, so a hand-edited file can say one thing while the
 * daemon runs another: throws `config_invalid_json` naming the first duplicated key (never its value). Keys are compared
 * after JSON unescaping, so `"a"` and `"\u0061"` count as one key, and quoted, so a control character in one cannot forge
 * a log line. Text it cannot follow structurally is left for `JSON.parse` to report.
 */
function assertNoDuplicateKeys(configPath: string, text: string): void {
	const objects: Array<Set<string> | null> = [];
	for (const [token, string, colon] of text.matchAll(/("[^"\\]*(?:\\[\s\S][^"\\]*)*")(\s*:)?|["{}[\]]/g)) {
		if (token === "{" || token === "[") objects.push(token === "{" ? new Set() : null);
		else if (token === "}" || token === "]") objects.pop();
		else {
			let key: string;
			try {
				key = JSON.parse(string ?? token) as string;
			} catch {
				return;
			}
			if (colon !== undefined && objects.at(-1)?.has(key))
				throw new ConfigError("config_invalid_json", configPath, `duplicate key ${JSON.stringify(key)}`);
			if (colon !== undefined) objects.at(-1)?.add(key);
		}
	}
}

/** Loads and validates `<homeDir>/config.json`. Credential-file and workspace paths resolve against the config dir. */
export function loadConfig(homeDir: string = defaultHomeDir(), options: LoadConfigOptions = {}): JabbuConfig {
	const home = resolve(homeDir);
	checkEntry(home, "home");
	const configPath = join(home, "config.json");
	const text = readConfigFile(configPath);
	assertNoDuplicateKeys(configPath, text);
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		// The parser names what it expected but not where; quoted text can be file content, so it is masked.
		const reason = (error instanceof Error ? error.message : String(error)).replace(/(["'])[^"']{2,}\1/g, "…");
		throw new ConfigError(
			"config_invalid_json",
			configPath,
			`${reason}; look for a trailing comma, a missing comma between keys, or unquoted keys`,
		);
	}
	const warnings: ConfigWarning[] = [];
	const settings = settingsOf(parsed, { path: configPath, home, boot: options.bootChecks !== false, warnings });
	const config = { ...settings, homeDir: home, configPath, ...(warnings.length > 0 ? { warnings } : {}) };
	// Fail at startup on permissions/shape; the value is discarded here.
	if (options.checkTokens !== false) readDiscordToken(config);
	return config;
}
