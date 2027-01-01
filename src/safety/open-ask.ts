import type { MessageRef, PostTarget } from "../channel/port";
import { parseThreadRef } from "../core/normalize";
import type { ApprovalOrigin, ChoiceEvent, ChoiceSource } from "./choice-types";

/** How a wait ends with nothing from the owner. */
type NoAnswer = "timeout" | "cancelled";

/** What a card asks for, in the order a cut or the end of a turn goes through them. */
export const KINDS = ["approval", "choice", "secret"] as const;

interface AskInfo {
	kind: (typeof KINDS)[number];
	/** The asking conversation and its turn, when the request came from one. */
	origin: ApprovalOrigin | undefined;
	/** The request text as the card shows it. */
	summary: string;
	/** False: not counted among the open dialogs of its conversation. */
	tracked?: boolean;
}

/** One card waiting for the owner, whatever it asks: it settles once, with the owner's answer or with none. */
export class OpenAsk<R> {
	/** The card, then its mirror in the asking thread (once posted). */
	readonly cards: MessageRef[];
	/** `<channel>:<ts>` of the card, and the same as log fields. */
	readonly id: string;
	readonly at: { channel: string; ts: string };
	/** Where the broker keeps it: a secret has a key of its own, since no reply or card click answers it. */
	readonly key: string;
	/** False when there is no ledger row (its write failed, or a secret), so there is no durable row to arbitrate against. */
	recorded = false;
	open = true;
	/** What it settled with. */
	outcome: R | undefined;
	/** Withdrawn by a planned restart cut: no answer is taken any more. */
	cut = false;
	/** Reply ts of the card-thread answers it took. */
	readonly replies = new Set<string>();
	readonly #settled = Promise.withResolvers<R>();
	readonly result = this.#settled.promise;
	/** An owner answer: a text, or the click of a choice card; false: not taken. */
	take: (event: ChoiceEvent, source: ChoiceSource) => boolean = () => false;
	/** A click of button `index`; false: it changed nothing (logged here). */
	click: (index: number, user: string) => boolean = () => false;

	constructor(
		card: MessageRef,
		readonly info: AskInfo,
		readonly unanswered: Record<NoAnswer, R>,
		readonly onEnd: () => void = () => {},
	) {
		this.cards = [card];
		this.at = { channel: card.conversationId, ts: card.messageId };
		this.id = `${this.at.channel}:${this.at.ts}`;
		this.key = info.kind === "secret" ? `secret:${this.id}` : this.id;
	}

	/** Returns false when it was already settled (click, reply, timeout or abort). */
	settle(result: R): boolean {
		if (!this.open) return false;
		this.open = false;
		this.outcome = result;
		this.#settled.resolve(result);
		return true;
	}

	end(how: NoAnswer): void {
		this.settle(this.unanswered[how]);
		this.onEnd();
	}
}

/** Any open card, its result type aside. */
export type AnyAsk = Omit<OpenAsk<unknown>, "settle" | "result" | "outcome" | "unanswered">;

/** A copy in `KINDS` order; cards of one kind keep theirs. */
export const byKind = (asks: Iterable<AnyAsk>): AnyAsk[] =>
	[...asks].sort((a, b) => KINDS.indexOf(a.info.kind) - KINDS.indexOf(b.info.kind));

export const targetOf = ({ channel, threadTs }: ApprovalOrigin): PostTarget => ({
	conversationId: channel,
	...(threadTs === undefined ? {} : { threadId: threadTs }),
});

export const threadRefOf = (origin: ApprovalOrigin | undefined): string | undefined =>
	origin?.threadTs === undefined ? undefined : `${origin.channel}:${origin.threadTs}`;

export type CardRef = Omit<MessageRef, "platform">;

/**
 * The cards one ledger row is rewritten by: the card itself, then its mirror in the asking thread, then the clicked
 * message when it is neither. A card that lives in the asking thread carries it (`inThread`: a choice card; an
 * approval's canonical card lives in its channel), so a restart-emptied message cache still edits it in its thread
 * instead of 404ing on the parent channel.
 */
export function cardRefs(
	cardId: string,
	row: { mirrorRef: string | null; originThreadRef: string | null } | undefined,
	inThread: boolean,
	clicked = cardId,
): CardRef[] {
	const threadId = parseThreadRef(row?.originThreadRef ?? "")?.threadTs;
	const threaded = new Map([[cardId, inThread]]);
	if (row?.mirrorRef) threaded.set(row.mirrorRef, true);
	if (!threaded.has(clicked)) threaded.set(clicked, false);
	return [...threaded].map(([ref, inside]) => {
		const [conversationId = "", messageId = ""] = ref.split(":");
		return { conversationId, messageId, ...(inside && threadId !== undefined ? { threadId } : {}) };
	});
}
