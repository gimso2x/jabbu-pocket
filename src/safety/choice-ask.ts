import { shownAnswer, withFiles } from "../core/normalize";
import type { OmpAskQuestion } from "../omp/driver";
import { HOLD_NOTICE, NUMBERS_ONLY, numbered, OPTION_ONLY_HINT, optionOf } from "./choice-common";
import { type Item, itemsText, type Questionnaire, questionPrefix } from "./dialog";

/** What omp does with an unanswered `ask` (`timedOutAskDialogResult`): each question's recommended option, else its first. */
const ASK_FALLBACK = "추천(없으면 1번) 선택지";

export interface AskAnswer {
	selectedOptions: string[];
	customInput?: string;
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

function askItem(question: OmpAskQuestion, index: number, many: boolean): Item<AskAnswer> {
	const { options, multi = false, recommended } = question;
	const labels = options.map((option) => option.label);
	const head = `*${questionPrefix(index, many)}${question.header === undefined ? "" : `[${question.header}] `}${question.question}*`;
	const partsOf = (text: string): string[] => (multi ? multiParts(text, labels) : [text]);
	/** Option numbers/labels, else free text (`customInput`); undefined when the reply is blank and answers nothing. */
	const textAnswer = (reply: string): AskAnswer | undefined => {
		const text = reply.trim();
		if (text === "") return undefined;
		const parts = partsOf(text);
		const picked = parts.flatMap((part) => optionOf(labels, part) ?? []);
		if (picked.length === 0) return { selectedOptions: [], customInput: text };
		const rest = parts.filter((part) => optionOf(labels, part) === undefined).join(", ");
		const selectedOptions = [...new Set(picked.map((option) => labels[option] as string))];
		return rest === "" ? { selectedOptions } : { selectedOptions, customInput: rest };
	};
	// Clamped into the option range, as omp's `timedOutAskDialogResult` does.
	const pick = labels[Math.min(Math.max(recommended ?? 0, 0), labels.length - 1)];
	return {
		title: question.question,
		head,
		part: (buttoned) => ({
			head,
			options: numbered(
				options.map(({ label, description }) => (description === undefined ? label : `${label} — ${description}`)),
				(option) => option === recommended,
			),
			how: multi
				? "번호를 쉼표로 답장해 주세요(예: 1,3)"
				: buttoned
					? "버튼을 누르거나 번호로 답장해 주세요"
					: "번호로 답장해 주세요",
		}),
		buttons: multi
			? []
			: labels.map((label, o) => ({ label, answer: { selectedOptions: [label] }, recommended: o === recommended })),
		fallback: { selectedOptions: pick === undefined ? [] : [pick] },
		autoPick: pick,
		show: ({ selectedOptions, customInput }) =>
			[...selectedOptions, ...(customInput === undefined ? [] : [shownAnswer(customInput)])].join(", ") || "(빈 답)",
		read: (text, files) => {
			const answer = textAnswer(text);
			if (files.length === 0) return answer && { answer };
			return {
				answer: { selectedOptions: [], ...answer, customInput: withFiles(answer?.customInput ?? "", files) },
			};
		},
		// In a reply of bare numbers each must name an option (one number, unless it takes several), so a mistyped number is
		// refused and the card stays open instead of becoming free-text `customInput`. Any other text is left to `read`.
		accepts: (reply) =>
			!NUMBERS_ONLY.test(reply.trim()) || partsOf(reply.trim()).every((part) => optionOf(labels, part) !== undefined),
		// Files go into the answer when the question gets free text, or nothing but the files.
		takesFiles: (reply) => {
			const answer = textAnswer(reply);
			return answer === undefined || answer.customInput !== undefined;
		},
		confirmed: ({ selectedOptions, customInput }) => (customInput === undefined ? selectedOptions : []),
	};
}

export function askQuestionnaire(questions: readonly OmpAskQuestion[]): Questionnaire<AskAnswer> {
	const respond = (answers: readonly AskAnswer[]) => ({
		answers: questions.map(({ id }, q) => ({ id, ...(answers[q] ?? { selectedOptions: [] }) })),
	});
	return {
		items: questions.map((question, q) => askItem(question, q, questions.length > 1)),
		header: `❓ 질문 ${questions.length}개 — 답하지 않은 첫 질문부터 답장이 채워집니다`,
		word: "질문",
		fallback: ASK_FALLBACK,
		timeoutLine: `⌛ 시간 초과: ${ASK_FALLBACK}로 자동 선택`,
		rejectHint: OPTION_ONLY_HINT,
		respond,
		hold: (answers) =>
			respond(questions.map((_question, q) => answers[q] ?? { selectedOptions: [], customInput: HOLD_NOTICE })),
	};
}

/** The `ask` card body with `answers` so far; `buttoned` questions have buttons. */
export const askText = (
	questions: readonly OmpAskQuestion[],
	answers: ReadonlyArray<AskAnswer | undefined>,
	buttoned: ReadonlySet<number>,
	limit?: number,
): string => itemsText(askQuestionnaire(questions), answers, buttoned, new Map(), limit);
