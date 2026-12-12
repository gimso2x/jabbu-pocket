// OAuth 자격증명 비활성 알림: 한 조회의 `disabledCredentials`에서 처음 보인 프로바이더를 오너 알림 대상에 1회 올린다.
import type { UsageResponse } from "../omp/usage-json";
import {
	disabledProvidersOf,
	formatDisabledNotice,
	newlyDisabled,
	OAUTH_DISABLED_CURSOR,
	parseDisabledTold,
	withDisabledTold,
} from "../ops/oauth-disabled";
import { redact } from "../redact";
import type { DaemonContext } from "./daemon-context";
import { postOwnerText } from "./daemon-owner-post";

/** 게시·커서 쓰기 예외는 여기서 가둔다: 밖으로 새면 정상 갱신된 게이트 스냅샷이 `quota_gate_poll_failed`로 덮인다. */
export async function noteDisabledCredentials(ctx: DaemonContext, response: UsageResponse): Promise<void> {
	const store = ctx.store;
	if (store === undefined) return;
	try {
		const raw = store.getCursor(OAUTH_DISABLED_CURSOR);
		const told = parseDisabledTold(raw);
		const current = disabledProvidersOf(response);
		// 첫 조회: 이 목록은 데몬보다 오래됐을 수 있으니 기록만 하고 방금 생긴 일처럼 알리지 않는다.
		if (told === undefined) {
			ctx.log.info("oauth_disabled_first_suppressed", { providers: current });
			store.setCursor(OAUTH_DISABLED_CURSOR, JSON.stringify(current));
			return;
		}
		const fresh = newlyDisabled(told, current);
		let alerted: string[] = [];
		if (fresh.length > 0) {
			const posted = await postOwnerText(ctx, "oauth_disabled", redact(formatDisabledNotice(fresh)));
			if (posted) alerted = fresh;
			else ctx.log.warn("oauth_disabled_notice_failed", { providers: fresh });
		}
		const next = JSON.stringify(withDisabledTold(told, current, alerted));
		if (next !== raw) store.setCursor(OAUTH_DISABLED_CURSOR, next);
	} catch (error) {
		ctx.log.warn("oauth_disabled_failed", { error: redact(String(error)) });
	}
}
