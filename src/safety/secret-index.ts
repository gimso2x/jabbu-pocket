import { readFileSync } from "node:fs";
import type { JabbuConfig } from "../config";
import { readDiscordToken } from "../config";
import type { Logger } from "../log";
import { indexSecretValue } from "../redact";
import { indexUrlValue } from "./secret-url";

/**
 * Names that hold secret VALUES. Pointer-style names (`*_FILE`, `*_PATH`, …) hold
 * locations, not values, and are skipped. `*_URL` values are parsed for their credential parts instead.
 */
const SECRET_ENV_NAME =
	/API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?|AUTH|COOKIE|SESSION|(?:^|_)KEY$|(?:^|_)PASS(?:WORD|WD|PHRASE)?$|(?:^|_)PWD$/i;
const POINTER_ENV_NAME = /_(FILES?|PATH|DIR|ENV)$/i;
/** JSON object keys whose string values are treated as secrets. */
const SECRET_JSON_KEY =
	/token|secret|key|password|passwd|passphrase|pass|pwd|credential|refresh|access|private|cookie|auth|session/i;
/** Value shapes that are never secrets: dates, URLs, email addresses. */
const NOT_A_SECRET = /^\d{4}-\d{2}-\d{2}(T| )|^https?:\/\/[^\s]*$|^[^\s@]+@[^\s@]+\.[^\s@]+$/;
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
		if (typeof item === "string") {
			// Field-level extraction keeps non-secret metadata (model names etc.) out of the index: masking whole
			// config files caused over-masking upstream before this was tightened.
			if (SECRET_JSON_KEY.test(key) && !NOT_A_SECRET.test(item)) index(item);
			else if (SECRET_JSON_KEY.test(key) && /^https?:\/\//i.test(item)) indexUrlValue(item, index);
		} else {
			walkJson(item, index, SECRET_JSON_KEY.test(key));
		}
	}
}

function indexFile(path: string, index: (candidate: string) => void): void {
	let text: string;
	try {
		const bytes = readFileSync(path);
		const bom = bytes.subarray(0, 2).toString("hex");
		// UTF-16 by BOM, else UTF-8; NULs stripped (UTF-16 read as UTF-8 smears secrets as s\0e\0c\0…).
		const decoder = bom === "fffe" ? new TextDecoder("utf-16le") : bom === "feff" ? new TextDecoder("utf-16be") : null;
		text = (decoder === null ? bytes.toString("utf8") : decoder.decode(bytes)).replaceAll("\0", "");
	} catch {
		return; // a missing or unreadable source simply contributes nothing; it is logged by the caller's count
	}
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
	// In 256 KiB windows with a 32-char overlap, so no byte range is ever dropped: a secret past the old cut
	// was never indexed, and a 16-char match window straddling a cut is whole in one window.
	for (let at = 0; at < trimmed.length; at += MAX_FILE_BYTES) index(trimmed.slice(at, at + MAX_FILE_BYTES + 32));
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

	if (config.channels.discord !== undefined) {
		try {
			if (indexSecretValue(readDiscordToken(config))) known += 1;
		} catch {
			// Token problems are doctor's job; masking simply stays pattern-only until they are fixed.
		}
	}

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
		if (value === undefined || value === "" || POINTER_ENV_NAME.test(name)) continue;
		if (/_URL$/i.test(name)) indexUrlValue(value, index);
		else if (SECRET_ENV_NAME.test(name)) index(value);
	}

	for (const path of (env.JABBU_SECRET_GUARD_FILES ?? "").split(":")) {
		if (path !== "") indexFile(path, index);
	}
	return known;
}
