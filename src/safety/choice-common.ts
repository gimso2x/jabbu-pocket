import { cutCodePointSafe } from "../channel/text";
import type { OmpDialogRequest, OmpDialogResponse } from "../omp/driver";
import { type FormField, isArrayChoice } from "../omp/form";

/** Max characters of a choice card body before windowing to unanswered items. */
const CARD_TEXT_LIMIT = 2850;
/** More options than this: a numbered list and "번호로 답장" instead of buttons. */
export const MAX_CHOICE_BUTTONS = 5;
/**
 * omp times a dialog out by itself at its `timeout`; the card's own deadline comes this much earlier so a partly
 * answered `ask` reaches omp with the owner's answers (omp's own timeout would overwrite them with its defaults).
 */
const DEADLINE_LEAD_MS = 1_000;
export const OPTION_ONLY_HINT = "↪ 번호나 선택지 이름으로 답해 주세요";
/** The free-text answer of a `noAutoPick` question the card got no answer to: omp hands it to the model and the turn goes on. */
export const HOLD_NOTICE =
	"[jabbu] 시간 안에 오너의 답이 없었습니다. 빠진 칸도 오너가 고른 것이 아닙니다. 아무 선택지도 고르지 말고, 이 질문은 최종 답변 끝에 글로 적은 뒤 턴을 끝내세요.";

/**
 * The form data of the `open` fields nobody answered: `notice` in each one that takes free text, the others left out.
 * With none that takes it, omp would report them as answered empty (a lone checkbox reads as unchecked), so the notice,
 * with what the owner did answer (`kept`), goes in as the first one's value: omp refuses a value that is no option and
 * the model reads it in the tool error. A `<booldeck>` card takes only a boolean and left out it reads as skipped by the
 * owner: with nothing else open the notice goes in as a field name, which omp refuses and quotes.
 */
export function noticeData(open: readonly FormField[], notice: string, kept = ""): Record<string, string | string[]> {
	const askable = open.filter((field) => field.kind === "text" || !field.deck);
	const free = askable.filter((field) => field.kind === "text" || field.other);
	const text = free.length > 0 || kept === "" ? notice : `${notice} 오너가 답한 것: ${kept}`;
	if (askable.length === 0 && open.length > 0) return { [text]: "" };
	return Object.fromEntries(
		(free.length > 0 ? free : askable.slice(0, 1)).map((field) => [
			field.name,
			field.kind === "choice" && isArrayChoice(field) ? [text] : text,
		]),
	);
}

/** Card deadline for a dialog: just before omp's own `timeout`, else the broker default. */
export function deadlineOf(request: OmpDialogRequest): number | undefined {
	if (!("timeout" in request) || request.timeout === undefined) return undefined;
	return Math.max(request.timeout - DEADLINE_LEAD_MS, 0);
}

/**
 * `request` with `elapsedMs` off its `timeout`: omp's timer runs from the moment it asked and picks the defaults when it
 * ends first, so what passed before the card was posted comes out of the card's deadline.
 */
export function withElapsed(request: OmpDialogRequest, elapsedMs: number): OmpDialogRequest {
	if (!("timeout" in request) || request.timeout === undefined) return request;
	return { ...request, timeout: Math.max(request.timeout - elapsedMs, 0) };
}

/**
 * The answer that selects nothing: every `ask` question carries `notice` as its free-text ("Other") answer, a form
 * answers as {@link noticeData}. Undefined for the other dialogs.
 */
export function noticeAnswer(request: OmpDialogRequest, notice: string): OmpDialogResponse | undefined {
	if (request.method === "ask")
		return { answers: request.questions.map(({ id }) => ({ id, selectedOptions: [], customInput: notice })) };
	return request.method === "form" ? { data: noticeData(request.form.fields, notice) } : undefined;
}

/** True when the whole reply is the cancel word (`취소`/`cancel`). */
export const isCancelWord = (raw: string): boolean => /^(취소|cancel)$/i.test(raw.trim());

