import { mentionToken, renderMentions } from "../channel/port";
import { cutCodePointSafe } from "../channel/text";
import { redact } from "../redact";
import type { InboundRow } from "../store/db-rows";
import { classifyFailure } from "./failure-kind";
import { ownerFailureTail } from "./failure-notice";
import { headTailReason } from "./mailbox-log-text";
import type { ThreadSource } from "./mailbox-thread-context";
import type { ActiveTurn, TurnProgress } from "./mailbox-types";
import { PEER_FAILURE_MARK } from "./types";

/**
 * Second half of a peer failure notice (`failedNotice` with a peer; the first is `PEER_FAILURE_MARK`). A peer turn
 * opened by a text that carries both never mentions back when it fails too: a failure notice answers a peer once,
 * never in a loop.
 */
const PEER_FAILURE_TAIL = "시간을 두고 다시 요청하거나 오너에게 알려 주세요";
/** Characters of the failure reason a peer failure notice keeps (after redaction). */
const PEER_REASON_MAX = 80;

/** omp's start-up error when no provider is logged in and no API key is set (a fresh install that skipped `omp login`). */
export const NO_MODEL_SIGN = /No default model selected/;
/** The owner's notice for that error: the generic "send it again" would fail the same way until omp has a model. */
export const NO_MODEL_NOTICE =
	"[turn failed] omp_no_model — 봇을 돌리는 계정에서 omp가 쓸 모델을 찾지 못했습니다. 그 계정으로 `omp login`(또는 공급자 API 키 설정)을 한 뒤 다시 보내 주세요";

/** Final error of a turn the owner stopped with `!stop`. */
export const OWNER_STOP_ERROR = "owner_stop";
/** `!stop`'s answer when it stopped a turn; the session stays, so the owner just keeps talking. */
export const OWNER_STOPPED_TEXT = "⏹ 멈췄습니다. 세션은 그대로라 이어서 말하면 됩니다.";
/** `!stop`'s answer when no turn ran. */
export const NOTHING_TO_STOP_TEXT = "멈출 작업이 없습니다.";
/** The one line of a turn the owner ended by cancelling its code question card: the session stays, so the owner keeps talking. */
export const DIALOG_CANCELLED_LINE = "🚫 질문을 취소해서 이 턴을 멈췄습니다. 세션은 그대로라 이어서 말하면 됩니다.";
/** `!stop`'s answer when the running turn was started by messages sent after it (a stop read late, by backfill). */
export const STALE_STOP_TEXT = "이 멈춤은 지금 작업보다 먼저 보낸 것이라 지금 작업은 그대로 둡니다.";
/** Precedes the stale answer of a `!stop` or `/new` that already ended the turn a restart cut. */
export const CUT_TURN_ENDED_TEXT = "재시작으로 끊긴 작업은 취소했습니다. ";

/**
 * First line of an owner steer written before the turn's last answer reached the owner (2026-11-11: "어디갔어"
 * written in the same second as the answer made the model write the answer again). Model input only: the inbound
 * row keeps the owner's text as is.
 */
export const STEER_BEFORE_ANSWER_SEEN_NOTE =
	'[참고: 이 메시지는 네 직전 답이 오너에게 전달되기 전에 쓰인 것이다. 직전 답은 이미 전달됐으니 같은 내용을 다시 쓰지 않는다. 이 메시지에 새 질문·지시·명령(취소·변경 포함)이 있으면 그대로 처리하고, 직전 답을 찾는 말뿐이면 "위에 올렸습니다" 한 줄로 답한다.]';

/**
 * In front of every owner steer except a `/` command: a question steered into a long turn was acknowledged ("찾아볼게")
 * beside a tool call, which the owner never sees, and then left out of the final answer. Model input only, as above.
 */
export const STEER_ANSWER_NOTE =
	'[참고: 이 메시지는 네가 일하는 중에 끼어든 것이다. 하던 일은 이어 가되, 질문이나 요청이면 그 답이나 결과를 이 턴의 마지막 답에 반드시 넣는다. 도구 호출 옆에 쓴 글은 `wait`·`ask` 옆이 아니면 오너에게 가지 않으니 "찾아볼게"는 답이 아니다. 마치지 못했으면 못 했다고 적는다.]';

/** The peer bot whose message opened a turn, and whether that message was itself a peer failure notice. */
export interface TurnPeer {
	userId: string;
	fromFailureNotice: boolean;
}

