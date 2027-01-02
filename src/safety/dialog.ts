import type { OmpDialogRequest, OmpDialogResponse } from "../omp/driver";
import type { ApprovalBroker, ApprovalOrigin } from "./approval";
import { deadlineOf, fitCardWindow, MAX_CHOICE_BUTTONS } from "./choice-common";
import type { ChoiceCard, ChoiceCardHandle, ChoiceEvent } from "./choice-types";

/** A card allows at most 25 elements in one actions block; an `ask` question past it is answered by number. */
const MAX_CARD_BUTTONS = 25;
export const CANCELLED_LINE = "🚫 취소됨";
/** What the deadline does to a card of a turn the owner did not start (`ApprovalOrigin.noAutoPick`). */
const HOLD_FALLBACK = "보류";
const HOLD_TIMEOUT_LINE = "⌛ 시간 초과: 보류 — 자동으로 고르지 않았습니다";

/** Ends the dialog: the card's last line, the answer its ledger row settles with (none: expired), omp's response. */
interface Final {
	line: string;
	answer?: string | undefined;
	response: OmpDialogResponse;
}
/** What one owner input does: ends the dialog, or rewrites the open card (and posts a visible follow-up). */
export type Step = Final | { text: string; notice?: string | undefined };

/** One omp dialog as data: its card, what an input does to it, and what the deadline does to it. */
export interface Dialog {
	card: ChoiceCard;
	/** `undefined`: the input answers nothing (a stale click). */
	take(event: ChoiceEvent): Step | undefined;
	/** Default: the fallback line, and omp picks by itself (`timedOut`). */
	timeout?(): Final;
	/** Replaces {@link timeout} for a turn the owner did not start: the response that picks nothing for them. */
	hold?(): OmpDialogResponse;
}

/** Ends the card for a non-answer: the timeout or the withdrawal line, and the matching omp response. */
async function endUnanswered(
	card: ChoiceCardHandle,
	kind: "timeout" | "cancelled",
	fallback: string,
): Promise<OmpDialogResponse> {
	await card.close(kind === "timeout" ? `⌛ 시간 초과: ${fallback}로 처리됨` : CANCELLED_LINE);
	return kind === "timeout" ? { cancelled: true, timedOut: true } : { cancelled: true };
}

/** Puts `dialog` to the owner on one choice card and drives it to its response. */
export async function runDialog(
	broker: ApprovalBroker,
	origin: ApprovalOrigin,
	request: OmpDialogRequest,
	{ card: spec, take, timeout, hold }: Dialog,
	signal: AbortSignal,
): Promise<OmpDialogResponse> {
	const held = origin.noAutoPick === true ? hold : undefined;
	const fallback = held === undefined ? spec.fallback : HOLD_FALLBACK;
	const card = await broker.choose(origin, { ...spec, fallback, timeoutMs: deadlineOf(request) }, { signal });
	for (;;) {
		const event = await card.next();
		if (event.kind === "cancelled") return endUnanswered(card, "cancelled", fallback);
		if (event.kind === "timeout" && held !== undefined) {
			const response = held();
			void card.close(HOLD_TIMEOUT_LINE); // Not awaited: omp's timer is about to pick the defaults.
			return response;
		}
		if (event.kind === "timeout" && timeout === undefined) return endUnanswered(card, "timeout", fallback);
		const step = event.kind === "timeout" ? timeout?.() : take(event);
		if (step === undefined) continue;
		if ("response" in step) {
			await broker.cardWrite(origin, card.close(step.line, step.answer));
			return step.response;
		}
		await broker.cardWrite(origin, card.update(step.text, spec.buttons));
		if (step.notice !== undefined) await broker.cardWrite(origin, card.notice(step.notice));
	}
}

