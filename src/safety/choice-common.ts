import { cutCodePointSafe } from "../channel/text";
import type { OmpDialogRequest, OmpDialogResponse } from "../omp/driver";
import { type FormField, isArrayChoice } from "../omp/form";
import type { ChoiceCardHandle } from "./choice-types";

/** Max characters of a choice card body before windowing to unanswered items. */
export const CARD_TEXT_LIMIT = 2850;
/** More options than this: a numbered list and "번호로 답장" instead of buttons. */
export const MAX_CHOICE_BUTTONS = 5;
/** A card allows at most 25 elements in one actions block; an `ask` question past it is answered by number. */
export const MAX_CARD_BUTTONS = 25;
/**
 * omp times a dialog out by itself at its `timeout`; the card's own deadline comes this much earlier so a partly
 * answered `ask` reaches omp with the owner's answers (omp's own timeout would overwrite them with its defaults).
 */
const DEADLINE_LEAD_MS = 1_000;
const TIMEOUT_LINE = (fallback: string) => `⌛ 시간 초과: ${fallback}로 처리됨`;
export const CANCELLED_LINE = "🚫 취소됨";
/** What the deadline does to a card of a turn the owner did not start (`ApprovalOrigin.noAutoPick`). */
export const HOLD_FALLBACK = "보류";
export const HOLD_TIMEOUT_LINE = "⌛ 시간 초과: 보류 — 자동으로 고르지 않았습니다";
/** The free-text answer of a question such a card got no answer to: omp hands it to the model and the turn goes on. */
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
	if (request.method === "form") return { data: noticeData(request.form.fields, notice) };
	return undefined;
}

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

/** Ends the card for a non-answer: the timeout or the withdrawal line, and the matching omp response. */
export async function endUnanswered(
	card: ChoiceCardHandle,
	kind: "timeout" | "cancelled",
	fallback: string,
): Promise<OmpDialogResponse> {
	await card.close(kind === "timeout" ? TIMEOUT_LINE(fallback) : CANCELLED_LINE);
	return kind === "timeout" ? { cancelled: true, timedOut: true } : { cancelled: true };
}

/** `Q1. ` prefix for multi-question headings, and non-duplicating ` (추천)` option suffix. */
export const questionPrefix = (index: number, many: boolean): string => (many ? `Q${index + 1}. ` : "");
export const recommendSuffix = (s: string, on: boolean) =>
	on && !/\((?:추천|recommended)\)/i.test(s) ? " (추천)" : "";

export interface CardBlockPart {
	head: string;
	block: string;
	options?: string | undefined;
	how?: string | undefined;
}

/** Fits choice-card blocks within `limit`, sliding to `firstOpen` and trimming prose before options/hints. */
export function fitCardWindow(
	header: string,
	parts: readonly CardBlockPart[],
	firstOpen: number,
	itemWord: string,
	limit = CARD_TEXT_LIMIT,
): string {
	const blocks = parts.map((part) => part.block);
	const full = `${header}\n${blocks.join("\n\n")}`;
	if (full.length <= limit || blocks.length === 0) return full;

	const compact = (part: CardBlockPart | undefined, avail: number): string => {
		const block = part?.block ?? "";
		const head = part?.head ?? "";
		const options = part?.options ?? "";
		const how = part?.how ?? "";
		if (part?.options === undefined || how === "") return cutCodePointSafe(block, avail);
		const whole = `${head}\n${options}\n${how}`;
		if (whole.length <= avail) return whole;
		const headBudget = avail - options.length - how.length - 2;
		if (headBudget >= 20) return `${cutCodePointSafe(head, headBudget - 1)}…\n${options}\n${how}`;
		if (avail <= how.length + 2) return cutCodePointSafe(how, avail);
		const budget = Math.max(1, avail - how.length - 2);
		const headLen = Math.min(head.length, Math.max(1, Math.floor(budget / 4)));
		const trimmedHead = headLen >= head.length ? head : `${cutCodePointSafe(head, headLen - 1)}…`;
		const rest = budget - trimmedHead.length;
		if (rest <= 1) return `${trimmedHead}\n${how}`;
		return `${trimmedHead}\n${cutCodePointSafe(options, rest - 1)}…\n${how}`;
	};

	const fitWindow = (start: number): { end: number; text: string } => {
		const prefix = start > 0 ? `${header}\n✅ 1~${start}번 답변 완료` : header;
		const footer = (endIdx: number) =>
			endIdx < blocks.length - 1
				? `\n\n… 외 ${itemWord} ${blocks.length - 1 - endIdx}개 (앞 ${itemWord}에 답하면 이어서 표시됩니다)`
				: "";
		let out = prefix;
		let end = start - 1;
		for (let i = start; i < blocks.length; i++) {
			const sep = i === start ? "\n" : "\n\n";
			const candidate = `${out}${sep}${blocks[i]}`;
			if (candidate.length + footer(i).length > limit) break;
			out = candidate;
			end = i;
		}
		if (end < start) {
			const tail = footer(start);
			const avail = Math.max(1, limit - prefix.length - 1 - tail.length);
			out = `${prefix}\n${compact(parts[start], avail)}`;
			end = start;
		}
		return { end, text: `${out}${footer(end)}` };
	};

	const win = fitWindow(0);
	if (firstOpen > 0 && win.end < firstOpen) return fitWindow(firstOpen).text;
	return win.text;
}
