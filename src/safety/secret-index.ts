import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../config";
import { readDiscordToken } from "../config";
import type { Logger } from "../log";
import { indexSecretValue } from "../redact";

/**
 * Names that hold secret VALUES. Pointer-style names (`*_FILE`, `*_PATH`, …) hold
 * locations, not values, and are skipped.
 */
const SECRET_ENV_NAME = /API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?|AUTH|COOKIE|SESSION/i;
const POINTER_ENV_NAME = /_(FILES?|PATH|DIR|URL|ENV)$/i;
/** JSON object keys whose string values are treated as secrets. */
const SECRET_JSON_KEY = /token|secret|key|password|passwd|credential|refresh|access|private|cookie|auth|session/i;
/** Value shapes that are never secrets: dates, URLs, email addresses. */
const NOT_A_SECRET = /^\d{4}-\d{2}-\d{2}(T| )|https?:\/\/|^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_FILE_BYTES = 256 * 1024;

function walkJson(value: unknown, index: (candidate: string) => void): void {
	if (Array.isArray(value)) {
		for (const item of value) walkJson(item, index);
		return;
	}
	if (typeof value !== "object" || value === null) return;
	for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
		if (typeof item === "string") {
			// Field-level extraction keeps non-secret metadata (model names etc.) out of the index: masking whole
			// config files caused over-masking upstream before this was tightened.
			if (SECRET_JSON_KEY.test(key) && !NOT_A_SECRET.test(item)) index(item);
		} else walkJson(item, index);
	}
}

function indexFile(path: string, index: (candidate: string) => void): void {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return; // a missing or unreadable source simply contributes nothing; it is logged by the caller's count
	}
	if (text.length > MAX_FILE_BYTES) text = text.slice(0, MAX_FILE_BYTES);
	const trimmed = text.trim();
	if (trimmed === "") return;
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			walkJson(JSON.parse(trimmed), index);
			return;
		} catch {
			// not valid JSON after all: fall through to whole-file indexing
		}
	}
	index(trimmed);
}

/**
 * Seeds the redaction value index with everything the daemon can legitimately know at startup: the Discord token
 * file, secret-named environment variables, and extra files listed in `JABBU_SECRET_GUARD_FILES`
 * (colon-separated, like upstream's guard-files env). Returns how many values were indexed.
 *
 * Startup-only on purpose: a rotated token invalidates the socket connection anyway, so the daemon restarts and
 * re-reads everything. Nothing here can be turned off per turn — the index lives below the agent.
 */
export function indexRuntimeSecrets(config: JabbuConfig, env: Record<string, string | undefined>, log: Logger): number {
	let known = 0;
	const index = (candidate: string): void => {
		if (indexSecretValue(candidate)) known += 1;
	};

	if (config.channels.discord !== undefined) {
		try {
			index(readDiscordToken(config));
		} catch {
			// Token problems are doctor's job; masking simply stays pattern-only until they are fixed.
		}
	}

	// Bearer-token files the daemon itself uses: the agy Google OAuth creds, the live Antigravity token, the local web token.
	const osHome = env.HOME ?? homedir(); // test seam: tests pass a fake HOME in env
	indexFile(join(osHome, ".gemini", "oauth_creds.json"), index);
	indexFile(join(osHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), index);
	indexFile(join(config.homeDir, "state", "web-local.token"), index);
	known += indexEnvSecrets(env);
	log.info("secret_index_loaded", { known });
	return known;
}

/**
 * The part of {@link indexRuntimeSecrets} that never touches the token files: secret-named environment
 * variables and the files listed in `JABBU_SECRET_GUARD_FILES`. The dashboard seeds its index with this alone, so its
 * masking goes past the patterns without the dashboard reading the tokens. Returns how many values were indexed.
 */
export function indexEnvSecrets(env: Record<string, string | undefined>): number {
	let known = 0;
	const index = (candidate: string): void => {
		if (indexSecretValue(candidate)) known += 1;
	};

	for (const [name, value] of Object.entries(env)) {
		if (value === undefined || value === "" || !SECRET_ENV_NAME.test(name) || POINTER_ENV_NAME.test(name)) continue;
		index(value);
	}

	for (const path of (env.JABBU_SECRET_GUARD_FILES ?? "").split(":")) {
		if (path !== "") indexFile(path, index);
	}
	return known;
}
