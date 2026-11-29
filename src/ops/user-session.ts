// Hosts without a systemd user session (containers, cloud VMs whose shell never opens a login session): the daemon
// runs without its unit there, so apply, `!restart` and the backup/gc timers cannot work. Callers name that cause
// instead of a bare systemctl failure.
import type { Runner, RunOptions } from "./run-types";

/** Guide section for running jabbu without systemd. */
export const NO_SYSTEMD_GUIDE = "docs/guide.md#systemd-없는-호스트";

/** Whether `systemctl --user` reaches a user manager on this host (a spawn failure counts as no). */
export async function hasUserSession(run: Runner, options: RunOptions): Promise<boolean> {
	try {
		return (await run(["systemctl", "--user", "show-environment"], options)).code === 0;
	} catch {
		return false;
	}
}
