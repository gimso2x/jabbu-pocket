import { existsSync, lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import { type JabbuConfig, loadConfig, SETTINGS_ONLY } from "../config";
import type { LoadConfigOptions } from "../config-validate";
import { escapeControl } from "../escape-control";

/**
 * Config for the CLI levers (bundle cap, off-site target). A home without a config.json keeps the defaults —
 * `jabbu-pocket backup` must work on a db-only home (it is the recovery tool) — while a config that exists but is invalid
 * fails loudly, so a broken `maxBundleBytes` or `offsite` never silently reverts to "off". What only a daemon start
 * needs (token files, repositories, overlays) is not checked unless `options` asks for it.
 */
export function loadConfigIfPresent(
	homeDir: string,
	options: LoadConfigOptions = SETTINGS_ONLY,
): JabbuConfig | undefined {
	// The link itself counts: one that loops or points nowhere is a config that cannot be read, not a home without one.
	return lstatSafe(join(homeDir, "config.json")) === undefined ? undefined : loadConfig(homeDir, options);
}

/**
 * For a command that needs an initialized home: true when there is no config.json. A link that loops or points nowhere
 * throws `config_unreadable` instead, so the owner is not told to set up a home that is already there.
 */
export function lacksConfig(homeDir: string): boolean {
	const path = join(homeDir, "config.json");
	if (existsSync(path)) return false;
	if (lstatSafe(path) !== undefined) loadConfig(homeDir, { checkTokens: false });
	return true;
}

/** Verifies `homeDir` is a directory containing `jabbu.db`; writes a clear stderr line and returns false otherwise. */
export function hasHomeDatabase(command: string, homeDir: string): boolean {
	const dbPath = join(homeDir, "jabbu.db");
	if (!leadsSomewhere(dbPath)) {
		process.stderr.write(`${command}: no database at ${escapeControl(dbPath)}\n`);
		return false;
	}
	return true;
}

/** False for a missing path and for a looping or dangling link; any other failure (an unsearchable home) throws. */
function leadsSomewhere(path: string): boolean {
	try {
		return statSync(path, { throwIfNoEntry: false }) !== undefined;
	} catch (error) {
		// ENOTDIR: a home that is a file holds no database either.
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ELOOP" || code === "ENOTDIR") return false;
		throw error;
	}
}

/** `lstatSync` returning `undefined` on missing/inaccessible paths without throwing. */
export function lstatSafe(path: string) {
	try {
		return lstatSync(path, { throwIfNoEntry: false });
	} catch {
		return undefined;
	}
}
