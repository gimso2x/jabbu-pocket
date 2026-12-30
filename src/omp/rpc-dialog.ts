import type { OmpAskQuestion, OmpDialogRequest } from "./driver";
import { parseForm } from "./form";
import { type Frame, hasText, isNumber, isString, listOf, oneOf, pick } from "./rpc-frames";
import { isRecord } from "./type-guards";

type Select = Extract<OmpDialogRequest, { method: "select" }>;

const TITLE = { title: isString };
const TIMED = { timeout: isNumber };
const isOption = (value: unknown): boolean => isRecord(value) && isString(value.label);

/** One `ask` question from the wire, or undefined when its shape is not omp's. */
function askQuestion(value: unknown): OmpAskQuestion | undefined {
	const need = { id: isString, question: isString, options: listOf(isOption, 1) };
	const may = { header: isString, multi: oneOf(true), recommended: isNumber };
	const question = pick<OmpAskQuestion>(value, need, may);
	const optionOf = (option: unknown) => pick(option, { label: isString }, { description: isString });
	return question && { ...question, options: question.options.map(optionOf) as OmpAskQuestion["options"] };
}

/** A select with its optional row descriptions and checkbox state; malformed parts are left out. */
function select(frame: Frame): object | undefined {
	const need = { ...TITLE, options: listOf(isString, 1) };
	const request = pick<Select>(frame, need, { ...TIMED, selectionMarker: isString });
	if (request === undefined) return undefined;
	const rows = request.options.length;
	const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
	if (Array.isArray(frame.optionDetails)) {
		const descriptionOf = (detail: unknown) =>
			pick<{ description: string }>(detail, { description: hasText })?.description;
		const descriptions = frame.optionDetails.slice(0, rows).map(descriptionOf);
		if (descriptions.some((text) => text !== undefined)) request.descriptions = descriptions;
	}
	if (Array.isArray(frame.checkedIndices))
		request.checkedIndices = frame.checkedIndices.filter((index) => isCount(index) && index < rows);
	if (isCount(frame.markableCount)) request.markableCount = Math.min(frame.markableCount, rows);
	return request;
}

/** Each dialog's own fields; undefined when a required one is missing. */
const DIALOGS: Record<string, (frame: Frame) => object | undefined> = {
	select,
	confirm: (frame) => pick(frame, { ...TITLE, message: isString }, TIMED),
	input: (frame) => pick(frame, TITLE, { placeholder: isString, ...TIMED, secret: oneOf(true) }),
	editor: (frame) => pick(frame, TITLE, { prefill: isString }),
	ask(frame) {
		const questions = Array.isArray(frame.questions) ? frame.questions.map(askQuestion) : [];
		const whole = questions.length > 0 && !questions.includes(undefined);
		return whole ? { questions, ...pick(frame, {}, TIMED) } : undefined;
	},
	form(frame) {
		// A form the card cannot take (secret/file input, no named control) stays undefined and is cancelled.
		const form = typeof frame.html === "string" ? parseForm(frame.html) : undefined;
		return form && { form, ...pick(frame, {}, TIMED) };
	},
};

/** Dialogs only a person can answer: the owner through `answerDialog`, else cancelled at once instead of hanging the turn. */
export const DIALOG_METHODS: ReadonlySet<string> = new Set(Object.keys(DIALOGS));

/** A dialog frame as an `OmpDialogRequest`; undefined when a required field is missing (it is then cancelled). */
export function parseDialogRequest(frame: Frame): OmpDialogRequest | undefined {
	const { id, method } = frame;
	if (typeof id !== "string" || typeof method !== "string" || !DIALOG_METHODS.has(method)) return undefined;
	const fields = DIALOGS[method]?.(frame);
	return fields && ({ method, id, ...fields } as OmpDialogRequest);
}
