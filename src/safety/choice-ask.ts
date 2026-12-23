import { shownAnswer, withFiles } from "../core/normalize";
import type { OmpAskQuestion } from "../omp/driver";
import {
	CARD_TEXT_LIMIT,
	type CardBlockPart,
	fitCardWindow,
	MAX_CARD_BUTTONS,
	MAX_CHOICE_BUTTONS,
	NUMBERS_ONLY,
	optionOf,
	questionPrefix,
	recommendSuffix,
} from "./choice-common";
import type { ChoiceEvent } from "./choice-types";

export interface AskAnswer {
	selectedOptions: string[];
	customInput?: string;
}

/** `1. label` lines of a numbered option list; the recommended one is marked. */
export function numbered(labels: readonly string[], recommended?: number): string {
	return labels
		.map((label, index) => `${index + 1}. ${label}${recommendSuffix(label, index === recommended)}`)
		.join("\n");
}

/**
 * Buttons of an `ask` card, with the question each one answers: drawn once per card, so a click's index means the
 * same button for the card's whole life. Single-select questions with at most `MAX_CHOICE_BUTTONS` options get
 * buttons while the card stays within `MAX_CARD_BUTTONS`; the rest are answered by number.
 */
export function askButtons(
	questions: readonly OmpAskQuestion[],
): Array<{ label: string; question: number; option: number }> {
	const many = questions.length > 1;
	const buttons: Array<{ label: string; question: number; option: number }> = [];
	questions.forEach((question, q) => {
		if (question.multi === true || question.options.length > MAX_CHOICE_BUTTONS) return;
		if (buttons.length + question.options.length > MAX_CARD_BUTTONS) return;
		question.options.forEach((option, o) => {
			buttons.push({ label: many ? `${q + 1}. ${option.label}` : option.label, question: q, option: o });
		});
	});
	return buttons;
}

export function answerLine(answer: AskAnswer): string {
	return (
		[...answer.selectedOptions, ...(answer.customInput === undefined ? [] : [shownAnswer(answer.customInput)])].join(
			", ",
		) || "(빈 답)"
	);
}

/**
 * The `ask` card body: one block per question, answered ones show their answer. When all blocks exceed `limit`, keeps
 * whole question blocks in a sliding window anchored on the first unanswered question and reports remaining count; a
 * block too tall for the window is trimmed in its prose, keeping the numbered options and the reply hint.
 */
export function askText(
	questions: readonly OmpAskQuestion[],
	answers: ReadonlyArray<AskAnswer | undefined>,
	buttoned: ReadonlySet<number>,
	limit = CARD_TEXT_LIMIT,
): string {
	const many = questions.length > 1;
	const parts: CardBlockPart[] = questions.map((question, q) => {
		const head = `*${questionPrefix(q, many)}${question.header === undefined ? "" : `[${question.header}] `}${question.question}*`;
		const answer = answers[q];
		if (answer !== undefined) return { head, block: `${head}\n→ ${answerLine(answer)}` };
		const labels = question.options.map((option) =>
			option.description === undefined ? option.label : `${option.label} — ${option.description}`,
		);
		const options = numbered(labels, question.recommended);
		const how =
			question.multi === true
				? "번호를 쉼표로 답장해 주세요(예: 1,3)"
				: buttoned.has(q)
					? "버튼을 누르거나 번호로 답장해 주세요"
					: "번호로 답장해 주세요";
		return { head, options, how, block: `${head}\n${options}\n${how}` };
	});
	const header = `❓ 질문 ${questions.length}개 — 답하지 않은 첫 질문부터 답장이 채워집니다`;
	return fitCardWindow(header, parts, answers.indexOf(undefined), "질문", limit);
}

/** Multi-select candidates: comma-separated segments first, so a label may contain spaces; whitespace parts only when no comma segment names an option. */
function multiParts(text: string, labels: readonly string[]): string[] {
	if (optionOf(labels, text) !== undefined) return [text];
	const segments = text.split(/\s*,\s*/).filter((part) => part !== "");
	const named = segments.filter((part) => optionOf(labels, part) !== undefined).length;
	const numbers = NUMBERS_ONLY.test(text);
	if (named === segments.length || (named > 0 && !numbers)) return segments;
	return text.split(numbers ? /[\s,]+/ : /\s+/).filter((part) => part !== "");
}

/** A text answer to one `ask` question: option numbers/labels, else free text (`customInput`); undefined when the reply is blank and answers nothing. */
function textAnswer(question: OmpAskQuestion, text: string): AskAnswer | undefined {
	const labels = question.options.map((option) => option.label);
	const trimmed = text.trim();
	if (trimmed === "") return undefined;
	if (question.multi === true) {
		const parts = multiParts(trimmed, labels);
		const picked = parts.map((part) => optionOf(labels, part));
		const matched = picked.flatMap((index) => (index === undefined ? [] : [labels[index] as string]));
		if (matched.length === 0) return { selectedOptions: [], customInput: trimmed };
		const rest = parts.filter((_part, i) => picked[i] === undefined).join(", ");
		const selectedOptions = [...new Set(matched)];
		return rest === "" ? { selectedOptions } : { selectedOptions, customInput: rest };
	}
	const index = optionOf(labels, trimmed);
	return index === undefined
		? { selectedOptions: [], customInput: trimmed }
		: { selectedOptions: [labels[index] as string] };
}

/** A click answers its question (if still open); a reply answers the first unanswered question. */
export function applyAskEvent(
	questions: readonly OmpAskQuestion[],
	answers: Array<AskAnswer | undefined>,
	buttons: ReadonlyArray<{ question: number; option: number }>,
	event: ChoiceEvent,
): void {
	if (event.kind === "choice") {
		const button = buttons[event.index];
		const label = button === undefined ? undefined : questions[button.question]?.options[button.option]?.label;
		if (button !== undefined && label !== undefined && answers[button.question] === undefined) {
			answers[button.question] = { selectedOptions: [label] };
		}
		return;
	}
	const first = answers.indexOf(undefined);
	const question = questions[first];
	if (question === undefined) return;
	const answer = textAnswer(question, event.text);
	const files = event.files ?? [];
	if (files.length > 0)
		answers[first] = { selectedOptions: [], ...answer, customInput: withFiles(answer?.customInput ?? "", files) };
	else if (answer !== undefined) answers[first] = answer;
}

/** Whether files sent with `reply` go into the `ask` answer: its open question gets free text, or nothing but the files. */
export function askTakesFiles(
	questions: readonly OmpAskQuestion[],
	answers: ReadonlyArray<AskAnswer | undefined>,
	reply: string,
): boolean {
	const question = questions[answers.indexOf(undefined)];
	if (question === undefined) return false;
	const answer = textAnswer(question, reply);
	return answer === undefined || answer.customInput !== undefined;
}

/**
 * Whether a text reply may answer the `ask` card: in a reply of bare numbers each must name an option of the first
 * unanswered question (one number, unless it takes several), so a mistyped number is refused and the card stays open
 * instead of becoming free-text `customInput`. Any other text (a label, free text) is left to `textAnswer`.
 */
export function askAcceptsText(
	questions: readonly OmpAskQuestion[],
	answers: ReadonlyArray<AskAnswer | undefined>,
	reply: string,
): boolean {
	const trimmed = reply.trim();
	if (!NUMBERS_ONLY.test(trimmed)) return true;
	const question = questions[answers.indexOf(undefined)];
	if (question === undefined) return false;
	const labels = question.options.map((option) => option.label);
	const parts = question.multi === true ? multiParts(trimmed, labels) : [trimmed];
	return parts.every((part) => optionOf(labels, part) !== undefined);
}
