// Which Discord channels the missed-message recovery reads.
import { BOOTSTRAP_LOOKBACK_MS, discordSeenKey } from "../channel/backfill";
import { snowflakeAt } from "../channel/discord-ids";
import { errorText } from "../channel/text";
import { parseThreadRef } from "../core/normalize";
import { parseChatOrigin, platformOfConversationId } from "../core/origin-key";
import type { Logger } from "../log";
import { redact } from "../redact";
import type { Store } from "../store/db";
import { type BackfillCursors, type BackfillTarget, discordCursorKey, snowflakeTime } from "./backfill";
import { isThreadChannel } from "./channel";
import type { DiscordChannelInfo } from "./transport";

/**
 * Every Discord channel to read for missed messages: a stored watermark keeps its channel a target after `jabbu-pocket gc`
 * removed the quiet origin (`ch:`/`thr:` watermarks of the removed Slack backfill are never read here); each origin is
 * a DM, a server channel (its roots open threads) or a server thread, which is a channel of its own; and a work lane's
 * thread has the `jabbu/work/<name>` origin, which `listOrigins` never names, so an open lane's `thread_ref`
 * (`<channel>:<thread id>`) is read from the lane itself; an open follow-up's thread likewise has no turn yet,
 * so its `thread_ref` is read from the row (r74 F2).
 */
export function discordBackfillTargets(
	store: Pick<Store, "listCursorKeys" | "listOrigins" | "listLanes" | "followups">,
): BackfillTarget[] {
	const cursorPrefix = discordCursorKey("");
	return [
		...store.listCursorKeys(cursorPrefix).map((key): BackfillTarget => ({ channelId: key.slice(cursorPrefix.length) })),
		...store.listOrigins("discord").flatMap((originKey): BackfillTarget[] => {
			const ref = parseChatOrigin(originKey);
			if (ref?.platform !== "discord") return [];
			const conversation = { channelId: ref.conversationId, dm: ref.kind === "dm" };
			return ref.threadId === undefined ? [conversation] : [conversation, { channelId: ref.threadId, dm: false }];
		}),
		...[
			...store
				.listLanes()
				.filter((lane) => lane.status !== "closed")
				.map((lane) => lane.threadRef),
			...store.followups.openThreadRefs(),
		].flatMap((threadRef): BackfillTarget[] => {
			const thread = parseThreadRef(threadRef);
			return thread !== undefined && platformOfConversationId(thread.channel) === "discord"
				? [{ channelId: thread.threadTs, dm: false }]
				: [];
		}),
	];
}

/**
 * First sight of a channel on the live gateway: it becomes a backfill target, so a message posted there while
 * the gateway was down is still recovered on the next pass. Seeds the bootstrap watermark (the same one a
 * channel with no stored cursor reads from) — never the seen message's own id, or messages posted before it
 * while the gateway was down would be skipped. A channel that already has a cursor keeps it; no cursors
 * configured, no-op. Live path only, never the backfill ingest itself.
 */
export function seedBackfillTarget(cursors: BackfillCursors | undefined, nowMs: number, channelId: string): void {
	if (cursors === undefined) return;
	const key = discordCursorKey(channelId);
	if (cursors.getCursor(key) === undefined) cursors.setCursor(key, snowflakeAt(nowMs - BOOTSTRAP_LOOKBACK_MS));
}

/**
 * A thread the owner opened while the gateway was down is in no ledger row: of the threads a `GUILD_CREATE` lists, the
 * owner's ones opened within the bootstrap window and never read become targets. The opening time is the thread's own
 * (a thread on an older message has that message's id); the id's time only without one. Returns how many were added.
 */
export function seedOwnerThreads(
	cursors: BackfillCursors | undefined,
	nowMs: number,
	ownerUserId: string,
	threads: ReadonlyArray<DiscordChannelInfo>,
): number {
	if (cursors === undefined) return 0;
	let seeded = 0;
	for (const thread of threads) {
		if (!isThreadChannel(thread) || thread.ownerId !== ownerUserId) continue;
		const stamp = thread.threadMetadata?.createTimestamp;
		const openedAt = stamp === undefined ? snowflakeTime(thread.id) : Date.parse(stamp);
		if (!(nowMs - openedAt <= BOOTSTRAP_LOOKBACK_MS)) continue;
		if (cursors.getCursor(discordCursorKey(thread.id)) !== undefined) continue;
		seedBackfillTarget(cursors, nowMs, thread.id);
		seeded += 1;
	}
	return seeded;
}

/**
 * Marks a message the live path judged and left without a ledger row, so a later backfill pass does not run it under a
 * changed verdict (a thread learnt since, a card closed since). The watermark stays: messages missed before it are
 * still read. A failed write is logged; the live path goes on.
 */
export function markSeenMessage(
	cursors: BackfillCursors | undefined,
	log: Logger,
	event: { channel_id: string; id: string },
): void {
	try {
		cursors?.setCursor(discordSeenKey(event.channel_id, event.id), "1");
	} catch (err) {
		log.warn("backfill_mark_failed", { channel: event.channel_id, id: event.id, error: redact(errorText(err)) });
	}
}
