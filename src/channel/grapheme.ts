// Grapheme-aware cuts: a code point is not a grapheme — a ZWJ emoji sequence or a base character plus combining
// marks is one visible unit, so a cut inside one renders as broken pieces.

/** The last grapheme boundary at or before `index` in `text` (0 when the first grapheme starts at or after it). */
export function prevGraphemeBoundary(text: string, index: number): number {
	let boundary = 0;
	for (const segment of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
		if (segment.index > index) break;
		boundary = segment.index;
	}
	return boundary;
}
