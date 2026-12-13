// `!restart` on its own: refuses a draining daemon, a monitor origin and a thread with no platform, then hands the
// detached apply to the daemon's `restartProvider` (the mailbox itself never spawns the apply).

import type { MailboxHost } from "./mailbox-types";
import { platformOfThreadRef } from "./normalize";
import { MONITOR_ORIGIN_PREFIX } from "./origin-prefixes";
import { RESTART_DRAINING_TEXT, RESTART_REFUSED_TEXT } from "./types";

/** `!restart`: refuses monitor/draining origins; otherwise launches detached apply via daemon provider. */
export async function restartCommand(host: MailboxHost, threadRef: string): Promise<string> {
	if (host.deps.isDraining?.()) return RESTART_DRAINING_TEXT;
	const platform = platformOfThreadRef(threadRef);
	if (host.deps.originKey.startsWith(MONITOR_ORIGIN_PREFIX) || platform === undefined) return RESTART_REFUSED_TEXT;
	if (host.deps.restartProvider === undefined) return "재시작이 연결되지 않았습니다";
	return await host.deps.restartProvider(host.deps.originKey, threadRef);
}
