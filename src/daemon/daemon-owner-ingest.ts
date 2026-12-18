import type { IngestOutcome } from "../channel/types";
import { adapterOfConversation, type DaemonContext } from "./daemon-context";

/** Feeds `text` as an owner message through the adapter's message path: the bot posts `marker` (in `threadTs`'s thread, or as a root) and the message takes its id; `posted.ts` is set once the marker is up, and `posted.onPosted` runs right after, before the message is ingested. */
export async function ingestOwnerText(
	ctx: DaemonContext,
	/** `injected`: put in by `jabbu-pocket inject`, not by an owner click (`OwnerIngest.injected`). */
	target: { channel: string; threadTs?: string | undefined; kind: "dm" | "ch"; injected?: boolean },
	text: string,
	marker: string,
	quoted?: readonly string[],
	posted: { ts?: string; onPosted?: (markerTs: string) => void } = {},
): Promise<{ outcome: IngestOutcome; markerTs: string }> {
	const { channel, threadTs, kind, injected } = target;
	const adapter = adapterOfConversation(ctx, channel);
	const route = ctx.channels.forConversation(channel);
	if (adapter === undefined || route === undefined) throw new Error("daemon not started");
	const { messageId } = await route.port.post(
		{ conversationId: channel, ...(threadTs === undefined ? {} : { threadId: threadTs }) },
		{ text: marker },
	);
	posted.ts = messageId;
	posted.onPosted?.(messageId);
	// A reply in an approval card's thread settles the card without an inbound row, so acceptance comes from the
	// adapter's own verdict, not from the ledger.
	const outcome = await adapter.ingestOwner({
		conversationId: channel,
		kind,
		threadId: threadTs,
		messageId,
		text,
		quoted,
		...(injected === true ? { injected } : {}),
	});
	return { outcome, markerTs: messageId };
}