/** One question of a card that asks several: an `ask` question or a form field, answered as a `T`. */
export interface Item<T> {
	/** What the deadline's pick is filed under. */
	title: string;
	/** The heading once answered; the open one is in `part`. */
	head: string;
	part(buttoned: boolean, warning: string | undefined): { head: string; options?: string | undefined; how: string };
	/** At most {@link MAX_CHOICE_BUTTONS}, else none are drawn and the item is answered by reply. */
	buttons: ReadonlyArray<{ label: string; answer: T; recommended: boolean }>;
	/** The answer of an item that is not asked at all. */
	preset?: T | undefined;
	/** What omp answers with when nobody does. */
	fallback: T;
	/** `fallback` as filed in `auto_choices`; undefined when it picks nothing. */
	autoPick: string | undefined;
	show(answer: T): string;
	/** A reply as this item's answer, why it is none, or that it cancels the card; `undefined` for a blank one. */
	read(text: string, files: readonly string[]): { answer: T } | { problem: string } | "cancel" | undefined;
	/** Why omp would refuse `answer`. */
	refuses?(answer: T): string | undefined;
	accepts?(reply: string): boolean;
	takesFiles?(reply: string): boolean;
	/** The option labels the owner confirmed with `answer` (the evidence `ownerClicks` keeps). */
	confirmed(answer: T): readonly string[];
}

/** The items of one card and the words and responses around them. */
export interface Questionnaire<T> {
	items: ReadonlyArray<Item<T>>;
	header: string;
	/** How the window footer counts the items. */
	word: string;
	fallback: string;
	timeoutLine: string;
	rejectHint?: string;
	/** Every item answered, `answers` in item order. */
	respond(answers: readonly T[]): OmpDialogResponse;
	/** The deadline of a `noAutoPick` card: no pick for the open items. */
	hold(answers: ReadonlyArray<T | undefined>): OmpDialogResponse;
	/** Thread notices after a reply (a card edit alone is easy to miss): the refusal, or the next open item. */
	notice?: {
		problem(index: number, problem: string): string;
		next(index: number, answer: T, next: number, buttoned: boolean): string;
	};
}

/** `Q1. ` prefix of a multi-question heading. */
export const questionPrefix = (index: number, many: boolean): string => (many ? `Q${index + 1}. ` : "");

/** The card body: answered items show their answer, the others how to answer them. */
export function itemsText<T>(
	{ header, items, word }: Pick<Questionnaire<T>, "header" | "items" | "word">,
	answers: ReadonlyArray<T | undefined>,
	buttoned: ReadonlySet<number>,
	warnings: ReadonlyMap<number, string>,
	limit?: number,
): string {
	const parts = items.map((item, i) => {
		const answer = answers[i];
		if (answer === undefined) return item.part(buttoned.has(i), warnings.get(i));
		return { head: item.head, how: `→ ${item.show(answer)}` };
	});
	return fitCardWindow(header, parts, answers.indexOf(undefined), word, limit);
}

/**
 * Buttons of the card, drawn once so a click's index means the same button for its whole life: an item gets them while
 * the card stays within `MAX_CARD_BUTTONS`; everything else is answered by reply.
 */
export function itemButtons<T>(items: ReadonlyArray<Item<T>>) {
	const drawn: Array<{ label: string; answer: T; recommended: boolean; item: number }> = [];
	for (const [item, { buttons }] of items.entries()) {
		if (buttons.length > MAX_CHOICE_BUTTONS || drawn.length + buttons.length > MAX_CARD_BUTTONS) continue;
		const prefix = items.length > 1 ? `${item + 1}. ` : "";
		for (const button of buttons) drawn.push({ ...button, label: `${prefix}${button.label}`, item });
	}
	return drawn;
}

/**
 * Several items on one card. A click answers its item, a reply the first open one; a rule-breaking answer is re-asked
 * with a `⚠️` line. At the deadline the open items take their fallback, unless omp would refuse what comes out.
 */
