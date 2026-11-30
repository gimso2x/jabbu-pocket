import { expect, test } from "bun:test";
import { prevGraphemeBoundary } from "../src/channel/grapheme";
import { chunkText } from "../src/channel/text";

// The unbounded reference: segment the whole text, keep the last grapheme start at or before the index.
const reference = (text: string, index: number): number => {
	let boundary = 0;
	for (const segment of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
		if (segment.index > index) break;
		boundary = segment.index;
	}
	return boundary;
};

const SAMPLES = [
	"abc",
	"한국어 e\u0301 👨‍👩‍👧 🇰🇷🇺🇸 👍🏽 1\ufe0f\u20e3",
	`a${"\u0301".repeat(60)}b`,
	"\u200d".repeat(30),
	`${"👨‍👩‍👧".repeat(20)}x`,
	"🇰🇷".repeat(9),
	"line\r\nbreak",
];

test("prevGraphemeBoundary matches the unbounded segmentation at every index", () => {
	for (const text of SAMPLES) {
		for (let index = -1; index <= text.length + 2; index++) {
			expect(prevGraphemeBoundary(text, index)).toBe(reference(text, index));
		}
	}
});

test("a cluster longer than the lookahead still cuts at its start", () => {
	const text = `ab${"\u0301".repeat(200)}cd`;
	expect(prevGraphemeBoundary(text, 100)).toBe(1);
	expect(prevGraphemeBoundary(text, 201)).toBe(1);
	expect(prevGraphemeBoundary(text, 202)).toBe(202);
});

test("chunkText never cuts a grapheme inside a long text", () => {
	const text = "가나다 👨‍👩‍👧 e\u0301 word\n".repeat(2000);
	const chunks = chunkText(text, 500);
	expect(chunks.length).toBeGreaterThan(10);
	const bounds = new Set<number>([text.length]);
	for (const segment of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text))
		bounds.add(segment.index);
	let pos = 0;
	for (const chunk of chunks) {
		const at = text.indexOf(chunk, pos);
		expect(at).toBeGreaterThanOrEqual(0);
		pos = at + chunk.length;
		expect(bounds.has(pos) || /^\s*$/.test(text.slice(pos))).toBe(true);
	}
});

test("chunkText segments a window near each cut, not the rest of the text", () => {
	const text = "word ".repeat(40_000);
	const original = Intl.Segmenter.prototype.segment;
	let longest = 0;
	Intl.Segmenter.prototype.segment = function (this: Intl.Segmenter, input: string) {
		longest = Math.max(longest, input.length);
		return original.call(this, input);
	};
	try {
		expect(chunkText(text, 500).length).toBeGreaterThan(100);
	} finally {
		Intl.Segmenter.prototype.segment = original;
	}
	expect(longest).toBeLessThanOrEqual(500 + 16);
});
