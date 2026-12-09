// Peer bot posts the adapter does not take as they come: the later parts of a split answer, and the unmentioned posts
// that only tell the core the peer is awake.
import { errorText } from "../channel/text";
import type { CoreSink } from "../channel/types";
import { threadRefOf } from "../core/normalize";
import type { Logger } from "../log";
import { PAGE_LIMIT, snowflakeTime } from "./backfill";
import { type BackfillBatch, type BackfillPage, plainPage } from "./backfill-page";
import { capQuoted } from "./parts";
import type { DiscordMessageEvent } from "./transport";

/**
 * A peer answer over 2000 characters reaches Discord as several posts and only the first carries the mention; the
 * mentioned post waits this long for the rest (the same peer, the same channel, no mention) and takes them in as one
 * request. Two real splits arrived 0.4 s and 4.1 s apart (2026-11-25); a peer turn runs for minutes, so the wait is cheap.
 */
export const PEER_PART_WAIT_MS = 8_000;

interface WaitingPeerPost {
	parts: DiscordMessageEvent[];
	close: () => void;
}

/** The waits of mentioned peer posts for their later parts, keyed `<channel>:<peer>`. */
export class PeerParts {
	readonly #waitMs: number;
	readonly #waiting = new Map<string, WaitingPeerPost>();

	constructor(waitMs: number) {
		this.#waitMs = waitMs;
	}

	/** Takes an unmentioned peer post as a later part when its mentioned post is waiting; false: no wait is open. */
	join(key: string, event: DiscordMessageEvent, log: Logger): boolean {
		const entry = this.#waiting.get(key);
		if (entry === undefined) return false;
		entry.parts.push(event);
		log.info("peer_part_merged", { channel: event.channel_id, id: event.id, key });
		return true;
	}

	/**
	 * The mentioned post's content with every later part that came during the wait, in post order. When a newer
	 * mentioned post of the same key arrives while one is waiting, the earlier wait closes at once so following
	 * unmentioned parts attach to the latest mention.
	 */
	async gather(key: string, content: string): Promise<string> {
		if (this.#waitMs <= 0) return content;
		this.#waiting.get(key)?.close();
		const parts: DiscordMessageEvent[] = [];
		const waited = Promise.withResolvers<void>();
		const entry: WaitingPeerPost = {
			parts,
			close: () => {
				clearTimeout(timer);
				if (this.#waiting.get(key) === entry) this.#waiting.delete(key);
				waited.resolve();
			},
		};
		const timer = setTimeout(entry.close, this.#waitMs);
		this.#waiting.set(key, entry);
		await waited.promise;
		parts.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));
		return [content, ...parts.map((part) => part.content)].join("\n");
	}
}

/** A peer post's text with the bot's mention tokens stripped, and its quoted embeds capped. */
export function peerText(
	content: string,
	tokens: readonly string[],
	embeds: DiscordMessageEvent["embeds"],
): { text: string; quoted: readonly string[] } {
	let text = content;
	for (const token of tokens) text = text.split(token).join(" ");
	text = text.trim();
	const quoted = capQuoted(
		(embeds ?? [])
			.flatMap((embed) => [embed.title, embed.description])
			.filter((part): part is string => typeof part === "string" && part !== ""),
	);
	return { text, quoted };
}

/**
 * Joins split peer replies inside a backfill page (`fromBackfill` skips `PeerParts.gather`'s 8s wait): a mentioned
 * peer post absorbs consecutive unmentioned posts by the same author within `PEER_PART_WAIT_MS` in the page. A full
 * page may cut a split answer in two (its later parts open the next page unmentioned and would be dropped): a peer
 * answer that closes a full page is held for the next page when `hold` allows it, and that page (read past the held
 * answer, given as `carried`) goes on with the parts that open it. The last allowed page cannot hold one: it takes
 * the answer as it is.
 */
export function mergeBackfillPeerParts(
	messages: readonly DiscordMessageEvent[],
	botUserId: string | undefined,
	peerUserIds: ReadonlySet<string>,
	roleTokens: readonly string[] = [],
	carried: BackfillBatch | undefined = undefined,
	hold = true,
): BackfillPage {
	if (botUserId === undefined || peerUserIds.size === 0) return plainPage(messages);
	const tokens = [`<@${botUserId}>`, `<@!${botUserId}>`, ...roleTokens];
	/** `head` plus the unmentioned posts of its author that follow at `from`, each within the wait of the last taken: the message to ingest and the index after the last taken. */
	const absorb = (head: DiscordMessageEvent, from: number, since: string): [DiscordMessageEvent, number] => {
		const parts = [head.content];
		const embeds = [...(head.embeds ?? [])];
		let last = since;
		let i = from;
		while (i < messages.length) {
			const next = messages[i] as DiscordMessageEvent;
			if (next.author?.id !== head.author?.id || tokens.some((token) => next.content.includes(token))) break;
			if (snowflakeTime(next.id) - snowflakeTime(last) > PEER_PART_WAIT_MS) break;
			parts.push(next.content);
			if (next.embeds) embeds.push(...next.embeds);
			last = next.id;
			i += 1;
		}
		const joined = i === from ? head : { ...head, content: parts.join("\n"), ...(embeds.length > 0 ? { embeds } : {}) };
		return [joined, i];
	};
	const out: BackfillBatch[] = [];
	let closesWithPeer = false;
	let i = 0;
	if (carried !== undefined) {
		const [event, next] = absorb(carried.event, 0, carried.watermarkId);
		out.push({ event, watermarkId: next === 0 ? carried.watermarkId : (messages[next - 1] as DiscordMessageEvent).id });
		i = next;
		closesWithPeer = true;
	}
	for (; i < messages.length; i += 1) {
		const head = messages[i] as DiscordMessageEvent;
		const authorId = head.author?.id;
		const isPeerMention =
			authorId !== undefined && peerUserIds.has(authorId) && tokens.some((token) => head.content.includes(token));
		closesWithPeer = isPeerMention;
		if (!isPeerMention) {
			out.push({ event: head, watermarkId: head.id });
			continue;
		}
		const [event, next] = absorb(head, i + 1, head.id);
		i = next - 1;
		out.push({ event, watermarkId: (messages[i] as DiscordMessageEvent).id });
	}
	const held = closesWithPeer && hold && messages.length === PAGE_LIMIT ? out.pop() : undefined;
	return { batches: out, held };
}

/** What `notePeerSeen` reads of the adapter. */
export interface PeerSeenDeps {
	core: CoreSink;
	log: Logger;
	logChannel: string | undefined;
	place(event: DiscordMessageEvent): Promise<{ conversationId: string; threadId: string | undefined }>;
}

/**
 * A peer post that does not mention this bot is never taken, but it still answers this bot's calls to that peer in its
 * thread (`onPeerSeen`), outside the #log channel. A failed channel lookup is logged and the post dropped as before.
 */
export async function notePeerSeen(deps: PeerSeenDeps, event: DiscordMessageEvent, peerUserId: string): Promise<void> {
	const onPeerSeen = deps.core.onPeerSeen;
	if (onPeerSeen === undefined) return;
	let place: { conversationId: string; threadId: string | undefined };
	try {
		place = await deps.place(event);
	} catch (err) {
		deps.log.warn("peer_seen_lookup_failed", { channel: event.channel_id, id: event.id, error: errorText(err) });
		return;
	}
	if (place.conversationId === deps.logChannel) return;
	const threadRef = threadRefOf(place.conversationId, place.threadId ?? event.id);
	onPeerSeen({ threadRef, peerUserId, at: snowflakeTime(event.id) });
}
