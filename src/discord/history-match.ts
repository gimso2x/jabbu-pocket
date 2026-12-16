// Reads Discord channel history newest-page first to decide whether an ambiguously failed post is already there.
import { snowflakeTime } from "./backfill";
import type { DiscordMessageEvent, DiscordTransport } from "./transport";

const PAGE_LIMIT = 100;
const MAX_PAGES = 20;
const CLOCK_SKEW_MS = 5 * 60_000;

export type HistoryLookup =
	| { kind: "found"; messageId: string }
	| { kind: "absent" }
	| { kind: "unknown"; reason: string };

export interface HistoryLookupInput {
	channelId: string;
	/** Exact rendered content of the part whose post failed. */
	content: string;
	botUserId: string;
	attemptedAt: number;
	/** Earlier parts already out with this same exact content (must see one more message than that). */
	priorSameContent?: number | undefined;
}

/**
 * Scans at most `MAX_PAGES` pages of channel history back to `attemptedAt - CLOCK_SKEW_MS` for a plain (type 0),
 * non-webhook message by this bot whose content exactly matches. One match confirms it; zero matches with a
 * complete range is an absence; duplicates, another author, unreadable/empty pages, bad ordering or a range that
 * hits the page cap are unknown, never "absent".
 */
export async function lookupPostedMessage(
	transport: Pick<DiscordTransport, "listMessages">,
	input: HistoryLookupInput,
): Promise<HistoryLookup> {
	const priorSame = input.priorSameContent ?? 0;
	if (!Number.isInteger(priorSame) || priorSame < 0) return { kind: "unknown", reason: "invalid_prior" };
	let before: string | undefined;
	const matchedIds: string[] = [];
	for (let pageNumber = 0; pageNumber < MAX_PAGES; pageNumber++) {
		let page: DiscordMessageEvent[];
		try {
			page = await transport.listMessages({
				channelId: input.channelId,
				limit: PAGE_LIMIT,
				...(before === undefined ? {} : { before }),
			});
		} catch {
			return { kind: "unknown", reason: "history_unreadable" };
		}
		if (!Array.isArray(page)) return { kind: "unknown", reason: "invalid_page" };
		if (page.length === 0) return { kind: "unknown", reason: "empty_page" };
		if (page.length > PAGE_LIMIT) return { kind: "unknown", reason: "invalid_page" };
		let previousId: bigint | undefined;
		let direction: "asc" | "desc" | undefined;
		const beforeId = before === undefined ? undefined : BigInt(before);
		for (const message of page) {
			if (typeof message !== "object" || message === null) return { kind: "unknown", reason: "invalid_message" };
			if (typeof message.id !== "string" || !/^\d+$/.test(message.id)) return { kind: "unknown", reason: "invalid_id" };
			const id = BigInt(message.id);
			if (previousId !== undefined) {
				if (id === previousId) return { kind: "unknown", reason: "bad_order" };
				const nextDirection = id > previousId ? "asc" : "desc";
				if (direction !== undefined && direction !== nextDirection) return { kind: "unknown", reason: "bad_order" };
				direction = nextDirection;
			}
			if (beforeId !== undefined && id >= beforeId) return { kind: "unknown", reason: "bad_order" };
			previousId = id;
			if (message.channel_id !== input.channelId) return { kind: "unknown", reason: "wrong_channel" };
			if (typeof message.content !== "string" || typeof message.type !== "number")
				return { kind: "unknown", reason: "invalid_message" };
			if (typeof message.author?.id !== "string") return { kind: "unknown", reason: "invalid_message" };
			const plain = message.type === 0;
			const webhook = message.webhook_id !== undefined && message.webhook_id !== null;
			if (!plain || webhook || message.content !== input.content) continue;
			if (message.author.id !== input.botUserId) return { kind: "unknown", reason: "author_mismatch" };
			matchedIds.push(message.id);
		}
		const oldest = direction === "desc" ? page[page.length - 1] : page[0];
		if (oldest === undefined) return { kind: "unknown", reason: "empty_page" };
		if (page.length < PAGE_LIMIT || snowflakeTime(oldest.id) <= input.attemptedAt - CLOCK_SKEW_MS) {
			if (!Number.isFinite(snowflakeTime(oldest.id))) return { kind: "unknown", reason: "invalid_id" };
			if (matchedIds.length === priorSame) return { kind: "absent" };
			if (matchedIds.length === priorSame + 1) {
				let newest = matchedIds[0] as string;
				for (const id of matchedIds) if (BigInt(id) > BigInt(newest)) newest = id;
				return { kind: "found", messageId: newest };
			}
			return { kind: "unknown", reason: matchedIds.length > priorSame + 1 ? "duplicate" : "prior_mismatch" };
		}
		before = oldest.id;
	}
	return { kind: "unknown", reason: "range_exhausted" };
}
