// The `supervisor` and `timers` doctor lines: a daemon started by hand passes every other check, yet nothing restarts
// it after a crash, the backup/gc timers never run, and apply/`!restart` SKIP. These lines name that state.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultHomeDir } from "../config";
import { findDaemonUnits, SYSTEMCTL_TIMEOUT_MS, spawnRunner } from "../ops/apply";
import type { Runner } from "../ops/run-types";
import { UnitHomeUnreadableError } from "../ops/unit-home";
import { differingUnits, UNITS_WARN } from "../ops/units-render";
import { hasUserSession, NO_SYSTEMD_GUIDE } from "../ops/user-session";

const sameDir = (a: string, b: string): boolean => {
	try {
		return realpathSync(a) === realpathSync(b);
	} catch {
		return a === b;
	}
};

/**
 * `warn` lines only (never a failure: a fresh install runs doctor before it registers the units). No systemd user
 * session: one `supervisor` line. A session but no active unit running `repoDir`'s daemon for `homeDir`: one
 * `supervisor` line. A unit whose `Environment=` is unparseable warns by name instead, and the scan continues so a
 * healthy unit still counts; with no healthy unit the `supervisor` line says to fix the broken unit file first.
 * That unit found: a `timers` line for each of `<unit>-backup.timer`/`<unit>-gc.timer` not active, and a `units`
 * line for each installed unit of its set that differs from what `units render` writes now (a packaged fix such as
 * `OOMPolicy=continue` that never reached the host's unit file).
 */
export async function checkSupervisor(
	deps: {
		run: Runner;
		pathEnv: string;
		homeDir: string;
		repoDir: string;
		defaultHome: string;
		/** The installed unit files (`~/.config/systemd/user`) and the bun and HOME `units render` would use. */
		unitFiles: { dir: string; home: string; bun: string };
	},
	warn: (name: string, detail: string) => void,
): Promise<void> {
	const { run, pathEnv, homeDir, repoDir, defaultHome, unitFiles } = deps;
	const options = { env: { PATH: pathEnv }, timeoutMs: SYSTEMCTL_TIMEOUT_MS };
	if (!(await hasUserSession(run, options))) {
		warn(
			"supervisor",
			`no systemd user session: no restart after a crash, no backup/gc timers, apply and !restart SKIP (see ${NO_SYSTEMD_GUIDE})`,
		);
		return;
	}
	// An unreadable unit home is reported by name; the scan still completes, so a healthy unit still counts.
	let unreadable: string[] = [];
	const units = await findDaemonUnits(run, pathEnv, repoDir, defaultHome).catch((error) => {
		if (error instanceof UnitHomeUnreadableError) {
			unreadable = error.unreadable;
			for (const unit of error.unreadable)
				warn("supervisor", `unit ${unit} has an unreadable JABBU_HOME (unparseable Environment=): fix the unit file`);
			return error.found;
		}
		return []; // no user bus or systemctl failed: no units are known
	});
	const found = units.find((u) => sameDir(u.homeDir, homeDir));
	if (found === undefined) {
		warn(
			"supervisor",
			unreadable.length > 0
				? `no active systemd user unit runs this home's daemon: fix the unreadable unit file first (${unreadable.join(", ")}), then re-check`
				: `no active systemd user unit runs this home's daemon: no restart after a crash, apply and !restart SKIP (units render, then systemctl --user enable --now <unit>)`,
		);
		return;
	}
	const base = found.unit.replace(/\.service$/, "");
	for (const timer of [`${base}-backup.timer`, `${base}-gc.timer`]) {
		let state = "unknown";
		try {
			const result = await run(["systemctl", "--user", "is-active", timer], options);
			if (result.code === 0) continue;
			state = result.stdout.trim() || `rc=${result.code}`;
		} catch {
			// systemctl could not be spawned: the state stays unknown
		}
		warn("timers", `${timer} ${state} (systemctl --user enable --now ${timer})`);
	}
	const { differing, render, refused } = differingUnits({
		unitDir: unitFiles.dir,
		unit: found.unit,
		homeDir: found.homeDir,
		values: { bun: unitFiles.bun, repoDir, home: unitFiles.home },
	});
	for (const name of differing)
		warn(
			UNITS_WARN,
			refused === undefined
				? `${name} differs from packaging/ (compare: ${render} --dry-run; replace: move it away, ${render}, systemctl --user daemon-reload)`
				: `${name} differs from packaging/ and units render no longer takes this install: ${refused}`,
		);
}

/** `checkSupervisor` with this process's PATH, spawning runner, default home, and this user's unit files and bun. */
export const checkSupervisorDefault = (
	homeDir: string,
	repoDir: string,
	warn: (name: string, detail: string) => void,
): Promise<void> => {
	const home = process.env.HOME || homedir();
	return checkSupervisor(
		{
			run: spawnRunner,
			pathEnv: process.env.PATH ?? "/usr/bin:/bin",
			homeDir,
			repoDir,
			defaultHome: defaultHomeDir({}),
			unitFiles: { dir: join(home, ".config", "systemd", "user"), home, bun: process.execPath },
		},
		warn,
	);
};
