import { toneColorInt } from "../channel/card";
import type { OutboundMessage } from "../channel/port";
import { type DiscordEmbed, fitEmbed, subtext } from "./card";
import { mrkdwnToDiscord } from "./format";
import { cutSpanMarked } from "./parts";
import { MESSAGE_CONTENT_LIMIT } from "./transport";

/** Whether the message renders as a card (`title`/`body`/`fields` present). */
export const isCard = (msg: OutboundMessage): boolean =>
	msg.title !== undefined || msg.body !== undefined || msg.fields !== undefined;

/** Converts an OutboundMessage to Discord content + optional embed (`title`/`body`/`fields`/`tone`). */
export function messageOf(msg: OutboundMessage): { content: string; embeds?: DiscordEmbed[] } {
	if (isCard(msg)) {
		const note = msg.buttonsNote === undefined ? [] : [subtext(mrkdwnToDiscord(msg.buttonsNote))];
		const embed = fitEmbed({
			...(msg.title === undefined ? {} : { title: msg.title }),
			description: [mrkdwnToDiscord(msg.body ?? msg.text), ...note].join("\n"),
			fields: (msg.fields ?? []).map((field) => ({ name: field.label, value: mrkdwnToDiscord(field.value) })),
			...(msg.tone === undefined ? {} : { color: toneColorInt(msg.tone) }),
		});
		return { content: cutSpanMarked(mrkdwnToDiscord(msg.text), MESSAGE_CONTENT_LIMIT), embeds: [embed] };
	}
	const hasComponents = (msg.buttons?.length ?? 0) > 0 || (msg.selectMenus?.length ?? 0) > 0;
	const lines = [
		mrkdwnToDiscord(msg.text),
		...(msg.buttonsNote !== undefined && hasComponents ? [mrkdwnToDiscord(msg.buttonsNote)] : []),
	];
	return { content: cutSpanMarked(lines.join("\n"), MESSAGE_CONTENT_LIMIT) };
}
