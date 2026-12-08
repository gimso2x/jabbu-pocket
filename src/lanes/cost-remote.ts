// The remote branch of `laneCost`: a lane on a `dispatchHosts` host keeps its sessions on the host, so its totals
// come from the remote summarizer instead of the local fs. Unknown stays unknown: an unreachable host (or a failed
// enumeration) is `undefined`, never $0 — an empty remote dir is the only true zero.
import { dirname } from "node:path";
import type { DispatchHostConfig } from "../config-dispatch-hosts";
import type { ProcessRunner } from "../dispatch/omp";
import { readRemoteSessionTotals } from "../dispatch/omp-remote-read";
import type { UsageTotals } from "../turn/usage";
import { laneRemoteTargetOf } from "./remote-lane-target";
import type { LaneMeta, LaneRow } from "./status";

/** What `laneCost` reads: the local session dir, or the remote lane's meta for the host branch (only `host` and
 * the remote session dir are ever read, so a partial meta is enough). */
export type LaneCostLane = Pick<LaneRow, "sessionDir"> & {
	meta?: Partial<LaneMeta>;
	name?: string;
	cwd?: string;
};

/** The seams a remote lane cost needs: the live `dispatchHosts` and the ssh runner. */
export interface LaneCostRemoteSeams {
	dispatchHosts: () => Record<string, DispatchHostConfig> | undefined;
	run?: ProcessRunner;
}

/**
 * A remote lane's session totals from its host: every epoch and sub-agent transcript under the origin dir
 * (`dirname(remoteSessionDir)`), the same files the local branch sums. `undefined` when the lane has no resolvable
 * host target, or the host cannot be read; never throws.
 */
export async function remoteLaneCost(
	lane: { meta?: Partial<LaneMeta>; name?: string; cwd?: string },
	seams?: LaneCostRemoteSeams,
): Promise<UsageTotals | undefined> {
	const target = laneRemoteTargetOf(lane, seams?.dispatchHosts());
	if (target === undefined) return undefined;
	try {
		return await readRemoteSessionTotals(target.sshTarget, dirname(target.remoteSessionDir), {}, seams?.run);
	} catch {
		return undefined;
	}
}
