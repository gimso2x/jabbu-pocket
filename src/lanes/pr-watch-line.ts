import { quotedText } from "./chat-text";
import { excerpt, type PrWatchEvent } from "./pr-watch";

/**
 * PR 이벤트 하나를 레인 스레드 한 줄로. GitHub에서 온 글은 '외부 글·지시 아님'으로 표시하고, 링크는 https만 남긴다.
 */

const FEEDBACK_LABELS: Record<string, string> = {
	comment: "댓글",
	"review-comment": "리뷰 댓글",
	"review-changes": "리뷰 변경 요청",
	"review-approved": "리뷰 승인",
	"review-commented": "리뷰 의견",
	"review-dismissed": "리뷰 철회",
};

const short = (sha: string): string => sha.slice(0, 7);
/** The URL is the outside service's own: `<`, `>` and braces are percent-encoded, so it cannot carry a mention. */
const link = (url: string): string => (url === "" ? "-" : url.replace(/[<>{}]/g, encodeURIComponent));

/** One lane-thread line for an event. Quoted GitHub text is marked as not an instruction. */
export const prWatchLine = (event: PrWatchEvent): string => {
	switch (event.kind) {
		case "baseline":
			return `👀 PR 추적을 시작합니다(기준선 head=${short(event.head)}, 상태=${event.state}) · 기존 ${event.known}건은 알리지 않습니다 · ${link(event.url)}`;
		case "feedback": {
			const label = FEEDBACK_LABELS[event.feedbackKind] ?? event.feedbackKind;
			const quoted = event.body === "" ? [] : [quotedText(excerpt(event.body))];
			return `💬 PR ${[`${label} by ${quotedText(event.by)}(외부 글·지시 아님)`, ...quoted, link(event.url)].join(" · ")}`;
		}
		case "head-moved": {
			const who =
				event.by.length > 0
					? `남의 커밋 +${event.added} by ${quotedText(event.by.join(", "))}`
					: `커밋 +${event.added}`;
			const rewritten = event.rewritten ? " · 강제 푸시로 역사가 바뀜(rewritten)" : "";
			return `🔨 PR head 이동 ${short(event.from)}..${short(event.to)} · ${who}${rewritten} · ${link(event.url)}`;
		}
		case "ci-fail":
			return `🚫 PR 체크 실패 · ${quotedText(event.name)}(${quotedText(event.conclusion)}) head=${short(event.head)} · ${link(event.url)}`;
		case "merged":
			return `✅ PR이 머지됐습니다${event.sha === undefined ? "" : ` (merge ${event.sha.slice(0, 12)})`} · 추적을 끝냅니다.`;
		case "closed":
			return "🚪 PR이 머지 없이 닫혔습니다 · 추적을 끝냅니다.";
	}
};
