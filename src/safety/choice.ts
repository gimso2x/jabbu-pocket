import { cutCodePointSafe } from "../channel/text";
import { shownAnswer, withFiles } from "../core/normalize";
import type { OmpDialogRequest, OmpDialogResponse } from "../omp/driver";
import type { ApprovalBroker, ApprovalOrigin } from "./approval";
import { askQuestionnaire } from "./choice-ask";
import { deadlineOf, MAX_CHOICE_BUTTONS, NUMBERS_ONLY, numbered, OPTION_ONLY_HINT, optionOf } from "./choice-common";
import { CANCELLED_LINE, type Dialog, type Questionnaire, questionnaire, runDialog } from "./dialog";
import { formQuestionnaire } from "./form-choice";

type Request<M extends OmpDialogRequest["method"]> = Extract<OmpDialogRequest, { method: M }>;

const REPLY_HINT = "버튼을 누르거나 이 스레드에 답장해 주세요";
/** omp's free-text row of a select (`askChoice`), fixed wording; picking it makes omp open an `input` next. Only this exact last row counts: a lookalike model label must not make the card take free text. */
const OTHER_ROW = "Other (type your own)";
/** Splits a select row `label — description`: the button shows the label, the card text lists the whole row. */
const DESCRIPTION_SEP = " — ";
const YES = /^(예|네|넵|응|ㅇㅇ|ㅇ|ㅇㅋ|좋아|yes|y|ok|확인)$/i;
const NO = /^(아니오|아니요|아니|아뇨|ㄴㄴ|ㄴ|no|n|취소|cancel)$/i;

/** A clear yes or no, end punctuation aside; undefined for anything else (`네?` asks back). */
function yesOrNo(reply: string): boolean | undefined {
	const word = reply.replace(/[\s.!~…。！]+$/, "").trimStart();
	if (YES.test(word)) return true;
	return NO.test(word) ? false : undefined;
}

/** A select: buttons, numbered past `MAX_CHOICE_BUTTONS`. */
function selectDialog(broker: ApprovalBroker, origin: ApprovalOrigin, request: Request<"select">): Dialog {
	const { options, title, descriptions, checkedIndices, markableCount = options.length } = request;
	const asButtons = options.length <= MAX_CHOICE_BUTTONS;
	// omp's select rows carry no description field; a row written with DESCRIPTION_SEP brings its own.
	const heads = options.map((option) => {
		const at = option.indexOf(DESCRIPTION_SEP);
		return at > 0 ? option.slice(0, at) : option;
	});
	const multi = request.selectionMarker === "checkbox";
	const rows = options.map((option, index) => {
		const description = descriptions?.[index];
		const row = description === undefined ? option : `${option}${DESCRIPTION_SEP}${description}`;
		if (!multi || checkedIndices === undefined) return row;
		// A multi-select row's checkbox state, or "▶" for an action row (Done, Other) past `markableCount`.
		return `${index >= markableCount ? "▶" : checkedIndices.includes(index) ? "☑" : "☐"} ${row}`;
	});
	const listed = !asButtons || rows.some((row, index) => row !== heads[index]) ? `${numbered(rows)}\n` : "";
	// omp's own "other" row is its last row. Without one (a tool approval) or in a multi-select (omp marks its rows
	// "checkbox"; a required one has no "Done" row to tell it by) a text naming no option is not an answer: the card
	// refuses it and stays open. A blank text never picks "Other": omp would reopen its input loop on it.
	const other = !multi && options.at(-1) === OTHER_ROW;
	const named = (reply: string) => optionOf(options, reply) ?? optionOf(heads, reply);
	return {
		card: {
			text: `❓ ${title}\n${listed}${asButtons ? REPLY_HINT : "번호로 이 스레드에 답장해 주세요"}`,
			buttons: asButtons ? heads : [],
			fallback: "취소",
			acceptsText: (reply, hasFiles) => {
				if (!other) return named(reply) !== undefined;
				// Bare numbers naming no option are a mistyped pick, not Other free text.
				if (NUMBERS_ONLY.test(reply.trim())) return named(reply) !== undefined;
				return reply.trim() !== "" || hasFiles;
			},
			takesFiles: (reply) => other && named(reply) === undefined,
			rejectHint: OPTION_ONLY_HINT,
		},
		take: (event) => {
			const index = event.kind === "choice" ? event.index : named(event.text);
			const picked = options[index ?? -1];
			if (picked !== undefined || !other) {
				const value = picked ?? (event.kind === "text" ? event.text.trim() : "");
				return { line: `✅ 선택: ${value}`, answer: value, response: { value } };
			}
			// Text outside the options: pick the "other" row, and answer the `input` omp opens next with the text itself.
			const text = event.kind === "text" ? withFiles(event.text.trim(), event.files) : "";
			broker.holdInput(origin.originKey, origin.opRef, text);
			const shown = cutCodePointSafe(shownAnswer(text).replace(/\s+/g, " "), 40);
			return { line: `✅ 선택: 기타 — ${shown}`, answer: OTHER_ROW, response: { value: OTHER_ROW } };
		},
	};
}

