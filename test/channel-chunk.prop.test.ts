import { describe, test } from "bun:test";
import * as fc from "fast-check";
import { CHUNK_LIMIT, chunkText, FENCE_RESERVE, inlineSpans } from "../src/channel/text";
import { assertProp } from "./helpers/prop";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const word = fc.stringMatching(/^[a-z가-힣]{1,12}$/);
const zwjEmoji = fc.constantFrom("👨‍👩‍👧‍👦", "🏳️‍🌈", "👩🏽‍💻", "🇰🇷", "🧑‍🤝‍🧑");
const combining = fc
	.tuple(
		fc.constantFrom("e", "a", "ก", "ᄀ"),
		fc.array(fc.constantFrom("\u0301", "\u0308", "\u0323", "\u0e49"), { minLength: 1, maxLength: 4 }),
	)
	.map(([base, marks]) => base + marks.join(""));
const url = fc.stringMatching(/^https:\/\/[a-z]{2,8}\.com\/[a-z0-9/]{0,20}$/);
const mdLink = fc.tuple(word, url).map(([label, href]) => `[${label}](${href})`);
const codeSpan = word.map((w) => `\`${w}\``);
const mention = fc.stringMatching(/^[0-9]{5,18}$/).map((id) => `<@${id}>`);
const space = fc.constantFrom(" ", " ", "\n", "\n\n");

const mixedText = fc
	.array(fc.oneof(word, word, zwjEmoji, combining, url, mdLink, codeSpan, mention, space, space), {
		minLength: 1,
		maxLength: 120,
	})
	.map((parts) => parts.join(""));
const limitArb = fc.integer({ min: 40, max: 200 });

/** The spans `chunkPlain` hands to `chunkText`: only those that can fit in one chunk are kept whole. */
const wholeSpans = (text: string, limit: number): Array<readonly [number, number]> =>
	inlineSpans(text).filter(([start, end]) => end - start <= limit);

/** Offsets in `text` where each kept chunk ends, found by walking the chunks over the text (the cut drops only whitespace). */
function chunkEnds(text: string, chunks: readonly string[]): number[] | undefined {
	const ends: number[] = [];
	let at = 0;
	for (const chunk of chunks) {
		while (/\s/.test(text[at] ?? "") && !text.startsWith(chunk, at)) at += 1;
		if (!text.startsWith(chunk, at)) return undefined;
		at += chunk.length;
		ends.push(at);
	}
	return ends;
}

describe("chunkText properties (no code fences in the text)", () => {
	test("the chunks rebuild the text up to dropped whitespace, and none is over the limit", () => {
		assertProp(
			fc.property(mixedText, limitArb, (text, limit) => {
				const chunks = chunkText(text, limit, wholeSpans(text, limit));
				const strip = (s: string): string => s.replace(/\s+/g, "");
				if (strip(chunks.join("")) !== strip(text)) throw new Error(`content changed: ${JSON.stringify(chunks)}`);
				for (const chunk of chunks) if (chunk.length > limit) throw new Error(`chunk of ${chunk.length} > ${limit}`);
			}),
		);
	});

	test("no cut lands inside a grapheme cluster", () => {
		assertProp(
			fc.property(mixedText, limitArb, (text, limit) => {
				const chunks = chunkText(text, limit, wholeSpans(text, limit));
				const ends = chunkEnds(text, chunks);
				if (ends === undefined) throw new Error(`chunks are not a prefix walk of the text: ${JSON.stringify(chunks)}`);
				const boundaries = new Set([...segmenter.segment(text)].map((s) => s.index));
				boundaries.add(text.length);
				for (const end of ends) if (!boundaries.has(end)) throw new Error(`cut at ${end} splits a grapheme`);
			}),
		);
	});

	test("a link, URL or code span that fits in a chunk is never cut", () => {
		assertProp(
			fc.property(mixedText, limitArb, (text, limit) => {
				const chunks = chunkText(text, limit, wholeSpans(text, limit));
				const ends = chunkEnds(text, chunks);
				if (ends === undefined) throw new Error("chunks are not a prefix walk of the text");
				for (const [start, end] of wholeSpans(text, limit - FENCE_RESERVE)) {
					for (const cut of ends)
						if (start < cut && cut < end) throw new Error(`cut ${cut} inside span [${start}, ${end})`);
				}
			}),
		);
	});

	// Mentions are not keep-whole spans: they survive because a cut prefers whitespace in the chunk's second half. With
	// words and mentions of at most 22 characters that holds from a limit of 100 up.
	test("a mention token is never cut between short words", () => {
		const words = fc.array(fc.oneof(word, mention), { minLength: 2, maxLength: 80 }).map((w) => w.join(" "));
		assertProp(
			fc.property(words, fc.integer({ min: 100, max: CHUNK_LIMIT }), (text, limit) => {
				const chunks = chunkText(text, limit);
				const mentions = text.match(/<@\d+>/g) ?? [];
				const seen = chunks.join(" ").match(/<@\d+>/g) ?? [];
				if (seen.length !== mentions.length)
					throw new Error(`mentions ${mentions.length} -> ${seen.length}: ${JSON.stringify(chunks)}`);
			}),
		);
	});
});
