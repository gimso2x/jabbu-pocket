import { cutCodePointSafe } from "../channel/text";
import {
	defaultAnswer,
	type FormAnswer,
	type FormField,
	type FormModel,
	fieldProblem,
	fieldValue,
	formData,
	isArrayChoice,
} from "../omp/form";
import { HOLD_NOTICE, isCancelWord, noticeData, numbered, optionOf } from "./choice-common";
import { type Item, itemsText, type Questionnaire, questionPrefix } from "./dialog";

type ChoiceField = Extract<FormField, { kind: "choice" }>;

const YES = /^(예|네|응|ㅇㅇ|ㅇ|좋아|yes|y|ok|확인|켬|on)$/i;
const NO = /^(아니오|아니요|아니|ㄴㄴ|no|n|끔|off)$/i;
const INTRO_MAX = 500;
const NUMBER = /^\d+$/;

/** A lone checkbox: asked as yes/no, not as a list. */
const isToggle = (field: FormField): boolean => field.kind === "choice" && field.multi && !isArrayChoice(field);
const oneLine = (text: string): string => cutCodePointSafe(text.replace(/\s+/g, " "), 60);

/** A disabled option is not offered, as in omp's own dialog; indices are the form's. */
const liveOptions = (field: ChoiceField) =>
	field.options.flatMap((option, index) => (option.disabled ? [] : [{ ...option, index }]));

/** A choice with nothing to pick (all options disabled) is not asked: it keeps its default. */
const isAsked = (field: FormField): boolean => field.kind === "text" || liveOptions(field).length > 0;

/** The default a field opens with, if it has one: a preselected option, a prefilled text. */
const hasDefault = (field: FormField): boolean =>
	field.kind === "text" ? field.value !== "" : liveOptions(field).some((option) => option.checked);

/** What an answer reads as on the card and in thread notices. */
function show(field: FormField, answer: FormAnswer): string {
	if ("text" in answer) return answer.text.trim() === "" ? "(빈 답)" : oneLine(answer.text);
	if (field.kind !== "choice") return "(빈 답)";
	if (isToggle(field)) return answer.checked.length > 0 ? "예" : "아니오";
	const labels = answer.checked.map((option) => field.options[option]?.label ?? "");
	if (answer.other?.trim()) labels.push(`기타: ${answer.other.trim()}`);
	return labels.join(", ") || "(없음)";
}

/** How to answer an open field: in full on the card, short in a thread notice. Only choices speak of numbers. */
function howTo(field: FormField, buttoned: boolean, short: boolean): string {
	const button = buttoned ? (short ? "버튼 또는 " : "버튼을 누르거나 ") : "";
	if (field.kind === "text") {
		const numeric = field.type === "number" || field.type === "range";
		const range = !short && numeric && (field.min !== undefined || field.max !== undefined);
		return `${numeric ? "숫자를" : "답장으로"} 적어 주세요${range ? ` (${field.min ?? ""}~${field.max ?? ""})` : ""}`;
	}
	if (isToggle(field))
		return `${button}예/아니오로 답해 주세요${!short && field.options[0]?.checked ? " (추천: 예)" : ""}`;
	const other = !short && field.other ? " · 목록에 없는 글은 기타로 받습니다" : "";
	if (!isArrayChoice(field)) return `${button}번호로 답장해 주세요${other}`;
	return `번호를 쉼표로 답장해 주세요${short ? "(없음은 0)" : "(예: 1,3), 없음은 0"}${other}`;
}

/** A reply to a choice field: option numbers or names (a free text where the group takes "Other"), or why it is none. */
function readChoice(field: ChoiceField, text: string): FormAnswer | string {
	const live = liveOptions(field);
	const labels = live.map((option) => option.label);
	const values = live.map((option) => option.value);
	const find = (part: string) => live[optionOf(labels, part) ?? optionOf(values, part) ?? -1]?.index;
	if (isToggle(field)) {
		if (YES.test(text)) return { checked: live.slice(0, 1).map((option) => option.index) };
		return NO.test(text) ? { checked: [] } : "예 또는 아니오로 답해 주세요";
	}
	const many = isArrayChoice(field);
	if (many && text === "0") return { checked: [] };
	const whole = find(text);
	if (whole !== undefined) return { checked: [whole] };
	const comma = many ? text.split(/\s*,\s*/).filter((part) => part !== "") : [text];
	const parts = !many || comma.some((part) => find(part) !== undefined) ? comma : text.split(/\s+/);
	const picked = parts.map(find);
	const bad = parts[picked.indexOf(undefined)];
	if (bad === undefined) return { checked: [...new Set(picked as number[])] };
	if (field.other && !parts.some((part) => NUMBER.test(part))) return { checked: [], other: text };
	return NUMBER.test(bad) ? `없는 번호입니다(1~${live.length})` : "선택지에 없습니다";
}

