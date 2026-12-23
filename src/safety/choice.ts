import { cutCodePointSafe } from "../channel/text";
import { shownAnswer, withFiles } from "../core/normalize";
import type { OmpDialogRequest, OmpDialogResponse } from "../omp/driver";
import type { ApprovalBroker, ApprovalOrigin } from "./approval";
import {
	type AskAnswer,
	answerLine,
	applyAskEvent,
	askAcceptsText,
	askButtons,
	askTakesFiles,
	askText,
	numbered,
} from "./choice-ask";
import {
	CANCELLED_LINE,
	deadlineOf,
	endUnanswered,
	HOLD_FALLBACK,
	HOLD_NOTICE,
	HOLD_TIMEOUT_LINE,
	MAX_CHOICE_BUTTONS,
	NUMBERS_ONLY,
	optionOf,
} from "./choice-common";
import { ASK_FALLBACK, ASK_TIMEOUT_LINE } from "./choice-types";
import { answerForm } from "./form-choice";

const REPLY_HINT = "버튼을 누르거나 이 스레드에 답장해 주세요";
const OPTION_ONLY_HINT = "↪ 번호나 선택지 이름으로 답해 주세요";
/** omp's free-text row of a select (`askChoice`), fixed wording; picking it makes omp open an `input` next. Only this exact last row counts: a lookalike model label must not make the card take free text. */
const OTHER_ROW = "Other (type your own)";
/** Splits a select row `label — description`: the button shows the label, the card text lists the whole row. */
const DESCRIPTION_SEP = " — ";
const YES = /^(예|네|넵|응|ㅇㅇ|ㅇ|ㅇㅋ|좋아|yes|y|ok|확인)$/i;
const NO = /^(아니오|아니요|아니|아뇨|ㄴㄴ|ㄴ|no|n|취소|cancel)$/i;
const YES_NO_HINT = "↪ 예 또는 아니오로 다시 답해 주세요";

/** A clear yes or no, end punctuation aside; undefined for anything else (`네?` asks back). */
function yesOrNo(reply: string): boolean | undefined {
	const word = reply.replace(/[\s.!~…。！]+$/, "").trimStart();
	if (YES.test(word)) return true;
	return NO.test(word) ? false : undefined;
}

/** A multi-select row's marker: its checkbox state, or "▶" for an action row (Done, Other) past `markableCount`. */
function checkMarkOf(request: Extract<OmpDialogRequest, { method: "select" }>, index: number): string {
	if (index >= (request.markableCount ?? request.options.length)) return "▶";
	return request.checkedIndices?.includes(index) === true ? "☑" : "☐";
}

async function answerSelect(
	broker: ApprovalBroker,
	origin: ApprovalOrigin,
	request: Extract<OmpDialogRequest, { method: "select" }>,
	signal: AbortSignal,
): Promise<OmpDialogResponse> {
	const { options } = request;
	if (options.length === 0) return { cancelled: true };
	const asButtons = options.length <= MAX_CHOICE_BUTTONS;
	// omp's select rows carry no description field; a row written with DESCRIPTION_SEP brings its own.
	const heads = options.map((option) => {
		const at = option.indexOf(DESCRIPTION_SEP);
		return at > 0 ? option.slice(0, at) : option;
	});
	const multi = request.selectionMarker === "checkbox";
	const rows = options.map((option, index) => {
		const description = request.descriptions?.[index];
		const row = description === undefined ? option : `${option}${DESCRIPTION_SEP}${description}`;
		return multi && request.checkedIndices !== undefined ? `${checkMarkOf(request, index)} ${row}` : row;
	});
	const described = rows.some((row, index) => row !== heads[index]);
	const text = asButtons
		? `❓ ${request.title}\n${described ? `${numbered(rows)}\n` : ""}${REPLY_HINT}`
		: `❓ ${request.title}\n${numbered(rows)}\n번호로 이 스레드에 답장해 주세요`;
	// omp's own "other" row is its last row. Without one (a tool approval) or in a multi-select (omp marks its rows
	// "checkbox"; a required one has no "Done" row to tell it by) a text naming no option is not an answer: the card
	// refuses it and stays open. A blank text never picks "Other": omp would reopen its input loop on it.
	const other = !multi && options.at(-1) === OTHER_ROW ? OTHER_ROW : undefined;
	const namedOption = (reply: string) => optionOf(options, reply) ?? optionOf(heads, reply);
	const card = await broker.choose(
		origin,
		{
			text,
			buttons: asButtons ? heads : [],
			fallback: "취소",
			timeoutMs: deadlineOf(request),
			acceptsText: (reply, hasFiles) => {
				const trimmed = reply.trim();
				// Bare numbers naming no option are a mistyped pick, not Other free text.
				const named = namedOption(trimmed);
				if (NUMBERS_ONLY.test(trimmed) && named === undefined) return false;
				return other === undefined ? named !== undefined : trimmed !== "" || hasFiles;
			},
			takesFiles: (reply) => other !== undefined && namedOption(reply) === undefined,
			rejectHint: OPTION_ONLY_HINT,
		},
		{ signal },
	);
	const result = await card.next();
	if (result.kind === "timeout" || result.kind === "cancelled") return endUnanswered(card, result.kind, "취소");
	const reply = result.kind === "text" ? result.text.trim() : "";
	const index = result.kind === "choice" ? result.index : namedOption(reply);
	const picked = index === undefined ? undefined : options[index];
	if (picked === undefined && other !== undefined) {
		// Text outside the options: pick the "other" row, and answer the `input` omp opens next with the text itself.
		const text = withFiles(reply, result.kind === "text" ? result.files : []);
		broker.holdInput(origin.originKey, origin.opRef, text);
		await broker.cardWrite(
			origin,
			card.close(`✅ 선택: 기타 — ${cutCodePointSafe(shownAnswer(text).replace(/\s+/g, " "), 40)}`, other),
		);
		return { value: other };
	}
	const value = picked ?? reply;
	await broker.cardWrite(origin, card.close(`✅ 선택: ${value}`, value));
	return { value };
}

