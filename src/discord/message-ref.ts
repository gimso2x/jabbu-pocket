// A Discord reply's reference, read without the adapter: whether it points at another channel, and whether the quoted
// message is the one it names. Pure functions over the event, kept here to keep `adapter.ts` within its LOC baseline.

import type { DiscordAttachment, DiscordMessageEvent } from "./transport";

/** Inbound Discord embed fields read from peer cards and forwarded message snapshots. */
export interface DiscordInboundEmbed {
	title?: string | undefined;
	description?: string | undefined;
	fields?: ReadonlyArray<{ name?: string | undefined; value?: string | undefined }> | undefined;
	footer?: { text?: string | undefined } | undefined;
	image?: { url?: string | undefined } | undefined;
	color?: number | undefined;
}

/** One entry of Discord's `message_snapshots` on a forwarded message (`message_reference.type` 1). */
export interface DiscordMessageSnapshot {
	message?:
		| {
				content?: string | undefined;
				attachments?: ReadonlyArray<DiscordAttachment> | undefined;
				embeds?: ReadonlyArray<DiscordInboundEmbed> | undefined;
		  }
		| undefined;
}

/** A reply whose reference points at another channel (a reply or forward of a post elsewhere). */
export function refInOtherChannel(event: DiscordMessageEvent): boolean {
	const channel = event.message_reference?.channel_id;
	return channel !== undefined && channel !== event.channel_id;
}

/** Whether the quoted `referenced_message` is not the message `message_reference` names, or sits in another channel. */
export function refMismatch(event: DiscordMessageEvent): boolean {
	const ref = event.referenced_message;
	if (refInOtherChannel(event)) return true;
	const id = event.message_reference?.message_id;
	return ref != null && id !== undefined && ref.id !== id;
}

/** An embed's title, description, fields and footer as plain lines; empty when it carries no text. */
export function embedText(embed: DiscordInboundEmbed): string {
	const fields = (embed.fields ?? [])
		.map((field) => [field.name?.trim() ?? "", field.value?.trim() ?? ""].filter((s) => s !== "").join(": "))
		.filter((line) => line !== "");
	return [embed.title?.trim() ?? "", embed.description?.trim() ?? "", ...fields, embed.footer?.text?.trim() ?? ""]
		.filter((part) => part !== "")
		.join("\n");
}

/** Non-empty text pieces from forwarded snapshots: each snapshot's `content` plus its embeds' text. */
export function forwardedTexts(snapshots: DiscordMessageEvent["message_snapshots"]): string[] {
	const out: string[] = [];
	for (const snapshot of snapshots ?? []) {
		const content = snapshot.message?.content ?? "";
		if (content.trim() !== "") out.push(content);
		for (const embed of snapshot.message?.embeds ?? []) {
			const text = embedText(embed);
			if (text !== "") out.push(text);
		}
	}
	return out;
}

/** Readable text of a replied-to message: its own `content`, else forwarded snapshot text, else embed text. */
export function referencedMessageText(ref: DiscordMessageEvent["referenced_message"]): string {
	const own = ref?.content ?? "";
	if (own.trim() !== "") return own;
	const forwarded = forwardedTexts(ref?.message_snapshots);
	if (forwarded.length > 0) return `[전달] ${forwarded.join(" ")}`;
	const embeds = (ref?.embeds ?? []).map(embedText).filter((part) => part !== "");
	return embeds.join(" ");
}
