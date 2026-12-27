// The grey lines under approval cards, and the reminder that calls the owner before a card's deadline.
import { cutCodePointSafe } from "../channel/text";

/** How long before its deadline an unanswered card calls the owner once more. */
export const REMINDER_LEAD_MS = 10 * 60 * 1000;
/** Characters of the request summary the reminder keeps. */
const REMINDER_SUMMARY_LIMIT = 200;

/** The reminder: the owner's mention and the deadline, then the summary on one line with the card link when there is one. */
export function reminderNote(
	ownerMention: string,
	shownSummary: string,
	cardUrl: string | undefined,
	expiresAt: number,
	deadline: Intl.DateTimeFormat,
): string {
	const line = shownSummary.replace(/\s+/g, " ").trim();
	const short = line.length > REMINDER_SUMMARY_LIMIT ? `${cutCodePointSafe(line, REMINDER_SUMMARY_LIMIT)}…` : line;
	const link = cardUrl === undefined ? "" : ` (<${cardUrl}|카드 보기>)`;
	return `${ownerMention} ⏰ 승인 요청이 아직 열려 있습니다 — ${deadline.format(expiresAt)}까지 답이 없으면 거부로 처리됩니다\n${short}${link}`;
}

/** The mirror's grey line: buttons only (a thread reply here is an ordinary message), the canonical card, the deadline. */
export function mirrorNote(
	cardChannel: string,
	cardUrl: string | undefined,
	expiresAt: number,
	deadline: Intl.DateTimeFormat,
): string {
	const canonical = cardUrl === undefined ? `<#${cardChannel}>` : `<${cardUrl}|#escalation에서 보기>`;
	return `버튼으로 답해 주세요(이 스레드의 글 답장은 승인으로 세지 않음) · 정본 카드: ${canonical} · ⏳ ${deadline.format(expiresAt)}까지 답이 없으면 거부로 처리됩니다`;
}

export function deadlineNote(expiresAt: number, timeoutMs: number, deadline: Intl.DateTimeFormat): string {
	return `⏳ ${deadline.format(expiresAt)}까지 버튼이나 이 스레드 답장이 없으면 거부로 처리됩니다(${Math.round(timeoutMs / 60_000)}분)`;
}
