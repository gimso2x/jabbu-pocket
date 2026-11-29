import type { ChannelBinding } from "../channel/adapter";
import type { ThreadSource } from "../core/mailbox-thread-context";
import type { ChatPlatform } from "../core/origin-key";

/** Per platform with a thread reader: what the mailbox reads a turn's thread context through. */
export function threadSourcesOf(
	channels: readonly ChannelBinding[],
	timeoutMs: number | undefined,
	botUserOf: (platform: ChatPlatform) => string | undefined,
): Map<ChatPlatform, ThreadSource> {
	const timeout = timeoutMs === undefined ? {} : { timeoutMs };
	const sources = new Map<ChatPlatform, ThreadSource>();
	for (const binding of channels) {
		const replies = binding.readThread;
		if (replies === undefined) continue;
		const platform = binding.port.platform;
		sources.set(platform, {
			...timeout,
			botUserId: () => botUserOf(platform),
			replies,
			mentionUser: (userId) => binding.port.mentionUser(userId),
		});
	}
	return sources;
}