async function answerConfirm(
	broker: ApprovalBroker,
	origin: ApprovalOrigin,
	request: Extract<OmpDialogRequest, { method: "confirm" }>,
	signal: AbortSignal,
): Promise<OmpDialogResponse> {
	const card = await broker.choose(
		origin,
		{
			text: `❓ ${request.title}\n${request.message}\n${REPLY_HINT}`,
			buttons: ["예", "아니오"],
			// omp reads a timed-out (or withdrawn) confirm as `false`: the owner sees that outcome, not a cancel.
			fallback: "아니오",
			timeoutMs: deadlineOf(request),
			acceptsText: (reply) => yesOrNo(reply) !== undefined,
			rejectHint: YES_NO_HINT,
		},
		{ signal },
	);
	const result = await card.next();
	if (result.kind === "timeout" || result.kind === "cancelled") return endUnanswered(card, result.kind, "아니오");
	const confirmed = result.kind === "choice" ? result.index === 0 : yesOrNo(result.text) === true;
	const label = confirmed ? "예" : "아니오";
	await broker.cardWrite(origin, card.close(`✅ 선택: ${label}`, label));
	return { confirmed };
}

async function answerText(
	broker: ApprovalBroker,
	origin: ApprovalOrigin,
	request: Extract<OmpDialogRequest, { method: "input" | "editor" }>,
	signal: AbortSignal,
): Promise<OmpDialogResponse> {
	if (request.method === "input" && request.secret === true) {
		const ttlMs = deadlineOf(request);
		const started = await broker.requestSecret(
			origin,
			{
				title: request.title,
				label: request.title,
				...(request.placeholder === undefined || request.placeholder === ""
					? {}
					: { placeholder: request.placeholder }),
				...(ttlMs === undefined ? {} : { ttlMs: Math.max(ttlMs, 1) }),
			},
			{ signal },
		);
		if (started?.ok === true) return { value: started.value };
		if (started !== undefined) {
			return started.reason === "expired" ? { cancelled: true, timedOut: true } : { cancelled: true };
		}
		const card = await broker.choose(
			origin,
			{
				text: `🔒 ${request.title}\n비밀값은 채팅에 쓰지 마세요 — 이 입력은 취소합니다`,
				buttons: [],
				fallback: "취소",
			},
			{ signal },
		);
		await card.close(CANCELLED_LINE);
		return { cancelled: true };
	}
	const hint = request.method === "input" ? request.placeholder : request.prefill && "(편집할 기존 내용 있음)";
	const card = await broker.choose(
		origin,
		{
			text: `❓ ${request.title}${hint === undefined || hint === "" ? "" : `\n${hint}`}\n이 스레드에 답장해 주세요`,
			buttons: [],
			fallback: "취소",
			timeoutMs: deadlineOf(request),
			takesFiles: () => true,
		},
		{ signal },
	);
	for (;;) {
		const result = await card.next();
		if (result.kind === "timeout" || result.kind === "cancelled") return endUnanswered(card, result.kind, "취소");
		if (result.kind !== "text") continue; // no buttons on this card; a stale click is not an answer
		const value = withFiles(result.text, result.files);
		await broker.cardWrite(origin, card.close("✅ 답장을 받았습니다", value));
		return { value };
	}
}