export function questionnaire<T>(broker: ApprovalBroker, origin: ApprovalOrigin, q: Questionnaire<T>): Dialog {
	const { items } = q;
	const answers = items.map((item) => item.preset);
	const warnings = new Map<number, string>();
	const buttons = itemButtons(items);
	const buttoned = new Set(buttons.map((button) => button.item));
	const text = () => itemsText(q, answers, buttoned, warnings);
	const firstOpen = () => items[answers.indexOf(undefined)];
	const filled = () => items.map((item, i) => answers[i] ?? item.fallback);
	/** First item omp would refuse with its answer (else its default), as `title: reason`. */
	const refusal = () => {
		for (const [i, answer] of filled().entries()) {
			const problem = items[i]?.refuses?.(answer);
			if (problem !== undefined) return `${items[i]?.title}: ${problem}`;
		}
		return undefined;
	};
	let touched = false;
	const finish = (line: string): Final => {
		const all = filled();
		const summary = items.map((item, i) => `${i + 1}) ${item.show(all[i] as T)}`).join(" · ");
		return { line: `${line}${summary}`, answer: summary, response: q.respond(all) };
	};
	return {
		card: {
			text: text(),
			buttons: buttons.map((button) => button.label),
			recommended: buttons.flatMap((button, index) => (button.recommended ? [index] : [])),
			fallback: q.fallback,
			acceptsText: (reply) => firstOpen()?.accepts?.(reply) ?? true,
			takesFiles: (reply) => firstOpen()?.takesFiles?.(reply) ?? false,
			rejectHint: q.rejectHint,
		},
		take: (event) => {
			const click = event.kind === "choice" ? buttons[event.index] : undefined;
			const index = event.kind === "choice" ? (click?.item ?? -1) : answers.indexOf(undefined);
			const item = items[index];
			// A stale click or a blank reply answers nothing; the redraw takes a `rejectHint` line back off the card.
			const nothing = q.rejectHint === undefined ? undefined : { text: text() };
			if (item === undefined || answers[index] !== undefined) return nothing;
			const read = event.kind === "text" ? item.read(event.text, event.files ?? []) : click;
			if (read === undefined) return nothing;
			if (read === "cancel") return { line: CANCELLED_LINE, response: { cancelled: true } };
			const notice = event.kind === "text" ? q.notice : undefined;
			const problem = "problem" in read ? read.problem : item.refuses?.(read.answer);
			if (problem !== undefined) warnings.set(index, problem);
			if ("problem" in read || problem !== undefined)
				return { text: text(), notice: problem && notice?.problem(index, problem) };
			answers[index] = read.answer;
			touched = true;
			warnings.delete(index);
			// What the owner just confirmed (click, card reply or number); the deadline's picks never get here.
			for (const label of item.confirmed(read.answer)) broker.ownerClicks.record(origin.originKey, label);
			const next = answers.indexOf(undefined);
			if (next !== -1) return { text: text(), notice: notice?.next(index, read.answer, next, buttoned.has(next)) };
			const refused = refusal();
			if (refused !== undefined) return { line: `${CANCELLED_LINE}: ${refused}`, response: { cancelled: true } };
			return finish("✅ 답: ");
		},
		timeout: () => {
			const response = { cancelled: true, timedOut: true } as const;
			const refused = touched ? refusal() : undefined;
			if (refused !== undefined)
				return { line: `⌛ 시간 초과: ${refused} — 비어 있는 필수 항목이 있어 omp의 기본값 처리에 맡깁니다`, response };
			// omp's own fallback, so the card says what omp picks.
			const open = items.filter((_item, i) => answers[i] === undefined);
			broker.recordAutoChoices(
				origin,
				open.flatMap(({ title, autoPick }) => (autoPick === undefined ? [] : [{ question: title, chosen: autoPick }])),
			);
			const final = finish(`${q.timeoutLine} — `);
			// Nothing answered: omp fills every item itself and marks the result `timedOut` for the model.
			// Partly answered: the owner's answers go back as they are, the rest as omp would fill them.
			return touched ? final : { line: final.line, response };
		},
		hold: () => q.hold(answers),
	};
}
