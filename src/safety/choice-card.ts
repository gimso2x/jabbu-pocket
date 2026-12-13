import type { ActionButton, OutboundMessage } from "../channel/port";

/** A plain Discord message is cut at 2000 chars; a card body up to this is rendered as an embed so nothing is lost. */
export const CARD_BODY_LIMIT = 2000;

/** A choice card message: over the plain limit it goes as an embed body (buttons still ride the message); the deadline note is always kept. */
export function choiceMessage(args: {
	text: string;
	note: string;
	buttons: readonly ActionButton[];
	card: boolean;
}): OutboundMessage {
	const { text, note, buttons, card } = args;
	if (card) {
		return {
			text: "",
			body: text,
			...(note === "" ? {} : { buttonsNote: note }),
			...(buttons.length === 0 ? {} : { buttons }),
		};
	}
	return buttons.length === 0 ? { text: `${text}\n${note}` } : { text, buttons, buttonsNote: note };
}