function confirmDialog({ title, message }: Request<"confirm">): Dialog {
	return {
		card: {
			text: `❓ ${title}\n${message}\n${REPLY_HINT}`,
			buttons: ["예", "아니오"],
			// omp reads a timed-out (or withdrawn) confirm as `false`: the owner sees that outcome, not a cancel.
			fallback: "아니오",
			acceptsText: (reply) => yesOrNo(reply) !== undefined,
			rejectHint: "↪ 예 또는 아니오로 다시 답해 주세요",
		},
		take: (event) => {
			const confirmed = event.kind === "choice" ? event.index === 0 : yesOrNo(event.text) === true;
			const label = confirmed ? "예" : "아니오";
			return { line: `✅ 선택: ${label}`, answer: label, response: { confirmed } };
		},
	};
}

function textDialog(request: Request<"input" | "editor">): Dialog {
	const hint = request.method === "input" ? request.placeholder : request.prefill && "(편집할 기존 내용 있음)";
	return {
		card: {
			text: `❓ ${request.title}${hint === undefined || hint === "" ? "" : `\n${hint}`}\n이 스레드에 답장해 주세요`,
			buttons: [],
			fallback: "취소",
			takesFiles: () => true,
		},
		take: (event) => {
			if (event.kind !== "text") return undefined; // no buttons on this card; a stale click is not an answer
			const value = withFiles(event.text, event.files);
			return { line: "✅ 답장을 받았습니다", answer: value, response: { value } };
		},
	};
}

/** A secret goes through a modal, never chat; without one it is cancelled at once, and a card says so. */
async function answerSecret(
	broker: ApprovalBroker,
	origin: ApprovalOrigin,
	request: Request<"input">,
	signal: AbortSignal,
): Promise<OmpDialogResponse> {
	const { title, placeholder } = request;
	const ttlMs = deadlineOf(request);
	const typed = await broker.requestSecret(
		origin,
		{
			title,
			label: title,
			...(placeholder === undefined || placeholder === "" ? {} : { placeholder }),
			...(ttlMs === undefined ? {} : { ttlMs: Math.max(ttlMs, 1) }),
		},
		{ signal },
	);
	if (typed?.ok === true) return { value: typed.value };
	if (typed?.reason === "expired") return { cancelled: true, timedOut: true };
	if (typed === undefined) {
		const text = `🔒 ${title}\n비밀값은 채팅에 쓰지 마세요 — 이 입력은 취소합니다`;
		const card = await broker.choose(origin, { text, buttons: [], fallback: "취소" }, { signal });
		await card.close(CANCELLED_LINE);
	}
	return { cancelled: true };
}

/**
 * Puts one omp dialog to the owner as a choice card in `origin`'s conversation and returns the omp response: buttons
 * for select/confirm (numbered past `MAX_CHOICE_BUTTONS`), a reply for input/editor, one block per ask question,
 * one per field of a form; a secret goes through a modal (cancelled at once when the channel has none).
 */
export function answerDialog(
	broker: ApprovalBroker,
	origin: ApprovalOrigin,
	request: OmpDialogRequest,
	signal: AbortSignal,
): Promise<OmpDialogResponse> {
	// A text held behind an "Other" row answers the very next plain `input`, and nothing else.
	const plainInput = request.method === "input" && request.secret !== true;
	const held = plainInput ? broker.takeInput(origin.originKey, origin.opRef) : undefined;
	if (held !== undefined) return Promise.resolve({ value: held });
	broker.dropInput(origin.originKey, `next_dialog_${request.method}`);
	const cancelled = (): Promise<OmpDialogResponse> => Promise.resolve({ cancelled: true });
	const run = (dialog: Dialog) => runDialog(broker, origin, request, dialog, signal);
	const runItems = <T>(q: Questionnaire<T>): Promise<OmpDialogResponse> => {
		// An item not asked whose value omp refuses (a required choice with nothing to pick) can never be answered.
		const dead = q.items.some(({ preset, refuses }) => preset !== undefined && refuses?.(preset) !== undefined);
		return dead ? cancelled() : run(questionnaire(broker, origin, q));
	};
	switch (request.method) {
		case "select":
			return request.options.length === 0 ? cancelled() : run(selectDialog(broker, origin, request));
		case "confirm":
			return run(confirmDialog(request));
		case "input":
			return plainInput ? run(textDialog(request)) : answerSecret(broker, origin, request, signal);
		case "editor":
			return run(textDialog(request));
		case "ask":
			return runItems(askQuestionnaire(request.questions));
		case "form":
			return runItems(formQuestionnaire(request.form));
	}
}
