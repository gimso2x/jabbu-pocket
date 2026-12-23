// Reads Discord channel history newest-page first to decide whether an ambiguously failed post is already there.
import { withoutRedeliveredMark } from "../channel/text";
import { snowflakeTime } from "./backfill";
import type { DiscordEmbed } from "./card";
import type { DiscordInboundEmbed } from "./message-ref";
import type { DiscordPart } from "./messages";
import type { DiscordMessageEvent, DiscordTransport } from "./transport";

const PAGE_LIMIT = 100;
const MAX_PAGES = 20;
export const CLOCK_SKEW_MS = 5 * 60_000;

export type HistoryLookup =
	| { kind: "found"; messageId: string }
	| { kind: "absent" }
	| { kind: "unknown"; reason: string };

export interface HistoryLookupInput {
	channelId: string;
	/** Exact rendered content of the part whose post failed. */
	content: string;
	/** Embeds of that part (a card); the message must carry the same ones, none when absent. */
	embeds?: readonly DiscordEmbed[] | undefined;
	/** The message the failed post replied to (`message_reference`); absent for a plain post. */
	replyToMessageId?: string | undefined;
	botUserId: string;
	attemptedAt: number;
	/** Earlier parts already out with this same exact content: the part cannot be told from them, so it is unknown. */
	priorSameContent?: number | undefined;
}

const embedKey = (embed: DiscordInboundEmbed): string =>
	JSON.stringify([
		embed.title ?? "",
		embed.description ?? "",
		(embed.fields ?? []).map((field) => [field.name ?? "", field.value ?? ""]),
		embed.image?.url ?? "",
		embed.color ?? 0,
	]);

function sameEmbeds(
	posted: ReadonlyArray<DiscordInboundEmbed> | undefined,
	expected: readonly DiscordEmbed[] | undefined,
): boolean {
	const want = expected ?? [];
	const have = posted ?? [];
	return want.length === have.length && want.every((embed, index) => embedKey(embed) === embedKey(have[index] ?? {}));
}

/** The kind and reply target this part was posted with: a plain post is type 0; a reply is type 19 naming its target. */
function sameShape(message: DiscordMessageEvent, replyToMessageId: string | undefined): boolean {
	if (replyToMessageId === undefined) return message.type === 0 && message.message_reference === undefined;
	// `fail_if_not_exists: false` posts a plain message when the target is gone by then.
	if (message.type === 0) return message.message_reference === undefined;
	return message.type === 19 && message.message_reference?.message_id === replyToMessageId;
}

// A part's text without what differs between sends of one body: the redelivered mark and the trailing footer line.
const bodyKey = (part: DiscordPart): string =>
	JSON.stringify([withoutRedeliveredMark(part.content).replace(/\n?_[^\n]*_$/, ""), part.embeds ?? []]);

/** Whether an earlier delivery's rendered parts hold the same text and card as `part`: history cannot tell them apart. */
export const holdsSameBody = (earlier: readonly DiscordPart[], part: DiscordPart): boolean =>
	earlier.some((other) => bodyKey(other) === bodyKey(part));

/**
 * Scans at most `MAX_PAGES` pages of channel history back to `attemptedAt - CLOCK_SKEW_MS` for a non-webhook message
 * posted since then whose content, embeds and reply target all match what the part was posted with (a plain post is
 * type 0, a reply type 19). One match confirms it; zero matches with a complete range is an absence; duplicates,
 * another author, an earlier same-content part, unreadable/empty pages, bad ordering or a range that hits the page cap
 * are unknown, never "absent".
 */
export async function lookupPostedMessage(
	transport: Pick<DiscordTransport, "listMessages">,
	input: HistoryLookupInput,
): Promise<HistoryLookup> {
	const priorSame = input.priorSameContent ?? 0;
	if (!Number.isInteger(priorSame) || priorSame < 0) return { kind: "unknown", reason: "invalid_prior" };
	if (priorSame > 0) return { kind: "unknown", reason: "prior_same_content" };
	const since = input.attemptedAt - CLOCK_SKEW_MS;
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
			const webhook = message.webhook_id !== undefined && message.webhook_id !== null;
			if (webhook || message.content !== input.content) continue;
			if (!sameShape(message, input.replyToMessageId) || !sameEmbeds(message.embeds, input.embeds)) continue;
			if (snowflakeTime(message.id) < since) continue;
			if (message.author.id !== input.botUserId) return { kind: "unknown", reason: "author_mismatch" };
			matchedIds.push(message.id);
		}
		const oldest = direction === "desc" ? page[page.length - 1] : page[0];
		if (oldest === undefined) return { kind: "unknown", reason: "empty_page" };
		if (page.length < PAGE_LIMIT || snowflakeTime(oldest.id) <= since) {
			if (!Number.isFinite(snowflakeTime(oldest.id))) return { kind: "unknown", reason: "invalid_id" };
			const [only, ...more] = matchedIds;
			if (only === undefined) return { kind: "absent" };
			return more.length === 0 ? { kind: "found", messageId: only } : { kind: "unknown", reason: "duplicate" };
		}
		before = oldest.id;
	}
	return { kind: "unknown", reason: "range_exhausted" };
}
