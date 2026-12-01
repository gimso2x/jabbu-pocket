import type { ChannelPort, MessageRef, OutboundMessage } from "../channel/port";
import type { Logger } from "../log";

/**
 * Edits one card to `message`; when the edit fails, posts `fallbackText` as a reply in the card's thread
 * instead, so the owner still sees the withdrawal. Failures are only logged, never thrown.
 */
export async function cutCard(
	portFor: (channel: string) => ChannelPort,
	log: Logger,
	ref: MessageRef,
	message: OutboundMessage,
	fallbackText: string,
): Promise<void> {
	try {
		await portFor(ref.conversationId).edit(ref, message);
	} catch (error) {
		log.warn("approval_cut_card_failed", {
			channel: ref.conversationId,
			ts: ref.messageId,
			error: String(error),
		});
		try {
			await portFor(ref.conversationId).post(
				{ conversationId: ref.conversationId, threadId: ref.messageId },
				{ text: fallbackText },
			);
		} catch (postError) {
			log.warn("approval_cut_notice_failed", { channel: ref.conversationId, error: String(postError) });
		}
	}
}
