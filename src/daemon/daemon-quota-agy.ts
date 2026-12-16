// agy 로그인 만료·복구 알림: 계정별 /usage 조회로 새로 만료·복구된 계정을 오너 알림 대상에 1회 올린다.
import type { JabbuConfig } from "../config";
import { collectAgyAccounts } from "../dashboard/usage-limits-agy";
import type { ProcessRunner } from "../omp/process-runner-types";
import {
	AGY_LOGIN_EXPIRED_CURSOR,
	applyAgyLoginTransitions,
	evaluateAgyLoginExpired,
	formatAgyLoginExpiredNotice,
	formatAgyLoginRecoveredNotice,
	parseAgyLoginExpiredTold,
} from "../ops/agy-login-expired";
import { DEFAULT_QUOTA_POLL_MINUTES } from "../ops/quota-gate";
import { redact } from "../redact";
import type { DaemonContext } from "./daemon-context";
import { postOwnerText } from "./daemon-owner-post";

/** agy 에이전트에 계정 풀이 있고 폴링 중이 아니며 주기(기본 5분)가 지났으면 true. quotaGate 설정과 무관하다. */
export function shouldPollAgy(config: JabbuConfig, polling: boolean, now: number, lastPollAt: number): boolean {
	if (config.agent !== "agy" || config.agyAccounts === undefined || polling) return false;
	return now - lastPollAt >= (config.quotaGate?.pollMinutes ?? DEFAULT_QUOTA_POLL_MINUTES) * 60_000;
}

/** 알림 1건을 올리고 성공 여부를 돌려준다. 실패는 경고만 남겨 다음 틱에 재시도한다. */
async function notify(ctx: DaemonContext, key: string, text: string, names: string[]): Promise<string[]> {
	if (names.length === 0) return [];
	if (await postOwnerText(ctx, key, redact(text))) return names;
	ctx.log.warn(`${key}_notice_failed`, { accounts: names });
	return [];
}

/** 게시·커서 쓰기 예외는 여기서 가둔다: 밖으로 새면 게이트 폴링이 실패로 덮인다. */
export async function pollAgyLoginExpired(ctx: DaemonContext, run: ProcessRunner): Promise<void> {
	const config = ctx.options.config;
	const accounts = config.agyAccounts;
	const store = ctx.store;
	if (accounts === undefined || store === undefined) return;
	try {
		const argv = config.dashboard?.usageLimits?.agy ?? [
			config.agyExecutable ?? "agy",
			"-p",
			"/usage",
			"--print-timeout",
			"25s",
		];
		const collected = await collectAgyAccounts(argv, accounts.dir, undefined, run, {
			...(accounts.appDataPrefix === undefined ? {} : { appDataPrefix: accounts.appDataPrefix }),
			allowStaleOnFailure: false,
		});
		const raw = store.getCursor(AGY_LOGIN_EXPIRED_CURSOR);
		const told = parseAgyLoginExpiredTold(raw);
		const transition = evaluateAgyLoginExpired(told, collected?.accounts);
		if (transition === undefined) return;
		if (transition.first) {
			ctx.log.info("agy_login_expired_first_suppressed", { accounts: transition.seed });
			const seed = JSON.stringify(transition.seed);
			if (seed !== raw) store.setCursor(AGY_LOGIN_EXPIRED_CURSOR, seed);
			return;
		}
		const addExpired = await notify(
			ctx,
			"agy_login_expired",
			formatAgyLoginExpiredNotice(transition.newlyExpired),
			transition.newlyExpired,
		);
		const removeRecovered = await notify(
			ctx,
			"agy_login_recovered",
			formatAgyLoginRecoveredNotice(transition.recovered),
			transition.recovered,
		);
		const next = JSON.stringify(
			applyAgyLoginTransitions(told ?? [], { addExpired, removeRecovered, presentAccounts: transition.present }),
		);
		if (next !== raw) store.setCursor(AGY_LOGIN_EXPIRED_CURSOR, next);
	} catch (error) {
		ctx.log.warn("agy_login_expired_failed", { error: redact(String(error)) });
	}
}
