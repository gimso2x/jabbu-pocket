import { classifyFailure } from "../core/failure-kind";

/**
 * A failed turn's notice body, owner-shaped (`[turn failed] …`) or peer-shaped: one or two leading mentions (rendered
 * `<@id>` or raw `{{mention:id}}` tokens) and then the peer failure mark (`PEER_FAILURE_MARK`). The peer shape is
 * anchored at the head so an answer merely quoting the mark later is not one.
 */
const PEER_FAILURE_HEAD =
	/^(?:\{\{mention:[A-Za-z0-9_]+\}\}|<@[A-Za-z0-9_]+>)(?: (?:\{\{mention:[A-Za-z0-9_]+\}\}|<@[A-Za-z0-9_]+>))? 응답 실패\(/;

/** Owner-facing notice when an unplanned restart interrupts an in-flight turn (no `[turn failed]` code prefix). */
export const INTERRUPTED_NOTICE = "⚠️ 봇이 재시작되어 처리 중이던 요청이 중단됐습니다. 다시 보내 주세요.";

/** Failure-notice shapes (owner `[turn failed] …`, restart notice, peer mention head) finish the thread as failed. */
export function failureNoticeBody(body: string): boolean {
	return body.startsWith("[turn failed]") || body === INTERRUPTED_NOTICE || PEER_FAILURE_HEAD.test(body);
}

/**
 * The failure reason a failure-notice body carries (`undefined` when it carries none): the owner shape's text after
 * `[turn failed] ` up to ` — `, the peer shape's text inside `응답 실패(...)`.
 */
function failureNoticeReason(body: string): string | undefined {
	if (body.startsWith("[turn failed] ")) {
		const rest = body.slice("[turn failed] ".length);
		const cut = rest.indexOf(" — ");
		return cut === -1 ? rest : rest.slice(0, cut);
	}
	const peer = /응답 실패\((.*?)\) — /.exec(body);
	return peer?.[1];
}

/**
 * Whether the notice reports a provider-limit failure. The mailbox escalation skips those (their own 24 h incident
 * owns the cause), so the `turns_failing` gate must too; a body with no extractable reason still counts.
 */
export function isProviderLimitFailureNotice(body: string): boolean {
	const reason = failureNoticeReason(body);
	return reason !== undefined && classifyFailure(reason).kind === "provider_limit";
}
