// 하루 비용 상한 판정: `!council`과 작업 백로그 큐 스윕이 같은 문구·같은 합계를 쓴다.
import { ledgerDay } from "../turn/cost-cap";
import { usd } from "../turn/turn-cap";
import { type DaemonContext, startedStore } from "./daemon-context";

/** Priced spend of every running turn (the ledger only sees settled turns); 0 without a router. */
export function liveTurnSpend(ctx: DaemonContext): number {
	const router = ctx.router;
	if (router === undefined) return 0;
	let total = 0;
	// `busyOrigins` only lists origins that already have a mailbox, so `mailbox()` creates none here.
	for (const originKey of router.busyOrigins()) total += router.mailbox(originKey).state.liveCostUsd ?? 0;
	return total;
}

/**
 * Why the day's cost cap refuses new paid work (absent: no cap, or still under it). The ledger only holds settled
 * turns, so the running turns' live spend is added; `extraPending` is today's not-yet-booked charges.
 */
export function dailyCostRefusal(ctx: DaemonContext, extraPending = 0): string | undefined {
	const cap = ctx.options.config.costCap?.dailyUsd;
	if (cap === undefined) return undefined;
	const day = ledgerDay(ctx.clock.now(), ctx.options.config.timezone);
	const booked = startedStore(ctx).dailyCost(day);
	const live = liveTurnSpend(ctx);
	const spent = booked + live + extraPending;
	return spent >= cap
		? `오늘 비용이 하루 상한에 닿았습니다(${usd(spent)} / ${usd(cap)}${live > 0 ? `, 진행 중인 턴 ${usd(live)} 포함` : ""}).`
		: undefined;
}
