// A Discord reply's reference, read without the adapter: whether it points at another channel, and whether the quoted
// message is the one it names. Pure functions over the event, kept here to keep `adapter.ts` within its LOC baseline.

import type { DiscordMessageEvent } from "./transport";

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
