/**
 * Decides whether a URL's trailing `*`/`~` is a span closer: the same character right before the URL, or an odd number
 * of unmatched such openers earlier in `src`. An escaped literal (`\*`, `\~`) is never an opener or a closer. The count
 * grows with ever-larger offsets of one string (a new `src` restarts it): each character is visited once, so a run of
 * checks costs O(n) in total, not O(n) per URL.
 */
export function closerCheck(): (src: string, offset: number, char: "*" | "~") => boolean {
	let last = "";
	let counted = 0;
	let slashes = 0;
	let escaped = false;
	const seen = { "*": 0, "~": 0 };
	return (src, offset, char) => {
		if (src !== last || offset < counted) {
			last = src;
			counted = 0;
			slashes = 0;
			escaped = false;
			seen["*"] = 0;
			seen["~"] = 0;
		}
		for (; counted < offset; counted++) {
			const c = src[counted];
			if (c === "\\") {
				slashes += 1;
				continue;
			}
			// `escaped` describes the character just counted, so after the loop it still describes `src[offset - 1]`.
			escaped = (c === "*" || c === "~") && slashes % 2 === 1;
			if (!escaped && (c === "*" || c === "~")) seen[c] += 1;
			slashes = 0;
		}
		return (src[offset - 1] === char && !escaped) || seen[char] % 2 === 1;
	};
}
