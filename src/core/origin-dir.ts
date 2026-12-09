import { createHash } from "node:crypto";

/** Linux NAME_MAX: one path component may be at most 255 bytes. */
const NAME_MAX = 255;
/** Room kept for the encoded key prefix when it must be shortened; the rest is `~` and the hash. */
const PREFIX_MAX = 200;

/**
 * The per-origin directory name: the URL-encoded origin key, unchanged while it fits one path component.
 * A longer key (a Hangul lane title encodes to 9 bytes a letter) keeps its encoded head, cut on a whole
 * letter so it still decodes, plus `~` and a hash of the full key — stable per key, so existing dirs keep their name.
 */
export function originDirName(originKey: string): string {
	const encoded = encodeURIComponent(originKey);
	if (encoded.length <= NAME_MAX) return encoded;
	let head = "";
	for (const letter of originKey) {
		const next = encodeURIComponent(letter);
		if (head.length + next.length > PREFIX_MAX) break;
		head += next;
	}
	return `${head}~${createHash("sha256").update(originKey).digest("hex").slice(0, 16)}`;
}
