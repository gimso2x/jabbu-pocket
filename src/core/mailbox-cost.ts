import { subAgentWindowCost } from "../turn/cost-cap";
import { mainModelUsageCost } from "../turn/main-model-usage";
import {
	TURN_STOP_RATIO,
	TURN_WRAPUP_RATIO,
	turnCapStopReason,
	turnCapWarnText,
	turnCapWrapupSteerText,
} from "../turn/turn-cap";
import { abortCostCap } from "./mailbox-cost-abort";

/** Injected so tests use `FakeOmpDriver`; production builds an `RpcOmpDriver` for (origin, sessionDir). */
import type { ActiveTurn, MailboxHost } from "./mailbox-types";

// The ledger half (a finished turn's `usage_daily` charge) lives in `./mailbox-ledger`; these re-exports keep
// the existing importers (`mailbox.ts`, `mailbox-commands.ts`) stable.
export { chargeSessionWindow, liveTurnCost, recordDailyCost } from "./mailbox-ledger";

/** Turns that already received the one-shot wrap-up steer near `TURN_STOP_RATIO`. */
const wrapupSteered = new WeakSet<ActiveTurn>();

/**
 * Applies `costCap.turnUsd` to the turn's total: its own assistant calls plus the in-window sub-agent transcripts
 * and its own session file's in-window `model_usage` records: on reaching the ceiling the thread gets one warning
 * (the turn goes on); at `TURN_WRAPUP_RATIO` (2.5x) the running turn gets one wrap-up steer; at 3x it is aborted and
 * settled as `cost_cap`. Nothing runs without a ceiling or a live turn.
 */
export function judgeTurnCost(host: MailboxHost, turn: ActiveTurn): void {
	if (host.turn() !== turn) return;
	const cap = host.deps.costCap?.()?.turnUsd;
	if (cap === undefined) return;
	const spent = turn.costUsd + turn.subAgentUsd + turn.mainModelUsageUsd;
	if (spent <= 0 || turn.costStopReason !== undefined) return;
	if (spent >= cap * TURN_STOP_RATIO) {
		// The reason is kept on the turn: the final this abort causes settles with it (`#onFinal`).
		turn.costStopReason = turnCapStopReason(cap, spent);
		host.background("cost_cap_stop_failed", () => abortCostCap(host, turn, cap));
		return;
	}
	const { log, originKey } = host.deps;
	if (!turn.costSoftSent && spent >= cap) {
		turn.costSoftSent = true;
		log.info("cost_cap_turn_soft", { origin: originKey, opRef: turn.opRef, cost: spent, cap });
		host.deps.onTurnWarning?.({
			originKey,
			threadRef: turn.threadRef,
			text: turnCapWarnText(cap, spent),
			kind: "cost",
		});
	}
	if (!wrapupSteered.has(turn) && spent >= cap * TURN_WRAPUP_RATIO) {
		wrapupSteered.add(turn);
		log.info("cost_cap_turn_wrapup_steer", { origin: originKey, opRef: turn.opRef, cost: spent, cap });
		host.background("cost_cap_wrapup_steer_failed", async () => {
			const driver = host.driver();
			if (host.turn() !== turn || !driver || turn.finalArrived || turn.costStopReason !== undefined) return;
			await driver.steer(turnCapWrapupSteerText(cap, spent));
		});
	}
}

/**
 * Re-reads the sub-agent transcripts and the own session's `model_usage` (compaction, extension calls: never in
 * `#accrueTurnCost`), then judges. Off the actor's chain (file reads); a failure logs `turn_subagent_cost_failed`.
 */
export function refreshTurnFileCost(host: MailboxHost, turn: ActiveTurn): void {
	host.background("turn_subagent_cost_failed", async () => {
		if (host.turn() !== turn) return;
		const { originKey, log, clock, timezone } = host.deps;
		let file = turn.subAgentSessionFile;
		if (file === undefined) {
			const driver = host.driver();
			if (driver === undefined) return;
			try {
				file = (await driver.state()).sessionFile;
			} catch (error) {
				log.warn("turn_subagent_cost_failed", { origin: originKey, opRef: turn.opRef, error: String(error) });
				return;
			}
			if (file === undefined || file === "") return;
			turn.subAgentSessionFile = file;
		}
		const window = await subAgentWindowCost({
			sessionFile: file,
			from: turn.startedAt,
			to: clock.now(),
			timezone,
			cache: turn.subAgentCache,
			onReadError: (path, error) =>
				log.warn("turn_subagent_cost_failed", {
					origin: originKey,
					opRef: turn.opRef,
					file: path,
					error: String(error),
				}),
		});
		if (host.turn() !== turn) return;
		turn.subAgentUsd = window.cost;
		const main = await mainModelUsageCost({ sessionFile: file, from: turn.startedAt, to: clock.now(), timezone });
		if (host.turn() !== turn) return;
		turn.mainModelUsageUsd = main.cost;
		judgeTurnCost(host, turn);
	});
}
