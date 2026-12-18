import { readFileSync } from "node:fs";
import { join } from "node:path";
import { linuxProc, type ProcSource } from "../core/terminate-tree";
import { holderAlive, type LockInfo } from "../lock";
import { findOrphans, linuxProcDetails, type ProcDetails } from "../ops/orphan-reaper";
import { hostHomeMark } from "./daemon-orphan-sweep";

/** Test seams; the defaults read the real `/proc`. */
export interface OrphanCheckDeps {
	proc?: ProcSource;
	details?: ProcDetails;
}

/** Read-only: warns when omp RPC children carrying this home's mark are not the running daemon's (with no live daemon, every marked one counts). */
export function checkOrphanOmp(
	homeDir: string,
	warn: (name: string, detail: string) => void,
	deps: OrphanCheckDeps = {},
): void {
	const { proc = linuxProc, details = linuxProcDetails } = deps;
	const daemonPid = liveDaemonPid(homeDir);
	const { roots } = findOrphans({ homeMark: hostHomeMark(homeDir), daemonPid, proc, details });
	if (roots.length === 0) return;
	const pids = roots.map((root) => root.pid).join(",");
	warn(
		"orphan omp",
		`${roots.length} omp rpc process(es) of this home are not the running daemon's (pids ${pids}); left behind by a daemon that died — ${
			daemonPid >= 0
				? "the running daemon's next sweep (within a minute) stops them"
				: "the daemon's next start stops them"
		}`,
	);
}

/** The pid holding `<homeDir>/jabbu.lock` while that process is alive; -1 without a live holder (no lock, another shape, a dead holder). */
function liveDaemonPid(homeDir: string): number {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(homeDir, "jabbu.lock"), "utf8"));
		if (typeof parsed !== "object" || parsed === null) return -1;
		const { pid, bootId, startedAt } = parsed as Partial<LockInfo>;
		if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || typeof bootId !== "string" || bootId === "")
			return -1;
		const recordedStartedAt = typeof startedAt === "number" && Number.isFinite(startedAt) ? startedAt : undefined;
		return holderAlive(pid, bootId, undefined, undefined, recordedStartedAt) ? pid : -1;
	} catch {
		// catch-ok: unreadable or missing lock means no known live daemon pid
		return -1;
	}
}
