// The `supervisor` and `timers` doctor lines: a daemon started by hand passes every other check, yet nothing restarts
// it after a crash, the backup/gc timers never run, and apply/`!restart` SKIP. These lines name that state.
import { realpathSync } from "node:fs";
import { defaultHomeDir } from "../config";
import { findDaemonUnits, SYSTEMCTL_TIMEOUT_MS, spawnRunner } from "../ops/apply";
import type { Runner } from "../ops/run-types";
import { UnitHomeUnreadableError } from "../ops/unit-home";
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
 * That unit found: a `timers` line for each of `<unit>-backup.timer`/`<unit>-gc.timer` not active.
 */
export async function checkSupervisor(
	deps: { run: Runner; pathEnv: string; homeDir: string; repoDir: string; defaultHome: string },
	warn: (name: string, detail: string) => void,
): Promise<void> {
	const { run, pathEnv, homeDir, repoDir, defaultHome } = deps;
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
	const unit = units.find((u) => sameDir(u.homeDir, homeDir))?.unit;
	if (unit === undefined) {
		warn(
			"supervisor",
			unreadable.length > 0
				? `no active systemd user unit runs this home's daemon: fix the unreadable unit file first (${unreadable.join(", ")}), then re-check`
				: `no active systemd user unit runs this home's daemon: no restart after a crash, apply and !restart SKIP (units render, then systemctl --user enable --now <unit>)`,
		);
		return;
	}
	const base = unit.replace(/\.service$/, "");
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
}

/** `checkSupervisor` with this process's PATH, spawning runner and default home. */
export const checkSupervisorDefault = (
	homeDir: string,
	repoDir: string,
	warn: (name: string, detail: string) => void,
): Promise<void> =>
	checkSupervisor(
		{
			run: spawnRunner,
			pathEnv: process.env.PATH ?? "/usr/bin:/bin",
			homeDir,
			repoDir,
			defaultHome: defaultHomeDir({}),
		},
		warn,
	);