function fieldItem(field: FormField, index: number, many: boolean): Item<FormAnswer> {
	const prefix = questionPrefix(index, many);
	const live = field.kind === "choice" ? liveOptions(field) : [];
	const toggle = isToggle(field);
	const single = field.kind === "choice" && !field.multi;
	const pick = (option: number): FormAnswer => ({ checked: [option] });
	return {
		title: field.title,
		head: `*${prefix}${field.title}*`,
		part: (buttoned, warning) => {
			const prefilled = field.kind === "text" && field.value !== "" ? `(기본값: ${oneLine(field.value)})` : undefined;
			const list = numbered(
				live.map((option) => option.label),
				(option) => live[option]?.checked === true,
			);
			const how = `${howTo(field, buttoned, false)}${hasDefault(field) ? " · 기본값을 쓰려면 -" : ""}`;
			return {
				head: `*${prefix}${field.title}${field.required ? " (필수)" : ""}*`,
				options: toggle || list === "" ? prefilled : list,
				how: warning === undefined ? how : `${how}\n⚠️ ${field.title}: ${warning}`,
			};
		},
		// Only what the form itself preselects is recommended; a field without a default shows no recommendation.
		buttons:
			toggle && live[0] !== undefined
				? [
						{ label: "예", answer: pick(live[0].index), recommended: live[0].checked },
						{ label: "아니오", answer: { checked: [] }, recommended: false },
					]
				: single
					? live.map((option) => ({
							label: option.label,
							answer: pick(option.index),
							recommended: option.checked,
						}))
					: [],
		preset: isAsked(field) ? undefined : defaultAnswer(field),
		fallback: defaultAnswer(field),
		autoPick: show(field, defaultAnswer(field)),
		show: (answer) => show(field, answer),
		// `-` keeps the default; the cancel word cancels unless a choice field literally has that option.
		read: (raw) => {
			const text = raw.trim();
			const named = (key: "label" | "value") => live.some((option) => option[key] === text);
			if (isCancelWord(text) && !named("label") && !named("value")) return "cancel";
			if (text === "-") return { answer: defaultAnswer(field) };
			if (field.kind === "text") return { answer: { text } };
			const answer = text === "" ? "답을 적어 주세요" : readChoice(field, text);
			return typeof answer === "string" ? { problem: answer } : { answer };
		},
		// omp's submit rules, checked here.
		refuses: (answer) => fieldProblem(field, fieldValue(field, answer)),
		// A free-text Other never lands in the owner's clicks.
		confirmed: (answer) => {
			if (field.kind !== "choice" || !("checked" in answer) || answer.other !== undefined) return [];
			if (toggle) return [show(field, answer)];
			return answer.checked.map((option) => field.options[option]?.label ?? "").filter((label) => label !== "");
		},
	};
}

/**
 * An omp 19.1 `ask` form as one card, answered `{ data }` (omp's `parseFormDialogResponse` shape). At the deadline the
 * rest is filled with defaults unless a required field would stay empty. A `noAutoPick` card fills none: the open
 * fields carry the hold notice instead (`noticeData`).
 */
export function formQuestionnaire(form: FormModel): Questionnaire<FormAnswer> {
	const { fields } = form;
	const many = fields.length > 1;
	const items = fields.map((field, index) => fieldItem(field, index, many));
	const dataOf = (answers: ReadonlyArray<FormAnswer | undefined>) =>
		formData(form, new Map(answers.flatMap((answer, i) => (answer ? [[fields[i]?.name ?? "", answer] as const] : []))));
	const nameOf = (index: number) => `${questionPrefix(index, many)}${fields[index]?.title}`;
	return {
		items,
		header: `❓ ${form.intro === "" ? "" : `${cutCodePointSafe(form.intro, INTRO_MAX)}\n`}항목 ${fields.length}개 — 답하지 않은 첫 항목부터 답장이 채워집니다`,
		word: "항목",
		fallback: "기본값(미리 선택된 값)",
		timeoutLine: "⌛ 시간 초과: 기본값으로 자동 선택",
		respond: (answers) => ({ data: dataOf(answers) }),
		hold: (answers) => {
			const open = fields.filter((_, index) => answers[index] === undefined);
			// What the owner answered, a text in full (`show` cuts it for the card); a prefilled field is not theirs.
			const kept = fields.flatMap((field, i) => {
				const answer = answers[i];
				if (answer === undefined || !isAsked(field)) return [];
				return [`${field.title}: ${"text" in answer ? answer.text : show(field, answer)}`];
			});
			const data = dataOf(answers);
			for (const field of open) delete data[field.name];
			return { data: Object.assign(data, noticeData(open, HOLD_NOTICE, kept.join(" · "))) };
		},
		notice: {
			problem: (index, problem) => {
				const tail = hasDefault(fields[index] as FormField) ? " (기본값은 -, 취소는 취소)" : " (취소는 취소)";
				return `⚠️ ${nameOf(index)}: ${problem}${tail}`;
			},
			next: (index, answer, next, buttoned) => {
				const field = fields[next] as FormField;
				const tail = hasDefault(field) ? " · 기본값은 - · 취소는 취소" : " · 취소는 취소";
				return `↪ ${nameOf(index)} → ${items[index]?.show(answer)} · 다음(${nameOf(next)}): ${howTo(field, buttoned, true)}${tail}`;
			},
		},
	};
}

/** The form card body with `answers` so far; `buttoned` fields have buttons, `warnings` say why a field is re-asked. */
export const formText = (
	model: FormModel,
	answers: ReadonlyArray<FormAnswer | undefined>,
	buttoned: ReadonlySet<number>,
	warnings: ReadonlyMap<number, string>,
	limit?: number,
): string => itemsText(formQuestionnaire(model), answers, buttoned, warnings, limit);