async function answerAsk(
	broker: ApprovalBroker,
	origin: ApprovalOrigin,
	request: Extract<OmpDialogRequest, { method: "ask" }>,
	signal: AbortSignal,
): Promise<OmpDialogResponse> {
	const { questions } = request;
	const answers: Array<AskAnswer | undefined> = questions.map(() => undefined);
	const buttons = askButtons(questions);
	const labels = buttons.map((button) => button.label);
	const buttoned = new Set(buttons.map((button) => button.question));
	const recommended = buttons.flatMap((button, index) =>
		questions[button.question]?.recommended === button.option ? [index] : [],
	);
	const card = await broker.choose(
		origin,
		{
			text: askText(questions, answers, buttoned),
			buttons: labels,
			recommended,
			fallback: origin.noAutoPick === true ? HOLD_FALLBACK : ASK_FALLBACK,
			timeoutMs: deadlineOf(request),
			acceptsText: (reply: string) => askAcceptsText(questions, answers, reply),
			takesFiles: (reply) => askTakesFiles(questions, answers, reply),
			rejectHint: OPTION_ONLY_HINT,
		},
		{ signal },
	);
	const toResponse = (): OmpDialogResponse => ({
		answers: questions.map((question, q) => {
			const answer = answers[q] ?? { selectedOptions: [] };
			return {
				id: question.id,
				selectedOptions: answer.selectedOptions,
				...(answer.customInput === undefined ? {} : { customInput: answer.customInput }),
			};
		}),
	});
	const summary = () =>
		questions.map((_question, q) => `${q + 1}) ${answerLine(answers[q] ?? { selectedOptions: [] })}`).join(" · ");
	for (;;) {
		const result = await card.next();
		if (result.kind === "cancelled") return endUnanswered(card, "cancelled", ASK_FALLBACK);
		if (result.kind === "timeout" && origin.noAutoPick === true) {
			questions.forEach((_question, q) => {
				answers[q] ??= { selectedOptions: [], customInput: HOLD_NOTICE };
			});
			void card.close(HOLD_TIMEOUT_LINE); // Not awaited: omp's timer is about to pick the defaults.
			return toResponse();
		}
		if (result.kind === "timeout") {
			const untouched = answers.every((answer) => answer === undefined);
			const autoPicked: Array<{ question: string; chosen: string }> = [];
			// omp's own fallback, so the card says what omp picks.
			questions.forEach((question, q) => {
				if (answers[q] !== undefined) return;
				// Clamped into the option range, as omp's `timedOutAskDialogResult` does.
				const pick = Math.min(Math.max(question.recommended ?? 0, 0), question.options.length - 1);
				const label = question.options[pick]?.label;
				answers[q] = { selectedOptions: label === undefined ? [] : [label] };
				if (label !== undefined) autoPicked.push({ question: question.question, chosen: label });
			});
			broker.recordAutoChoices(origin, autoPicked);
			// Nothing answered: omp fills every question itself and marks the result `timedOut` for the model.
			// Partly answered: the owner's answers go back as they are, the rest as omp would fill them.
			await broker.cardWrite(
				origin,
				card.close(`${ASK_TIMEOUT_LINE} — ${summary()}`, untouched ? undefined : summary()),
			);
			return untouched ? { cancelled: true, timedOut: true } : toResponse();
		}
		const open = answers.map((answer) => answer === undefined);
		applyAskEvent(questions, answers, buttons, result);
		// What the owner just confirmed (click, card reply or number); the deadline's picks above never get here.
		answers.forEach((answer, q) => {
			if (!open[q] || answer?.customInput !== undefined) return;
			for (const label of answer?.selectedOptions ?? []) broker.ownerClicks.record(origin.originKey, label);
		});
		if (answers.every((answer) => answer !== undefined)) {
			await broker.cardWrite(origin, card.close(`✅ 답: ${summary()}`, summary()));
			return toResponse();
		}
		await broker.cardWrite(origin, card.update(askText(questions, answers, buttoned), labels));
	}
}

/**
 * Puts one omp dialog to the owner as a choice card in `origin`'s conversation and returns the omp response: buttons
 * for select/confirm (numbered past `MAX_CHOICE_BUTTONS`), a reply for input/editor, one block per ask question,
 * `answerForm`'s card for a form; a secret goes through a modal (cancelled at once when the channel has none).
 */
export function answerDialog(
	broker: ApprovalBroker,
	origin: ApprovalOrigin,
	request: OmpDialogRequest,
	signal: AbortSignal,
): Promise<OmpDialogResponse> {
	// A text held behind an "Other" row answers the very next plain `input`, and nothing else.
	const held =
		request.method === "input" && request.secret !== true
			? broker.takeInput(origin.originKey, origin.opRef)
			: undefined;
	if (held !== undefined) return Promise.resolve({ value: held });
	broker.dropInput(origin.originKey, `next_dialog_${request.method}`);
	switch (request.method) {
		case "select":
			return answerSelect(broker, origin, request, signal);
		case "confirm":
			return answerConfirm(broker, origin, request, signal);
		case "input":
		case "editor":
			return answerText(broker, origin, request, signal);
		case "ask":
			return answerAsk(broker, origin, request, signal);
		case "form":
			return answerForm(broker, origin, request, signal);
	}
}
