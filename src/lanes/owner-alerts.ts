import { cutCodePointSafe } from "../channel/text";
import { classifyFailure, formatResetHint } from "../core/failure-kind";
import { redact } from "../redact";
import { chatText, quotedText } from "./chat-text";

export type LaneAlertKind = "stall" | "turn_failures" | "provider_limit";

const ISO_STAMP = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const INTERNAL_ORIGIN = /\b(?:jabbu\/(?:work|task)|discord\/(?:ch|dm))\/[^\s,;)]+/g;
const UUID_TOKEN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const SESSION_TOKEN = /\b(?:sess|op|opref)[=_-][a-zA-Z0-9._:-]+\b/gi;

/**
 * Redacts secrets, strips internal IDs/ISO timestamps, and clips at a word boundary so owner-facing lane alerts never
 * expose raw session tokens or cut a word in half (`#448`).
 */
export function clipOwnerWords(raw: string, maxChars = 160): string {
	const cleaned = redact(raw)
		.replace(ISO_STAMP, "")
		.replace(INTERNAL_ORIGIN, "")
		.replace(UUID_TOKEN, "")
		.replace(SESSION_TOKEN, "")
		.replace(/\s+/g, " ")
		.trim();
	if (cleaned === "" || Array.from(cleaned).length <= maxChars) return cleaned;
	const sliced = cutCodePointSafe(cleaned, Math.max(1, maxChars - 1));
	const lastSpace = sliced.lastIndexOf(" ");
	const boundary =
		lastSpace >= Math.floor(sliced.length * 0.55) ? sliced.slice(0, lastSpace).trimEnd() : sliced.trimEnd();
	return `${boundary}…`;
}

/** Concise owner-language failure reason mapped from `classifyFailure`. */
export function ownerFailureSummary(reason: string): string {
	const info = classifyFailure(reason);
	switch (info.kind) {
		case "auth":
			return "인증 또는 로그인 상태 확인이 필요합니다";
		case "provider_limit":
			return info.resetAt === undefined
				? "사용량 한도에 도달했습니다"
				: `${formatResetHint(info.resetAt)} 사용량 한도가 풀립니다`;
		case "context_overflow":
			return "대화 컨텍스트 용량이 가득 찼습니다";
		case "payload_too_large":
			return "요청 첨부 크기나 개수가 공급자 한도를 넘었습니다";
		case "model_rejected":
			return "설정된 모델을 사용할 수 없습니다";
		case "tool_history_rejected":
			return "세션 도구 이력이 어긋나 새 정리가 필요합니다";
		case "transient":
			return "일시적인 네트워크 또는 서버 오류가 이어졌습니다";
		case "omp_silent_exit":
			return "omp가 오류 출력 없이 스스로 끝났습니다";
		case "stuck_loop":
			return "같은 도구 호출이 반복돼 턴을 멈췄습니다";
		default: {
			const clipped = clipOwnerWords(reason, 90);
			return clipped === "" ? "실행 오류가 반복됐습니다" : clipped;
		}
	}
}

export interface LaneOwnerAlertInput {
	kind: LaneAlertKind;
	title: string;
	detail?: string;
	silentMinutes?: number;
	model?: string;
}

/**
 * Formats a 1-2 sentence Korean owner alert for work lanes without internal IDs, timestamps, or
 * failure counters (`#448`).
 */
export function formatLaneOwnerAlert(input: LaneOwnerAlertInput): string {
	const title = quotedText(clipOwnerWords(input.title, 60) || "작업");
	if (input.kind === "stall") {
		const mins = input.silentMinutes !== undefined ? `${Math.max(1, input.silentMinutes)}분째 ` : "";
		return `⏳ 「${title}」 작업이 ${mins}응답이 멈춰 있습니다. 계속 기다리거나 아래 버튼으로 중단할 수 있습니다.`;
	}
	if (input.kind === "turn_failures") {
		const summary = chatText(ownerFailureSummary(input.detail ?? ""));
		return `🚨 「${title}」 작업이 반복해서 실패해 멈춤 확인이 필요합니다(${summary}). 스레드를 확인하거나 아래 버튼으로 중단해 주세요.`;
	}
	const info = classifyFailure(input.detail ?? "");
	const reset = info.resetAt === undefined ? "" : ` (${formatResetHint(info.resetAt)} 재개 예정)`;
	const model = input.model ? ` \`${input.model}\`` : "";
	return `⚠️ 「${title}」 작업이${model} 사용량 한도에 걸렸습니다${reset}. 한도가 풀릴 때까지 대기하거나 다른 모델로 전환해 주세요.`;
}
