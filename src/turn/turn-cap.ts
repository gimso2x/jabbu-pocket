// The live turn ceiling (`costCap.turnUsd`): its stop multiple, the warn/stop texts, the `$` formatter, and the
// priced cost of one assistant message — the pieces `mailbox-cost.ts` judges a turn by and `mailbox.ts` accrues.

/** `$12.34` — every owner-facing cost text of this module. A positive amount under a cent keeps its significant digits, so a cap of $0.005 never reads "$0.01 passed the cap $0.01". */
export function usd(value: number): string {
	if (value > 0 && value < 0.000001) return `$${value.toExponential(1)}`;
	return value > 0 && value < 0.01 ? `$${value.toFixed(6).replace(/0+$/, "")}` : `$${value.toFixed(2)}`;
}

/** The priced cost of one assistant message (`usage.cost.total`); 0 for anything else. */
export function messageCost(message: unknown): number {
	if (typeof message !== "object" || message === null) return 0;
	const { role, usage } = message as { role?: unknown; usage?: unknown };
	if (role !== "assistant" || typeof usage !== "object" || usage === null) return 0;
	const costs: unknown = "cost" in usage ? usage.cost : undefined;
	if (typeof costs !== "object" || costs === null || !("total" in costs)) return 0;
	const total: unknown = costs.total;
	return typeof total === "number" && Number.isFinite(total) ? total : 0;
}

/** Multiple of `turnUsd` at which the turn gets one wrap-up steer before the hard stop. */
export const TURN_WRAPUP_RATIO = 2.5;

/** Multiple of `turnUsd` at which the turn is stopped; below it the cap only warns. */
export const TURN_STOP_RATIO = 3;

/** Failure-reason prefix of that stop; `#onFinal` reads it as a spend brake, not a broken turn. */
export const COST_CAP_STOP_PREFIX = "cost_cap: ";

/** The thread notice when a turn first reaches `turnUsd`: the turn goes on, it is only stopped at the multiple. */
export function turnCapWarnText(cap: number, spent: number): string {
	return `⚠️ 이번 턴 비용 ${usd(spent)}이 턴 상한 ${usd(cap)}을 넘었습니다. ${usd(cap * TURN_STOP_RATIO)}에서 멈춥니다.`;
}

/** The one-shot steer sent at `TURN_WRAPUP_RATIO` so the running turn can wrap up before the hard stop. */
export function turnCapWrapupSteerText(cap: number, spent: number): string {
	return `[jabbu] 이번 턴 비용이 ${usd(spent)}에 도달해 곧 ${usd(cap * TURN_STOP_RATIO)}에서 강제 중단됩니다(상한 ${usd(cap)}의 ${TURN_STOP_RATIO}배). 새 탐색과 도구 호출을 멈추고 지금까지 확인한 결과, 남은 일, 이어갈 체크포인트(작업 레인이면 변경 커밋·인계 정리)를 바로 정리해 마무리하세요.`;
}

/** The failure reason of a turn stopped at 3x the ceiling (`cost_cap`, beside `stuck-loop`). */
export function turnCapStopReason(cap: number, spent: number): string {
	return `${COST_CAP_STOP_PREFIX}비용 상한 ${usd(cap)}의 ${TURN_STOP_RATIO}배를 넘어 턴을 멈췄습니다(이번 턴 ${usd(spent)})`;
}