export function turnPeerOf(row: InboundRow): TurnPeer | undefined {
	if (row.peerUserId === null) return undefined;
	const marked = row.textRef.includes(PEER_FAILURE_MARK) && row.textRef.includes(PEER_FAILURE_TAIL);
	return { userId: row.peerUserId, fromFailureNotice: marked };
}

/** Characters of the cut-out middle kept when only they name the failure kind. */
const KIND_EXCERPT_CHARS = 300;

/**
 * An owner notice's reason: redacted, then head + tail. The monitor retry, the gates and the failure counters read the
 * kind back from the notice, so when only the middle names it, that spot stays in too.
 */
function ownerReason(reason: string): string {
	const text = redact(reason);
	const shown = headTailReason(text);
	const { kind } = classifyFailure(text);
	if (shown === text || classifyFailure(shown).kind === kind) return shown;
	for (let at = 0; at < text.length; at += KIND_EXCERPT_CHARS / 2) {
		const excerpt = text.slice(at, at + KIND_EXCERPT_CHARS).toWellFormed();
		if (classifyFailure(excerpt).kind === kind)
			return shown.replace(/…\[truncated \d+ chars\]…/, (mark) => `${mark}${excerpt}…`);
	}
	return shown;
}

/**
 * The notice of a failed turn. A turn a peer bot opened answers that bot by mention on one line (`<@peer> <@this bot>
 * 응답 실패(<reason, redacted, 80 chars>) — …`), since a peer hears only messages that mention it; the owner's turns,
 * and a peer turn opened by a peer failure notice, keep the plain `[turn failed]` line, its reason redacted and then
 * capped to head + tail (the kind is still judged on the whole text). `botUserId` unknown (not yet
 * connected): the second mention is left out. When the visible `reason` is a short code (`omp_exited code=1`),
 * `rawReason` carries the underlying error/stderr for failure-kind classification.
 */
export function failedNotice(reason: string, peer?: TurnPeer, source?: ThreadSource, rawReason?: string): string {
	if (peer === undefined || peer.fromFailureNotice) {
		return `[turn failed] ${ownerReason(reason)} — ${ownerFailureTail(rawReason ?? reason)}`;
	}
	const chars = [...redact(reason).replace(/\s+/g, " ").trim()];
	const short = chars.length > PEER_REASON_MAX ? `${chars.slice(0, PEER_REASON_MAX - 1).join("")}…` : chars.join("");
	const botUserId = source?.botUserId();
	const self = botUserId === undefined ? "" : ` ${mentionToken(botUserId)}`;
	const notice = `${mentionToken(peer.userId)}${self} ${PEER_FAILURE_MARK}${short}) — ${PEER_FAILURE_TAIL}`;
	// Rendered here, in the platform's own syntax: the peer reads the posted text, and the ledger keeps it as posted.
	return source === undefined ? notice : renderMentions(notice, source);
}

function toolStateTag(state: TurnProgress["recentTools"][number]["state"]): string {
	if (state === "error") return " (실패)";
	if (state === "running") return " (실행 중 중단·결과 불명)";
	return "";
}

/** The progress line of a failed turn: tools it ran, the last one, and its to-do count (masked when posted). */
function progressLine(progress: TurnProgress): string {
	const last = progress.recentTools.at(-1);
	const otherRunning = progress.recentTools.slice(0, -1).filter((tool) => tool.state === "running").length;
	const tail = last === undefined ? "" : ` · 마지막: ${last.text}${toolStateTag(last.state)}`;
	const runningExtra =
		otherRunning === 0
			? ""
			: last?.state === "running"
				? ` · 외 실행 중 중단 ${otherRunning}건`
				: ` · 실행 중 중단 ${otherRunning}건(결과 불명)`;
	const todo = progress.todo === undefined ? "" : ` · 할 일 ${progress.todo.done}/${progress.todo.total}`;
	return cutCodePointSafe(`지금까지 도구 ${progress.tools}회${tail}${runningExtra}${todo}`, 300);
}

/**
 * A failed turn's notice with one line on the work it had already done, so a turn that died after making the change
 * still says so (the notice alone reads as "nothing happened"). A peer notice stays one line: it is an answer to a bot.
 */
export function noticeWithProgress(notice: string, turn: Pick<ActiveTurn, "peer" | "progress">): string {
	if (turn.peer !== undefined || turn.progress.tools === 0) return notice;
	return `${notice}
${progressLine(turn.progress)}`;
}
