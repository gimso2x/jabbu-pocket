import { REPETITION_ABORT_PREFIX, REPETITION_LOOP_NOTICE } from "../omp/repetition-guard";
import { COST_CAP_STOP_PREFIX } from "../turn/turn-cap";
import { classifyFailure, type FailureKind, formatResetHint } from "./failure-kind";

/**
 * Canonical owner-facing guidance body per failure kind (no leading space, no trailing `.`).
 * `ownerFailureTail` and `toolFreeFailureTail` share this table; only the leading space /
 * trailing `.` differ by call site. Where the two tails disagreed, the table keeps the owner
 * wording: it is the more accurate one (auth: resending alone cannot help until the owner
 * fixes login/keys; tool history: it states the turn cannot continue). `provider_limit` is
 * the quota (non-`rate_limited`) form, fixed to the tool-free wording: the queue is
 * auto-held on a provider-limit failure, so the owner must wait for recovery first.
 * `{reset}` is filled with the reset hint (`"15m 뒤 "`, `"12:15 이후 "`) or empty.
 */
const FAILURE_TAILS: Record<FailureKind, string> = {
	provider_limit: "공급자 한도입니다. {reset}여유가 회복된 뒤 다시 보내거나 `!model`로 모델을 바꾸세요",
	context_overflow: "대화가 너무 길어 이어갈 수 없습니다. `!new`(또는 `!compact`) 뒤 다시 보내 주세요",
	auth: "봇 계정 인증 문제입니다. 다시 보내도 같습니다 — 오너가 로그인·키를 확인해야 합니다",
	payload_too_large:
		"첨부 이미지·파일 크기나 개수가 공급자 한도를 넘었습니다. 첨부를 줄이거나 `!compact`(또는 `!new`) 뒤 다시 보내 주세요",
	model_rejected: "설정한 모델을 공급자가 거부했습니다. `!model`로 다른 모델로 바꾼 뒤 다시 보내 주세요",
	tool_history_rejected: "세션의 도구 호출 기록이 어긋나 이어갈 수 없습니다. `!new`로 새 세션을 연 뒤 다시 보내 주세요",
	provider_refusal:
		"공급자 거절 또는 콘텐츠 필터로 중단됐습니다. 이미 끝난 작업을 확인한 뒤 `!new`로 새 세션을 열어 필요한 요청만 다시 보내 주세요(자동 재전송 안 함)",
	schema_enforcement_failed:
		"모델 출력이 엄격한 도구 스키마에 맞지 않아 중단됐습니다. 요청이나 도구 인자를 단순화해 다시 보내 주세요(자동 재전송 안 함)",
	transient: "다시 보내 주세요",
	omp_silent_exit: "omp가 오류 출력 없이 스스로 끝났습니다. 다시 보내 주세요",
	stuck_loop: "같은 도구 호출이 반복돼 턴을 멈췄습니다. 지시를 바꿔 다시 보내 주세요",
	unknown: "다시 보내 주세요",
};

/** Short-window rate-limit body; `{reset}` is the reset hint, or `"잠시 뒤 "` when unknown. */
const RATE_LIMITED_TAIL = "일시적 요청 속도 제한입니다. {reset}다시 보내 주세요";

/** Fills the `{reset}` slot of a tail template (`fallback` when no reset moment is known). */
function fillReset(template: string, resetAt: string | undefined, fallback = ""): string {
	return template.replace("{reset}", resetAt === undefined ? fallback : `${formatResetHint(resetAt)} `);
}

/** Shared tail body for `reason`, without leading space or trailing `.`. */
function failureTailBody(reason: string): string {
	if (reason.startsWith(REPETITION_ABORT_PREFIX)) return REPETITION_LOOP_NOTICE.replace(/\.$/, "");
	if (reason.startsWith(COST_CAP_STOP_PREFIX)) {
		return "비용 상한에 닿아 멈췄습니다. 계속하려면 `!new`로 새 세션을 열거나 비용 상한을 확인한 뒤 다시 보내 주세요";
	}
	const { kind, limitScope, resetAt } = classifyFailure(reason);
	if (kind === "provider_limit" && limitScope === "rate_limited") {
		return fillReset(RATE_LIMITED_TAIL, resetAt, "잠시 뒤 ");
	}
	return fillReset(FAILURE_TAILS[kind], resetAt);
}

/** Classifies `reason` and builds the owner-facing guidance tail after `[turn failed] <reason> — `. */
export function ownerFailureTail(reason: string): string {
	return failureTailBody(reason);
}

/** Builds the trailing guidance sentence (leading space included) for `toolFreeClosureNotice`. */
export function toolFreeFailureTail(reason: string): string {
	return ` ${failureTailBody(reason)}.`;
}
