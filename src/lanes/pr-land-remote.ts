import { join } from "node:path";
import type { JabbuConfig } from "../config";
import type { LaneLandMode } from "./pr-land-steps";

/** `<recordsRepo>/release/denylist.txt` — the leak-check denylist, as `LaneLandMode.denylistFile` carries it. */
export const denylistOf = (recordsRepo: string | undefined): Pick<LaneLandMode, "denylistFile"> =>
	recordsRepo === undefined ? {} : { denylistFile: join(recordsRepo, "release", "denylist.txt") };

/** How a [TASK] repository on a `dispatchHosts` host lands: the local repository's `lanes.land` entry, and the host to reach it. */
export interface RemoteLandMode extends LaneLandMode {
	mode: "ff" | "pr";
	/** The `lanes.land` key: the repository's path on this machine. */
	localRepo: string;
	/** The repository's path on `host` (`remotes[host]`). */
	remoteRepo: string;
	/** `dispatchHosts[host].ssh`. */
	ssh: string;
}

/**
 * The `lanes.land` entry whose `remotes[host]` is `repo` (the task's repository on that host); `undefined` when no
 * entry names it or the host is not configured. Without such a `remotes` entry the host's own `repos` mapping (this
 * machine's path → the host's, the one dispatch starts the task with) names the local clone, whose `lanes.land` entry
 * decides the mode.
 */
export function landModeOfRemote(
	config: Pick<JabbuConfig, "lanes" | "recordsRepo" | "dispatchHosts">,
	host: string,
	repo: string,
): RemoteLandMode | undefined {
	const hostEntry = config.dispatchHosts?.[host];
	const ssh = hostEntry?.ssh;
	if (hostEntry === undefined || ssh === undefined) return undefined;
	const land = config.lanes?.land ?? {};
	const byRemotes = Object.entries(land).find(([, entry]) => entry.remotes?.[host] === repo)?.[0];
	const byHostRepos = Object.entries(hostEntry.repos ?? {}).find(([, remote]) => remote === repo)?.[0];
	const localRepo = byRemotes ?? byHostRepos;
	const entry = localRepo === undefined ? undefined : land[localRepo];
	if (localRepo === undefined || entry === undefined) return undefined;
	return { mode: entry.mode, localRepo, remoteRepo: repo, ssh, config: entry, ...denylistOf(config.recordsRepo) };
}
