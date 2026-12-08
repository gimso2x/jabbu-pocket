/**
 * Decides whether a URL's trailing `*`/`~` is a span closer: the same character right before the URL, or an odd number
 * of unmatched such openers earlier in `src`. The count grows with ever-larger offsets of one string (a new `src`
 * restarts it): each character is visited once, so a run of checks costs O(n) in total, not O(n) per URL.
 */
export function closerCheck(): (src: string, offset: number, char: "*" | "~") => boolean {
	let last = "";
	let counted = 0;
	const seen = { "*": 0, "~": 0 };
	return (src, offset, char) => {
		if (src !== last || offset < counted) {
			last = src;
			counted = 0;
			seen["*"] = 0;
			seen["~"] = 0;
		}
		for (; counted < offset; counted++) {
			const c = src[counted];
			if (c === "*" || c === "~") seen[c] += 1;
		}
		return src[offset - 1] === char || seen[char] % 2 === 1;
	};
}
