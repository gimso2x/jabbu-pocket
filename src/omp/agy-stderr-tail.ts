/** The last `limit` UTF-16 units of `text`; a cut through a surrogate pair drops the orphaned low half at the edge. */
export const keepTail = (text: string, limit: number): string => text.slice(-limit).replace(/^[\uDC00-\uDFFF]/, "");

/**
 * Keeps `owner.stderr` as the rolling tail of a child's stderr: a multibyte character split across chunks decodes
 * whole, a sequence still incomplete at EOF becomes U+FFFD (as one-shot decoding would), and the window never
 * starts mid-pair.
 */
export async function readTail(
	stream: AsyncIterable<Uint8Array>,
	owner: { stderr: string },
	limit: number,
): Promise<void> {
	const decoder = new TextDecoder();
	for await (const chunk of stream)
		owner.stderr = keepTail(owner.stderr + decoder.decode(chunk, { stream: true }), limit);
	owner.stderr = keepTail(owner.stderr + decoder.decode(), limit);
}
