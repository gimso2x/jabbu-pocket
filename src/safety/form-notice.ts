import { cutCodePointSafe } from "../channel/text";
import { type FormAnswer, type FormField, type FormModel, isArrayChoice } from "../omp/form";
import * as choice from "./choice-common";

const CANCEL = /^(취소|cancel)$/i;

/** The default a field opens with, if it has one: a preselected option, a prefilled text. */
export function hasDefault(field: FormField): boolean {
	return field.kind === "text" ? field.value !== "" : field.options.some((o) => o.checked && !o.disabled);
}

/** What an answer reads as on the card and in thread notices. */
export function answerLabel(field: FormField, answer: FormAnswer): string {
	if ("text" in answer)
		return answer.text.trim() === "" ? "(빈 답)" : cutCodePointSafe(answer.text.replace(/\s+/g, " "), 60);
	if (field.kind !== "choice") return "(빈 답)";
	if (field.multi && !isArrayChoice(field)) return answer.checked.length > 0 ? "예" : "아니오";
	const labels = answer.checked.map((option) => field.options[option]?.label ?? "");
	if (answer.other?.trim()) labels.push(`기타: ${answer.other.trim()}`);
	return labels.join(", ") || "(없음)";
}

/** True when the whole reply is the cancel word (`취소`/`cancel`). */
export function isCancelWord(raw: string): boolean {
	return CANCEL.test(raw.trim());
}

/** A reply of `취소`/`cancel` cancels the form unless a choice field literally has that option. */
export function isCancelReply(field: FormField, raw: string): boolean {
	if (!isCancelWord(raw)) return false;
	const text = raw.trim();
	if (field.kind !== "choice") return true;
	const live = field.options.filter((option) => !option.disabled);
	const labels = live.map((option) => option.label);
	const values = live.map((option) => option.value);
	return choice.optionOf(labels, text) === undefined && choice.optionOf(values, text) === undefined;
}

function shortHint(field: FormField, buttoned: boolean): string {
	const tail = hasDefault(field) ? " · 기본값은 - · 취소는 취소" : " · 취소는 취소";
	if (field.kind === "text") {
		const numeric = field.type === "number" || field.type === "range";
		return `${numeric ? "숫자를" : "답장으로"} 적어 주세요${tail}`;
	}
	if (field.multi && !isArrayChoice(field)) return `${buttoned ? "버튼 또는 " : ""}예/아니오로 답해 주세요${tail}`;
	return isArrayChoice(field)
		? `번호를 쉼표로 답장해 주세요(없음은 0)${tail}`
		: `${buttoned ? "버튼 또는 " : ""}번호로 답장해 주세요${tail}`;
}

export function problemNotice(model: FormModel, index: number, problem: string): string {
	const field = model.fields[index] as FormField;
	const prefix = choice.questionPrefix(index, model.fields.length > 1);
	const tail = hasDefault(field) ? " (기본값은 -, 취소는 취소)" : " (취소는 취소)";
	return `⚠️ ${prefix}${field.title}: ${problem}${tail}`;
}

export function nextFieldNotice(
	model: FormModel,
	index: number,
	answer: FormAnswer,
	nextOpen: number,
	nextButtoned: boolean,
): string {
	const field = model.fields[index] as FormField;
	const nextField = model.fields[nextOpen] as FormField;
	const many = model.fields.length > 1;
	const prefix = choice.questionPrefix(index, many);
	const nextPrefix = choice.questionPrefix(nextOpen, many);
	return `↪ ${prefix}${field.title} → ${answerLabel(field, answer)} · 다음(${nextPrefix}${nextField.title}): ${shortHint(nextField, nextButtoned)}`;
}
