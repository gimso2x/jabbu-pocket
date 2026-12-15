import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type JabbuConfig, readDiscordToken } from "../config";
import type { Logger } from "../log";
import { indexSecretValue } from "../redact";
import { indexUrlValue } from "./secret-url";

/** Secret-value env names. `*_FILE`/`*_PATH`/… point to locations and are skipped; `*_URL` indexes credential parts. */
const SECRET_ENV_NAME =
	/API_?KEY|PRIVATE_?KEY|BEARER|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?|CONNECTION_?STRING|AUTH|COOKIE|SESSION|(?:^|_)KEY$|(?:^|_)PASS(?:WORD|WD|PHRASE)?$|(?:^|_)PWD$|(?:^|_)(?:PAT|JWT)$/i;
const POINTER_ENV_NAME = /_(FILES?|PATH|DIR|ENV)$/i;
/** JSON object keys whose string values are treated as secrets. */
const SECRET_JSON_KEY =
	/token|secret|key|password|passwd|passphrase|pass|pwd|credential|connection_?string|refresh|access|private|cookie|auth|session/i;
/** Value shapes that are never secrets: dates, URLs, email addresses (a local part holds no colon, so a schemeless `user:password@host` stays indexed). */
const NOT_A_SECRET = /^\d{4}-\d{2}-\d{2}(T| )|^https?:\/\/[^\s]*$|^[^\s@:]+@[^\s@]+\.[^\s@]+$/;
const MAX_FILE_BYTES = 256 * 1024;

function walkJson(value: unknown, index: (candidate: string) => void, secretParent = true): void {
	if (typeof value === "string") {
		if (secretParent && !NOT_A_SECRET.test(value)) index(value);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) walkJson(item, index, secretParent);
		return;
	}
	if (typeof value !== "object" || value === null) return;
	for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
		const secretKey = SECRET_JSON_KEY.test(key);
		if (typeof item === "string") {
			// Field-level extraction keeps non-secret metadata (model names etc.) out of the index: masking whole
			// config files caused over-masking upstream before this was tightened.
			if (!secretKey) continue;
			if (!NOT_A_SECRET.test(item)) index(item);
			else if (/^https?:\/\//i.test(item)) indexUrlValue(item, index);
		} else {
			walkJson(item, index, secretKey);
		}
	}
}

function indexFile(path: string, index: (candidate: string) => void): void {
	let trimmed: string;
	try {
		const bytes = readFileSync(path);
		const bom = bytes.subarray(0, 2).toString("hex");
		// UTF-16 by BOM, else UTF-8; NULs stripped (UTF-16 read as UTF-8 smears secrets as s\0e\0c\0…).
		const decoder = bom === "fffe" ? new TextDecoder("utf-16le") : bom === "feff" ? new TextDecoder("utf-16be") : null;
		trimmed = (decoder === null ? bytes.toString("utf8") : decoder.decode(bytes)).replaceAll("\0", "").trim();
	} catch {
		return; // a missing or unreadable source simply contributes nothing; it is logged by the caller's count
	}
	if (trimmed === "") return;
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			walkJson(JSON.parse(trimmed), index);
			return;
		} catch {
			// not valid JSON after all: fall through to whole-file indexing
		}
	}
	// In 256 KiB windows with a 32-char overlap, so no byte range is ever dropped: a secret past the old cut
	// was never indexed, and a 16-char match window straddling a cut is whole in one window.
	for (let at = 0; at < trimmed.length; at += MAX_FILE_BYTES) index(trimmed.slice(at, at + MAX_FILE_BYTES + 32));
}

/** Indexes the regular files directly inside a real (non-symlink) directory; no recursion, symlinks and unreadable entries are skipped. */
function indexSecretsDir(dir: string, index: (candidate: string) => void): void {
	let names: string[];
	try {
		if (!lstatSync(dir).isDirectory()) return;
		names = readdirSync(dir);
	} catch {
		return; // a missing or unreadable directory simply contributes nothing
	}
	for (const name of names) {
		const path = join(dir, name);
		try {
			if (!lstatSync(path).isFile()) continue;
		} catch {
			continue; // an entry that vanished or cannot be inspected is skipped
		}
		indexFile(path, index);
	}
}

/**
 * Seeds the redaction value index at startup from the Discord token, agy/web token files, the regular files of
 * `<homeDir>/secrets`, secret env vars and `JABBU_SECRET_GUARD_FILES` (colon-separated). Startup-only and always on. Returns the indexed value count.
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
	indexSecretsDir(join(config.homeDir, "secrets"), index);
	known += indexEnvSecrets(env);
	log.info("secret_index_loaded", { known });
	return known;
}

/**
 * Like {@link indexRuntimeSecrets} without token files (env vars + `JABBU_SECRET_GUARD_FILES`), for the dashboard.
 */
export function indexEnvSecrets(env: Record<string, string | undefined>): number {
	let known = 0;
	const index = (candidate: string): void => {
		if (indexSecretValue(candidate)) known += 1;
	};
	for (const [name, value] of Object.entries(env)) {
		if (value === undefined || value === "" || POINTER_ENV_NAME.test(name)) continue;
		if (/_(?:URL|URI|DSN|WEBHOOK)$/i.test(name)) indexUrlValue(value, index);
		else if (SECRET_ENV_NAME.test(name)) index(value);
	}
	for (const path of (env.JABBU_SECRET_GUARD_FILES ?? "").split(":")) {
		if (path !== "") indexFile(path, index);
	}
	return known;
}
