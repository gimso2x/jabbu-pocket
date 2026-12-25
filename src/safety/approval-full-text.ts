// What an approval card cannot show: cut marks, and the full text posted ahead of a card that lost something.
import { DiscordRateLimitedError } from "../channel/discord-errors";
import type { ChannelPort, MessageRef, OutboundMessage, PostTarget } from "../channel/port";
import { chunkText, cutCodePointSafe } from "../channel/text";
import { type ApprovalDetail, DETAIL_SECTIONS } from "./choice-types";

/** Discord's 2000-character message limit less the header line of a part. */
const PART_LIMIT = 1950;
/** Discord's embed limits, repeated because this layer cannot import the Discord adapter's. */
const EMBED_BODY_LIMIT = 4096;
const EMBED_TOTAL_LIMIT = 6000;
/** Room for the grey line under the card (deadline, mirror link or result with a reply) and for the title. */
const NOTE_ROOM = 600;
const TITLE_ROOM = 20;

/** One message waits out rate limits for at most this long; five quick posts already spend a channel's bucket. */
const RATE_LIMIT_WAIT_MAX_MS = 30_000;
const RATE_LIMIT_WAIT_MIN_MS = 100;

export type Pause = (ms: number) => Promise<void>;

export const OVERFLOW_NOTICE = "⚠️ 카드에 다 안 들어갈 수 있습니다. 위의 승인 요청 전문을 확인하세요";

/** `text` within `limit`, ending in `… (+N자 생략)` when cut; N counts the characters left out. */
export function cutCounted(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const mark = (omitted: number) => `… (+${omitted}자 생략)`;
	// The whole length bounds the digits of the count, so the mark always fits.
	const kept = cutCodePointSafe(text, limit - mark(text.length).length);
	return `${kept}${mark([...text.slice(kept.length)].length)}`;
}

/** Upper bound of the length after the Markdown conversion: it doubles `*`/`~` pairs and adds one per `<url|label>`. */
const convertedBound = (text: string): number => text.length + (text.match(/[*~|]/g)?.length ?? 0);

/** True when the embed could cut the body or drop a field although every section is within its own limit. */
export function mayOverflowCard(body: string, fields: ReadonlyArray<{ label: string; value: string }>): boolean {
	const description = convertedBound(body) + NOTE_ROOM;
	const total = fields.reduce((sum, f) => sum + f.label.length + convertedBound(f.value), TITLE_ROOM + description);
	return description > EMBED_BODY_LIMIT || total > EMBED_TOTAL_LIMIT;
}

/**
 * The redacted request as messages of one code block each, so nothing in it pings or is rewritten as Markdown. Runs of
 * backticks are split with a zero-width space so they cannot close the block.
 */
export function fullTextParts(summary: string, sections: ApprovalDetail): string[] {
	const blocks = [`[요약]\n${summary}`];
	for (const { key, label } of DETAIL_SECTIONS) {
		const value = sections[key];
		if (value !== undefined) blocks.push(`[${label}]\n${value}`);
	}
	const fenced = `\`\`\`\n${blocks.join("\n\n").replace(/`(?=``)/g, "`\u200b")}\n\`\`\``;
	const chunks = chunkText(fenced, PART_LIMIT);
	return chunks.map((chunk, i) => `승인 요청 전문 ${i + 1}/${chunks.length}\n${chunk}`);
}

/** Posts one message, waiting out rate limits (a limited post was never sent, so nothing appears twice). */
export async function postPatiently(
	port: ChannelPort,
	target: PostTarget,
	message: OutboundMessage,
	pause: Pause,
): Promise<MessageRef> {
	for (let waited = 0; ; ) {
		try {
			return await port.post(target, message);
		} catch (error) {
			if (!(error instanceof DiscordRateLimitedError)) throw error;
			const wait = Math.max(error.retryAfterMs, RATE_LIMIT_WAIT_MIN_MS);
			waited += wait;
			if (waited > RATE_LIMIT_WAIT_MAX_MS) throw error;
			await pause(wait);
		}
	}
}

/** Posts the parts in order; the first failure throws. */
export async function postFullText(
	port: ChannelPort,
	target: PostTarget,
	parts: readonly string[],
	pause: Pause,
): Promise<void> {
	for (const text of parts) await postPatiently(port, target, { text }, pause);
}
