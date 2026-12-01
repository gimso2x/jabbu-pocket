// What a backfill page becomes before it is ingested: batches of one message each (a split peer answer joined into one), and a held one.
import type { DiscordMessageEvent } from "./transport";

/** One message to ingest and the highest id it covers (a joined split answer covers its parts). */
export interface BackfillBatch {
	event: DiscordMessageEvent;
	watermarkId: string;
}

/**
 * A page after the adapter's transform: `batches` oldest first, and `held` a split peer answer that closes a full
 * page, left for the next page (the cursor waits before it and the next page is read past it); `undefined` otherwise.
 */
export interface BackfillPage {
	batches: BackfillBatch[];
	held: BackfillBatch | undefined;
}

/** A page taken as it came: one batch per message, nothing held. */
export function plainPage(messages: readonly DiscordMessageEvent[]): BackfillPage {
	return { batches: messages.map((event) => ({ event, watermarkId: event.id })), held: undefined };
}
