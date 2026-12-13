import { accessSync, constants, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { LOG_FILES } from "./logfile";

/** Live log file facts, read cheaply; `undefined` when the daemon has never started in the home. */
export interface LogHealth {
	/** Absolute path of the live file (`<home>/logs/jabbu.log`). */
	path: string;
	/** Bytes in the live file. */
	sizeBytes: number;
	/** The daemon can keep appending (log directory and live file both writable). */
	writable: boolean;
	/** Archived rotations present (`jabbu.log.1` .. `.4`). */
	rotated: number;
}

/** The live log file of a home. Never throws: a missing or non-file live path reads as `undefined`. */
export function logHealth(homeDir: string): LogHealth | undefined {
	const path = join(homeDir, "logs", "jabbu.log");
	try {
		const stat = statSync(path);
		if (!stat.isFile()) return undefined;
		let writable = false;
		try {
			accessSync(join(homeDir, "logs"), constants.W_OK | constants.X_OK);
			accessSync(path, constants.W_OK);
			writable = true;
		} catch {
			// not writable: reported, not thrown
		}
		let rotated = 0;
		for (let slot = 1; slot < LOG_FILES; slot++) if (existsSync(`${path}.${slot}`)) rotated += 1;
		return { path, sizeBytes: stat.size, writable, rotated };
	} catch {
		return undefined;
	}
}

/** How long `cachedLogHealth` reuses one read: `status` asks far more often than the live file changes. */
const HEALTH_CACHE_MS = 2_000;
let cachedHealth: { home: string; at: number; value: LogHealth | undefined } | undefined;

/** `logHealth` behind a 2 s TTL for the daemon's status path; the CLI and doctor keep the exact read. */
export function cachedLogHealth(homeDir: string): LogHealth | undefined {
	const now = performance.now();
	if (cachedHealth === undefined || cachedHealth.home !== homeDir || now - cachedHealth.at >= HEALTH_CACHE_MS)
		cachedHealth = { home: homeDir, at: now, value: logHealth(homeDir) };
	return cachedHealth.value;
}

/**
 * The `logs` doctor check: the daemon refuses to start when the log directory is unwritable, so doctor must not
 * clear a home whose logs it cannot write. A missing directory is fine (the daemon creates it) when the home is
 * writable; a live file wider than 0600 is a warning (the daemon tightens it on open, so it should not persist).
 */
export function checkLogs(
	homeDir: string,
	report: (ok: boolean, name: string, detail: string) => void,
	warn: (name: string, detail: string) => void,
): void {
	const dir = join(homeDir, "logs");
	try {
		if (!statSync(dir).isDirectory()) {
			report(false, "logs", `${dir} is not a directory (the daemon cannot create jabbu.log there)`);
			return;
		}
	} catch {
		// Missing: the daemon creates it, so only a home that cannot hold it fails. A home that does not exist at
		// all is not a permissions problem: say so instead of pointing at writability.
		try {
			accessSync(homeDir, constants.W_OK | constants.X_OK);
		} catch (inner) {
			if ((inner as NodeJS.ErrnoException).code === "ENOENT") {
				report(false, "logs", `${dir} missing (home ${homeDir} does not exist: run the \`init\` command first)`);
				return;
			}
			report(false, "logs", `${dir} missing and ${homeDir} is not writable (the daemon cannot create it)`);
			return;
		}
		report(true, "logs", `${dir} not created yet (the daemon creates it at start)`);
		return;
	}
	try {
		accessSync(dir, constants.W_OK | constants.X_OK);
	} catch {
		report(false, "logs", `${dir} is not writable (the daemon refuses to start: log_dir_unwritable)`);
		return;
	}
	const live = join(dir, "jabbu.log");
	try {
		if (existsSync(live) && !statSync(live).isFile()) {
			report(false, "logs", `${live} is not a file (the daemon cannot append to it)`);
			return;
		}
	} catch {
		// A stat race: the health read below reports what it can.
	}
	const health = logHealth(homeDir);
	if (health === undefined) {
		report(true, "logs", `${dir} writable, no jabbu.log yet`);
		return;
	}
	if (!health.writable) {
		report(false, "logs", `${health.path} is not writable (the daemon refuses to start: log_dir_unwritable)`);
		return;
	}
	try {
		if ((statSync(health.path).mode & 0o077) !== 0)
			warn("logs", `${health.path} is world-readable (the daemon tightens it to 0600 on open)`);
	} catch {
		// A stat race: skip the mode warning, the ok line below still reports.
	}
	report(
		true,
		"logs",
		`${health.path} ${health.sizeBytes} bytes, ${health.rotated} rotation${health.rotated === 1 ? "" : "s"}, writable`,
	);
}
