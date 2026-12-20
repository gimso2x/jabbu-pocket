// A delivery body as Discord messages: GFM tables rendered as stacked Markdown for mobile readability and split into
// parts of at most 2000 characters with code fences closed in each part and surrogate pairs kept whole.
import { chunkText, cutCodePointSafe, inlineSpans, REDELIVERED_PREFIX } from "../channel/text";
import { renderStackedTables } from "./table";
import { MESSAGE_CONTENT_LIMIT } from "./transport";

/**
 * Room kept in every part for the footer suffix (`\n_…_`) on the last part: `formatFooter` is an elapsed time and a
 * tool count (`✅ 00:42 · 도구 6회`, ~20 chars), so 64 covers any footer it can produce in practice, with room for a
 * multi-hour turn. The redelivered mark (`(중복 가능: 재전송)\n`, 13 chars) is reserved the same way below.
 */
const FOOTER_RESERVE = 64;

/**
 * The body budget every Discord part is chunked at, whatever the redelivery mark and footer of this render are. A
 * resume re-renders the body, and `sentParts` is an index into the first send's parts — so the chunking must not
 * depend on this render's mark or footer: after a restart the status is gone (no footer at all) while the resume
 * carries the redelivered mark, and a per-render limit would move every boundary, silently losing the slice between
 * the old and the new cut or posting it twice (round 14 F1). The reserve keeps every assembled part within the
 * 2000-character limit: first part ≤ 13 + limit, last part ≤ limit + 64, a single part ≤ 13 + limit + 64 = 2000.
 */
export const DISCORD_PART_LIMIT = MESSAGE_CONTENT_LIMIT - (REDELIVERED_PREFIX.length + 1) - FOOTER_RESERVE;

/**
 * One delivery body as Discord messages: GFM tables rendered as stacked Markdown for mobile readability and split into
 * parts of at most 2000 characters with code fences closed in each part and surrogate pairs kept whole. The body is
 * chunked at {@link DISCORD_PART_LIMIT}, never at this render's own mark/footer budget, so a resume re-renders the
 * same chunks the first send did.
 */
export function renderDiscordParts(body: string, redelivered: boolean, footer?: string): string[] {
	const prefix = redelivered ? `${REDELIVERED_PREFIX}\n` : "";
	const suffix = footer === undefined ? "" : `\n_${footer}_`;
	const parts = chunkPlain(body, DISCORD_PART_LIMIT);
	return parts.map((part, i) => `${i === 0 ? prefix : ""}${part}${i === parts.length - 1 ? suffix : ""}`);
}

/**
 * Appends the Tern deep link to the last part only when the combined content stays within Discord's limit: an `https://`
 * relay link as a clickable `[Tern에서 열기](<url>)` footer line, a raw `tern://omp` link in inline code.
 */
export function withTernLink(content: string, ternLink: string | undefined): string {
	if (ternLink === undefined || ternLink === "") return content;
	const suffixed = ternLink.startsWith("https://")
		? `${content}\n-# [Tern에서 열기](<${ternLink}>)`
		: `${content}\n-# \`${ternLink}\``;
	return suffixed.length <= MESSAGE_CONTENT_LIMIT ? suffixed : content;
}

/** Plain text in parts of at most `limit`: stacked tables kept whole when they fit, fences closed in each part. */
export function chunkPlain(body: string, limit: number): string[] {
	const { text, spans } = renderStackedTables(body);
	// A stacked table longer than one message splits on `\n\n` row boundaries; inline spans inside it stay whole.
	const whole = [...spans, ...inlineSpans(text)].filter(([start, end]) => end - start <= limit);
	return chunkText(text, limit, whole);
}

/**
 * `text` cut to `limit` with a trailing `…` when longer, never landing inside a markdown link, code span, emphasis
 * run, spoiler or timestamp: a cut inside one moves back to the span's start, so the construct is dropped whole. A
 * span opening the text keeps the plain cut (an empty content would be worse than a broken span).
 */
export function cutSpanMarked(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const cut = cutCodePointSafe(text, limit - 1);
	const span = inlineSpans(text).find(([start, end]) => start < cut.length && cut.length < end);
	if (span === undefined || span[0] === 0) return `${cut}…`;
	return `${cutCodePointSafe(text, span[0])}…`;
}

/** One quoted item's cap, and the cap on all quoted items together (reply-context scale). */
const QUOTED_ITEM_MAX = 500;
const QUOTED_TOTAL_MAX = 2000;

/**
 * Quoted Discord material, capped per item and in total: a peer embed or a forwarded message cannot flood the model
 * with unbounded text. Empty items drop out; the cap applies before fencing, so the other `wrapQuoted` callers
 * (board, monitor payload, thread context) are untouched.
 */
export function capQuoted(quoted: readonly string[]): string[] {
	const kept: string[] = [];
	let used = 0;
	for (const item of quoted) {
		if (used >= QUOTED_TOTAL_MAX) break;
		const cut = cutCodePointSafe(item, Math.min(QUOTED_ITEM_MAX, QUOTED_TOTAL_MAX - used));
		if (cut.trim() === "") continue;
		kept.push(cut);
		used += cut.length;
	}
	return kept;
}
