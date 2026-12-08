// The remote half of `chargeSessionWindow` (`mailbox-ledger.ts`): when the origin is a remote lane its session
// file is a host path, so the turn window is summed on the host instead of read locally.
import { dirname } from "node:path";
import { type RemoteSessionTarget, readRemoteSessionTotals } from "../dispatch/omp-remote-read";
import type { WindowCost } from "../turn/cost-cap";
import type { MailboxDeps } from "./mailbox-types";

/**
 * The remote half of `chargeSessionWindow`: the host sums the turn window `[from, to]` over the session file's dir
 * (the main file plus its sub-agent transcripts, split by ledger day). The `charged:` cursor is deliberately not
 * used — the host has no cursor position in a local file — so the caller deletes the cursor with the charge.
 */
export async function remoteSessionWindowCost(
	deps: MailboxDeps,
	target: RemoteSessionTarget,
	file: string,
	from: number,
	to: number,
): Promise<WindowCost> {
	const totals = await readRemoteSessionTotals(
		target.sshTarget,
		dirname(file),
		{ from, to, timezone: deps.timezone, mainFile: file },
		target.run,
	);
	return { cost: totals.costTotal, calls: totals.calls, byDay: totals.byDay };
}