/** A reply of nothing but option numbers: `1`, `1.`, `1, 3`. */
export const NUMBERS_ONLY = /^[\s,]*\d+\.?(?:[\s,]+\d+\.?)*[\s,]*$/;

/** A reply naming an option: its 1-based number (`2`, `2.`) or its exact label. */
export function optionOf(labels: readonly string[], text: string): number | undefined {
	const trimmed = text.trim();
	// A bare number is a row index when in range; otherwise it may still be an exact label ("2024").
	const index = /^\d+$/.test(trimmed) ? Number(trimmed) - 1 : -1;
	if (index >= 0 && index < labels.length) return index;
	const exact = labels.indexOf(trimmed);
	if (exact !== -1) return exact;
	return /^\d+\.$/.test(trimmed) ? optionOf(labels, trimmed.slice(0, -1)) : undefined;
}

/** `1. label` lines of a numbered option list; a recommended one is marked unless its label already says so. */
export function numbered(labels: readonly string[], recommended: (index: number) => boolean = () => false): string {
	const mark = (label: string, i: number) =>
		recommended(i) && !/\((?:추천|recommended)\)/i.test(label) ? " (추천)" : "";
	return labels.map((label, i) => `${i + 1}. ${label}${mark(label, i)}`).join("\n");
}

/** One item of a card: its heading, the numbered options (none: undefined) and how to answer it. */
export interface CardPart {
	head: string;
	options?: string | undefined;
	how: string;
}

const blockOf = ({ head, options, how }: CardPart): string =>
	options === undefined ? `${head}\n${how}` : `${head}\n${options}\n${how}`;

/** A block too tall for `room` is trimmed in its prose, keeping the numbered options and the reply hint. */
function squeeze(part: CardPart, room: number): string {
	const { head, options, how } = part;
	if (options === undefined || blockOf(part).length <= room) return cutCodePointSafe(blockOf(part), room);
	const headRoom = room - options.length - how.length - 2;
	if (headRoom >= 20) return `${cutCodePointSafe(head, headRoom - 1)}…\n${options}\n${how}`;
	const budget = room - how.length - 2;
	if (budget <= 0) return cutCodePointSafe(how, room);
	const headLen = Math.max(1, Math.floor(budget / 4));
	const cutHead = headLen >= head.length ? head : `${cutCodePointSafe(head, headLen - 1)}…`;
	const rest = budget - cutHead.length;
	return rest <= 1 ? `${cutHead}\n${how}` : `${cutHead}\n${cutCodePointSafe(options, rest - 1)}…\n${how}`;
}

/**
 * The card body: header and one block per item. When all blocks exceed `limit`, keeps whole blocks in a sliding window
 * anchored on the first open item and reports the remaining count.
 */
export function fitCardWindow(
	header: string,
	parts: readonly CardPart[],
	firstOpen: number,
	itemWord: string,
	limit = CARD_TEXT_LIMIT,
): string {
	const blocks = parts.map(blockOf);
	const full = `${header}\n${blocks.join("\n\n")}`;
	if (full.length <= limit || blocks.length === 0) return full;
	const windowFrom = (start: number): { end: number; text: string } => {
		const prefix = start > 0 ? `${header}\n✅ 1~${start}번 답변 완료` : header;
		const through = (end: number, body: string): string => {
			const left = blocks.length - end;
			const more = `\n\n… 외 ${itemWord} ${left}개 (앞 ${itemWord}에 답하면 이어서 표시됩니다)`;
			return `${prefix}\n${body}${left > 0 ? more : ""}`;
		};
		let end = start;
		while (end < blocks.length && through(end + 1, blocks.slice(start, end + 1).join("\n\n")).length <= limit) end++;
		if (end > start) return { end, text: through(end, blocks.slice(start, end).join("\n\n")) };
		const room = Math.max(1, limit - through(start + 1, "").length);
		return { end: start + 1, text: through(start + 1, squeeze(parts[start] as CardPart, room)) };
	};
	const first = windowFrom(0);
	return firstOpen >= first.end ? windowFrom(firstOpen).text : first.text;
}
