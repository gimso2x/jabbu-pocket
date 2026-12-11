// 한도 소진 예고 알림: 한 조회의 사용량 응답을 훑어 초기화 전에 바닥날 속도의 한도를 오너 알림 대상에 창마다 한 번 올린다.
import type { UsageResponse } from "../omp/usage-json";
import { evaluatePace, formatPaceWarning, parsePaceTold, QUOTA_PACE_CURSOR, withTold } from "../ops/quota-pace";
import { redact } from "../redact";
import { type DaemonContext, ownerTarget } from "./daemon-context";

/** 게시·커서 쓰기 예외는 여기서 가둔다: 밖으로 새면 정상 갱신된 게이트 스냅샷이 `quota_gate_poll_failed`로 덮인다. */
export async function notePace(
	ctx: DaemonContext,
	response: UsageResponse,
	cfg: { holdPct: number; providers?: readonly string[] | undefined },
	now: number,
): Promise<void> {
	const store = ctx.store;
	if (store === undefined) return;
	try {
		const raw = store.getCursor(QUOTA_PACE_CURSOR);
		const prior = parsePaceTold(raw);
		const first = prior === undefined;
		const { warnings, told } = evaluatePace(response, prior ?? {}, {
			now,
			holdPct: cfg.holdPct,
			providers: cfg.providers,
			first,
		});
		if (first) {
			ctx.log.info("quota_pace_first_suppressed", { keys: Object.keys(told) });
		}
		let next = told;
		if (warnings.length > 0) {
			const owner = ownerTarget(ctx, "quota_pace");
			const timezone = ctx.options.config.timezone;
			const text = redact(warnings.map((warning) => formatPaceWarning(warning, timezone)).join("\n"));
			const posted = await postSafely(owner, text);
			if (posted) next = withTold(told, warnings);
			else ctx.log.warn("quota_pace_notice_failed", { keys: warnings.map((warning) => warning.key) });
		}
		const serialized = JSON.stringify(next);
		if (serialized !== raw) store.setCursor(QUOTA_PACE_CURSOR, serialized);
	} catch (error) {
		ctx.log.warn("quota_pace_failed", { error: redact(String(error)) });
	}
}

async function postSafely(owner: ReturnType<typeof ownerTarget>, text: string): Promise<boolean> {
	if (owner === undefined) return false;
	try {
		return await owner.adapter.postNotice(owner.channel, text);
	} catch {
		return false;
	}
}
