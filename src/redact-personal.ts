export const PERSONAL_MASK = "[PII]";

// Personal data shapes other than e-mail, matched only when no digit touches them (timestamps, snowflakes and hashes keep their digit runs).
const NUMBER_PATTERN = new RegExp(
	[
		String.raw`(?<!\d)\d{6}-[1-4]\d{6}(?!\d)`,
		String.raw`(?<!\d)01[016789][- ]?\d{3,4}[- ]?\d{4}(?!\d)`,
		String.raw`(?<!\d)0[2-6]\d?[- ]\d{3,4}[- ]\d{4}(?!\d)`,
	].join("|"),
	"g",
);
// An address is `<local>@<domain>`; `@` is in neither part, so each `@` has exactly one candidate local run to its left.
const DOMAIN_PATTERN = /[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/y;
const isLocalChar = (code: number): boolean =>
	(code >= 48 && code <= 57) ||
	(code >= 65 && code <= 90) ||
	(code >= 97 && code <= 122) ||
	code === 46 ||
	code === 95 ||
	code === 37 ||
	code === 43 ||
	code === 45;

interface Span {
	start: number;
	end: number;
}

/**
 * E-mail addresses, Korean mobile and landline numbers and resident registration numbers as `[PII]`. A separate step
 * after `redact` (which stays secrets-only, so delivery output is unchanged) and before any cut.
 *
 * The matches are those of one global alternation (address first, then the number shapes; leftmost, then first
 * alternative), found in one linear pass: a regex with the local part as a leading run retries that run from every
 * position, which is quadratic on a long run with no `@` after it.
 */
export function maskPersonal(text: string): string {
	let out = "";
	let copied = 0;
	let pos = 0;
	let atFrom = 0; // every `@` before this is judged
	let number: Span | null | undefined;
	let address: Span | null | undefined;
	const nextAddress = (): Span | null => {
		for (;;) {
			const at = text.indexOf("@", Math.max(atFrom, pos));
			if (at < 0) return null;
			let start = at;
			while (start > pos && isLocalChar(text.charCodeAt(start - 1))) start--;
			if (start < at) {
				DOMAIN_PATTERN.lastIndex = at + 1;
				const domain = DOMAIN_PATTERN.exec(text);
				if (domain !== null) return { start, end: at + 1 + domain[0].length };
			}
			atFrom = at + 1;
		}
	};
	for (;;) {
		if (number === undefined || (number !== null && number.start < pos)) {
			NUMBER_PATTERN.lastIndex = pos;
			const m = NUMBER_PATTERN.exec(text);
			number = m === null ? null : { start: m.index, end: m.index + m[0].length };
		}
		if (address === undefined || (address !== null && address.start < pos)) address = nextAddress();
		const hit = address !== null && (number === null || address.start <= number.start) ? address : number;
		if (hit === null) break;
		out += text.slice(copied, hit.start) + PERSONAL_MASK;
		copied = pos = hit.end;
	}
	return copied === 0 ? text : out + text.slice(copied);
}
