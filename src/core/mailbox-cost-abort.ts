// The cost-cap abort half of `mailbox-cost.ts`, split out so that file stays under its LOC limit: the turn that
// passed 3x its ceiling is aborted and settled through the normal final path.
import { turnCapStopReason } from "../turn/turn-cap";
import type { ActiveTurn, MailboxHost } from "./mailbox-types";

/**
 * Aborts a turn that passed 3x its ceiling and settles it through the normal final path with the `cost_cap`
 * reason (a failure notice to the thread, but no failure count: `#onFinal` skips `#noteTurnFailure`). A final that
 * settled the turn first wins; this then does nothing. An abort that failed stops the child before the drain.
 */
export async function abortCostCap(host: MailboxHost, turn: ActiveTurn, cap: number): Promise<void> {
	const driver = host.driver();
	if (!driver || host.turn() !== turn) return;
	const { originKey, log } = host.deps;
	const spent = turn.costUsd + turn.subAgentUsd + turn.mainModelUsageUsd;
	const reason = turn.costStopReason ?? turnCapStopReason(cap, spent);
	log.warn("cost_cap_turn_stop", { origin: originKey, opRef: turn.opRef, cost: spent, cap });
	let stopFirst = false;
	try {
		await driver.abort();
	} catch (error) {
		stopFirst = true;
		log.warn("cost_cap_abort_failed", { origin: originKey, opRef: turn.opRef, error: String(error) });
	}
	if (host.turn() !== turn || host.driver() !== driver) return;
	await host.onFinal(driver, { opRef: turn.opRef, status: "aborted", text: "", error: reason }, stopFirst);
}
