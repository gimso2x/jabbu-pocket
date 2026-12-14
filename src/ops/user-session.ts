// Hosts without a systemd user session (containers, cloud VMs whose shell never opens a login session): the daemon
// runs without its unit there, so apply, `!restart` and the backup/gc timers cannot work. Callers name that cause
// instead of a bare systemctl failure.
import type { Runner, RunOptions } from "./run-types";

/** Guide section for running jabbu without systemd. */
export const NO_SYSTEMD_GUIDE = "docs/install.md#systemd-없는-호스트";

/** Whether `systemctl --user` reaches a user manager on this host (a spawn failure counts as no). */
export async function hasUserSession(run: Runner, options: RunOptions): Promise<boolean> {
	try {
		return (await run(["systemctl", "--user", "show-environment"], options)).code === 0;
	} catch {
		return false;
	}
}

/** The "restart by hand" sentence when this host has no user session (`ko`: the chat wording); undefined when it has one. */
export async function noUserSessionHint(run: Runner, options: RunOptions, ko = false): Promise<string | undefined> {
	if (await hasUserSession(run, options)) return undefined;
	return ko
		? `이 호스트에는 systemd user 세션이 없습니다. 데몬을 손으로 재시작하세요: ${NO_SYSTEMD_GUIDE}`
		: `no systemd user session: restart the daemon by hand, see ${NO_SYSTEMD_GUIDE}`;
}

/** `text` with the parenthesised hint when this host has no user session. */
export async function withNoUserSessionHint(
	text: string,
	run: Runner,
	options: RunOptions,
	ko = false,
): Promise<string> {
	const hint = await noUserSessionHint(run, options, ko);
	return hint === undefined ? text : `${text} (${hint})`;
}
