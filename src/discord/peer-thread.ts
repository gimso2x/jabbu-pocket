import { cutCodePointSafe } from "../channel/text";
import type { DeliveryItem } from "../channel/types";
import { parseChatOrigin } from "../core/origin-key";
import type { Logger } from "../log";
import type { DiscordChannel } from "./channel";
import type { InlineRoots } from "./inline-root";
import { THREAD_NAME_MAX } from "./thread-status";

/** True when `body` mentions any configured peer bot using Discord syntax. */
export function hasPeerMention(body: string, peers: readonly { userId: string }[]): boolean {
	return peers.some((peer) => body.includes(`<@${peer.userId}>`) || body.includes(`<@!${peer.userId}>`));
}

/** Extracts a concise Discord thread title from a bot post body, stripping peer mentions and leading markdown. */
export function peerThreadTitle(body: string): string {
	const cleaned = body.replace(/<@!?\d+>/g, " ").replace(/^\s*(?:#+|>|[-*+]|```[^\n]*)/gm, " ");
	for (const raw of cleaned.split("\n")) {
		const line = raw
			.replace(/[*_`~]/g, "")
			.replace(/\s+/g, " ")
			.trim();
		if (line !== "") return cutCodePointSafe(line, THREAD_NAME_MAX);
	}
	return "검토 스레드";
}

/**
 * Delivery safety net for `inlineReplyChannels`: when an inline channel body post (`discord/ch/<C>`, never a thread
 * session) mentions a configured peer bot, promotes the owner's message into a thread before posting so every split
 * part and the peer bot's subsequent review stay inside that thread instead of running in the main channel.
 */
export async function ensurePeerMentionThread(
	deps: {
		port: Pick<DiscordChannel, "destination" | "openThread">;
		peerBots: readonly { userId: string }[];
		inline: Pick<InlineRoots, "unmark">;
		log: Logger;
	},
	delivery: Pick<DeliveryItem, "originKey" | "threadRef">,
	target: { channel: string; threadTs: string },
	body: string,
): Promise<void> {
	const origin = parseChatOrigin(delivery.originKey);
	if (origin?.platform !== "discord" || origin.kind !== "ch" || origin.threadId !== undefined) return;
	if (!hasPeerMention(body, deps.peerBots)) return;
	try {
		const dest = await deps.port.destination(target.channel, target.threadTs);
		if (dest.channelId !== target.channel) return;
		const ref = {
			platform: "discord" as const,
			conversationId: target.channel,
			messageId: target.threadTs,
			threadId: target.threadTs,
		};
		await deps.port.openThread(ref, peerThreadTitle(body));
		deps.inline.unmark(target.threadTs);
		deps.log.info("peer_mention_thread_opened", { origin: delivery.originKey, thread: delivery.threadRef });
	} catch (error) {
		deps.log.warn("peer_mention_thread_open_failed", {
			origin: delivery.originKey,
			thread: delivery.threadRef,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** Binds adapter dependencies once for compact use inside `DiscordAdapter.#send`. */
export function peerThreadPromoter(
	port: Pick<DiscordChannel, "destination" | "openThread">,
	peerBots: readonly { userId: string }[],
	inline: Pick<InlineRoots, "unmark">,
	log: Logger,
): (
	delivery: Pick<DeliveryItem, "originKey" | "threadRef">,
	target: { channel: string; threadTs: string },
	body: string,
) => Promise<void> {
	return (delivery, target, body) => ensurePeerMentionThread({ port, peerBots, inline, log }, delivery, target, body);
}
