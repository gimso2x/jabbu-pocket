// omp's own spend warning reaches the owner through the turn-warning path (`onTurnWarning` kind `cost`), the same
// notice route the turn ceiling uses. Kept apart from `mailbox-cost.ts` so the mailbox's own cost judgement stays one
// concern, and so the mailbox body carries a single call line.
import { costWarningText } from "../omp/cost-warning";
import type { OmpEvent } from "../omp/driver";
import type { ActiveTurn, MailboxDeps } from "./mailbox-types";

/** Turns whose warning already went out: omp sends one warning per session, and a re-delivered frame must not repeat it. */
const warnedTurns = new WeakSet<ActiveTurn>();

/** Relays omp's spend warning in `event` to the turn's thread once per turn; nothing without a turn or a warning. */
export function relayCostWarning(deps: MailboxDeps, event: OmpEvent, turn: ActiveTurn | undefined): void {
	const text = costWarningText(event);
	if (text === undefined || turn === undefined || warnedTurns.has(turn)) return;
	warnedTurns.add(turn);
	deps.log.info("omp_cost_warning", { origin: deps.originKey, opRef: turn.opRef });
	deps.onTurnWarning?.({ originKey: deps.originKey, threadRef: turn.threadRef, text, kind: "cost" });
}
