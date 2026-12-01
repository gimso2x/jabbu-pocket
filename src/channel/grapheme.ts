// Grapheme-aware cuts: a code point is not a grapheme — a ZWJ emoji sequence or a base character plus combining
// marks is one visible unit, so a cut inside one renders as broken pieces.

/** Characters past `index` that the segmenter sees: enough to tell whether `index` starts a grapheme. */
const LOOKAHEAD = 16;

/**
 * The last grapheme boundary at or before `index` in `text` (0 when the first grapheme starts at or after it).
 * Only `text` up to `index + LOOKAHEAD` is segmented: the cost follows the cut, not the length of `text`, so
 * cutting a long text into many chunks stays linear.
 */
export function prevGraphemeBoundary(text: string, index: number): number {
	let boundary = 0;
	for (const segment of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(
		text.slice(0, index + LOOKAHEAD),
	)) {
		if (segment.index > index) break;
		boundary = segment.index;
	}
	return boundary;
}
