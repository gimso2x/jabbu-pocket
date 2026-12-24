// The adapter's delete of a ⏳ message a dead process left (`StatusPersistence.removeLeftover`).
import { DiscordCallError, DiscordRateLimitedError } from "../channel/discord-errors";
import type { StatusPersistence, StatusTarget } from "../channel/status";
import { errorText } from "../channel/text";
import type { Logger } from "../log";

/**
 * A definitive refusal other than 404 (lost permission or channel) would repeat at every start, so its key goes too and
 * the warn line names the message for the owner; an unanswered call keeps the key.
 */
export async function removeLeftoverStatus(
	target: StatusTarget,
	log: Logger,
	remove: () => Promise<void>,
): ReturnType<StatusPersistence["removeLeftover"]> {
	try {
		await remove();
		return "done";
	} catch (err) {
		if (err instanceof DiscordRateLimitedError) return "retry";
		const refused = err instanceof DiscordCallError && err.kind === "definitive";
		if (refused && err.status === 404) return "done";
		log.warn("status_leftover_failed", {
			channel: target.channelId,
			id: target.messageId,
			dropped: refused,
			error: errorText(err),
		});
		return refused ? "done" : "keep";
	}
}
