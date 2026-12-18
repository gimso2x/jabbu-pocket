import { type ActionButton, type ChannelPort, type OutboundMessage, renderMentions } from "../channel/port";
import { cutCodePointSafe } from "../channel/text";

/** The label of a lane card's merge button where the repository lands through a PR. */
export const PR_MERGE_LABEL = "PR 올리기";

/**
 * A lane notice as a card: `text` is the whole notice as one string (notifications, block-less clients, the dashboard
 * and logs), `title`/`body`/`fields`/`buttons`/`note` what the card shows.
 */
export interface TaskCard {
	text: string;
	title: string;
	body: string;
	fields?: ReadonlyArray<{ label: string; value: string }>;
	buttons?: readonly ActionButton[];
	/** The small grey line under the card. */
	note?: string;
}

/** A card section's text holds 3,000 characters: a longer card body is cut there. */
const CARD_BODY_MAX = 3_000;

/** The port message for a card (or a one-string notice), owner mentions rendered for the port. */
export function cardMessage(card: TaskCard | string, port: Pick<ChannelPort, "mentionUser">): OutboundMessage {
	if (typeof card === "string") return { text: renderMentions(card, port) };
	const body = renderMentions(card.body, port);
	return {
		text: renderMentions(card.text, port),
		title: card.title,
		body: body.length > CARD_BODY_MAX ? `${cutCodePointSafe(body, CARD_BODY_MAX - 1)}…` : body,
		...(card.fields === undefined ? {} : { fields: card.fields }),
		...(card.buttons === undefined ? {} : { buttons: card.buttons }),
		...(card.note === undefined ? {} : { buttonsNote: card.note }),
	};
}
