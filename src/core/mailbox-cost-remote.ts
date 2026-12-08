// The remote half of `refreshTurnFileCost` (`mailbox-cost.ts`): when the origin is a remote lane its session file
// is a host path, so the window sum comes from the host instead of the local readers.
import { dirname } from "node:path";
import { readRemoteSessionTotals } from "../dispatch/omp-remote-read";
import type { ActiveTurn, MailboxHost } from "./mailbox-types";

/**
 * The remote half of `refreshTurnFileCost`: when the origin is a remote lane (`deps.remoteSessionTarget`), the
 * turn's sub-agent and `model_usage` spend come from the host's window sum (`[startedAt, now]`, main file in
 * `model_usage` mode so its `model_usage` records split off from the sub-agent transcripts). Returns true when the
 * turn is remote — the caller then skips the local path and judges. A host failure logs
 * `turn_subagent_cost_failed` and keeps the turn's prior values (never silently 0); a host path is never written
 * to `turn.subAgentSessionFile`, where a local-only reader would re-read it as 0.
 */
export async function refreshRemoteTurnFileCost(host: MailboxHost, turn: ActiveTurn): Promise<boolean> {
	const target = host.deps.remoteSessionTarget?.(host.deps.originKey);
	if (target === undefined) return false;
	const { originKey, log, clock } = host.deps;
	const driver = host.driver();
	if (driver === undefined) return true;
	let file: string | undefined;
	try {
		file = (await driver.state()).sessionFile;
	} catch (error) {
		log.warn("turn_subagent_cost_failed", { origin: originKey, opRef: turn.opRef, error: String(error) });
		return true;
	}
	if (file === undefined || file === "") return true;
	let totals: Awaited<ReturnType<typeof readRemoteSessionTotals>>;
	try {
		totals = await readRemoteSessionTotals(
			target.sshTarget,
			dirname(file),
			{ from: turn.startedAt, to: clock.now(), mainFile: file, mainMode: "model_usage" },
			target.run,
		);
	} catch (error) {
		log.warn("turn_subagent_cost_failed", { origin: originKey, opRef: turn.opRef, file, error: String(error) });
		return true;
	}
	if (host.turn() !== turn) return true;
	const main = totals.mainModelUsage?.cost ?? 0;
	turn.subAgentUsd = totals.costTotal - main;
	turn.mainModelUsageUsd = main;
	return true;
}
