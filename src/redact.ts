// Secret masking (byte budgets apply AFTER masking, since redaction can grow strings).
import { maskHarAuthorization } from "./redact-har";
import { maskHomePath } from "./redact-home";

export const REDACTED = "[REDACTED]";

/**
 * Discord bot token: base64url user id (23–28) . timestamp (6–7) . HMAC (27+). It must start at a base64url edge, so a
 * dotted name or the tail of a longer segment (a JWT header) never matches.
 */
const DISCORD_TOKEN_SHAPE = "(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{23,28}\\.[A-Za-z0-9_-]{6,7}\\.[A-Za-z0-9_-]{27,}";

/** Google OAuth access token: `ya29.` plus the opaque body (the agy CLI's Google login). */
const GOOGLE_OAUTH_TOKEN_SHAPE = "(?<![A-Za-z0-9_-])ya29\\.[A-Za-z0-9_-]{20,}";

/** Entra (Azure AD) client secret: 3 chars, a digit, `Q~`, then 31–34 chars. */
const ENTRA_SECRET_SHAPE = "(?<![A-Za-z0-9_~.-])[A-Za-z0-9_~.]{3}[0-9]Q~[A-Za-z0-9_~.-]{31,34}";

/** A PEM private key (`RSA`, `EC`, `OPENSSH`, `ENCRYPTED`, bare), BEGIN through END; the body stops at a next BEGIN, so repeated markers stay linear. A BEGIN with base64 lines but no END (a key cut off by a log cap or a paste) masks the same way, stopping at the first non-base64 line. */
const PEM_PRIVATE_KEY_SHAPE =
	"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----(?:(?!-----BEGIN )[\\s\\S])*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----(?:\\r?\\n[A-Za-z0-9+/]{16,}={0,2})+";

/**
 * Cloud and forge keys: AWS key id (`AKIA`, temporary `ASIA`), Google API key, GitLab `glpat-`, npm `npm_` (GitHub's 2021 token format) and Stripe `sk_`/`rk_` + `live_`/`test_`, Hugging Face `hf_`, SendGrid `SG.`, Groq `gsk_`, DigitalOcean `dop_v1_`, xAI `xai-`, each at an alphanumeric edge so a longer word holding the prefix survives.
 * Grouped by that left edge so one lookbehind covers a whole group (one edge check per position instead of one per alternative): a prefix holding `_` also excludes `_` on the left, the rest keep `_` as a boundary, and inside a group the order does not matter (the prefixes are distinct).
 */
const ALNUM_EDGE_KEY_SHAPES =
	"A[KS]IA[0-9A-Z]{16}(?![A-Za-z0-9])|AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])|glpat-[A-Za-z0-9_-]{20,}|SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])|xai-[A-Za-z0-9]{20,}";
const WORD_EDGE_KEY_SHAPES =
	"npm_[A-Za-z0-9]{30,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|hf_[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|dop_v1_[0-9a-f]{32,}";
const CLOUD_KEY_SHAPES = `(?<![A-Za-z0-9])(?:${ALNUM_EDGE_KEY_SHAPES})|(?<![A-Za-z0-9_])(?:${WORD_EDGE_KEY_SHAPES})`;

/** Incoming webhook URLs, whose path is the credential: Slack (`hooks.slack.com/...`) and Discord (`discord.com/api` + `webhooks/<id>/<token>`). */
const WEBHOOK_URL_SHAPES =
	"https?://hooks\\.slack\\.com/(?:services|workflows|triggers)/[A-Za-z0-9_/-]+|https?://(?:(?:canary|ptb)\\.)?discord(?:app)?\\.com/api/(?:webhooks)/\\d+/[A-Za-z0-9_-]+";

/**
 * Slack tokens: browser cookie (`xoxd-`, URL-encoded or raw base64 body of 10+ chars, ahead of the generic branch so
 * `%+/=` never splits it), dotted rotating tokens (`xoxe.xoxp-…`), standard `xox<letter>-` tokens, and `xapp-`.
 */
const SLACK_TOKEN_SHAPES =
	"(?<![A-Za-z0-9_])xoxd-[A-Za-z0-9%+/=_-]{10,}|(?<![A-Za-z0-9_])xoxe\\.xox[a-z]-[A-Za-z0-9_-]*|xox[a-z]-[A-Za-z0-9_-]*|xapp-[A-Za-z0-9_-]*";

/**
 * xox[a-z]- (Slack bot/user/app/refresh/client/cookie tokens, including URL-encoded xoxd- and dotted xoxe.xox*-),
 * xapp-, sk-ant-, sk-, GitHub tokens
 * (ghp_/gho_/ghu_/ghs_/ghr_, fine-grained github_pat_), Discord bot tokens, Entra client secrets, cloud keys, webhook
 * URLs and PEM private key blocks as one regex source. `sk-` needs a non-alphanumeric left edge so words like
 * "task-1" or "risk-free" survive; `skRun` is the quantifier of the key body after `sk-` / `sk-ant-`, the only part
 * the upload check (`safety/host-tools.ts`) sets differently.
 */
export const secretShapes = (skRun: string): string =>
	`${PEM_PRIVATE_KEY_SHAPE}|${WEBHOOK_URL_SHAPES}|${SLACK_TOKEN_SHAPES}|(?<![A-Za-z0-9])sk-(?:ant-)?[A-Za-z0-9_-]${skRun}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|${CLOUD_KEY_SHAPES}|${DISCORD_TOKEN_SHAPE}|${ENTRA_SECRET_SHAPE}|${GOOGLE_OAUTH_TOKEN_SHAPE}`;
const SECRET_PATTERN = new RegExp(secretShapes("+"), "g");

export type Redactor = (text: string) => string;

// ---------------------------------------------------------------------------
// Known-secret value index. The daemon seeds it with the real credential values it reads at startup; every
// redact() call then masks not only secret-shaped strings but any fragment (16-char window) of an indexed value,
// in transformed form too (reversed, hex, base64) — the same two-layer design as upstream's secret guard.
// Values live only in memory here; they are never logged.
// ---------------------------------------------------------------------------

const WINDOW = 16;
const MIN_SECRET_LENGTH = 16;
/** Whitespace, quotes, separators and every invisible/format character are ignored on BOTH sides, so a secret
 * split or smudged by formatting (soft hyphens, LRM/RLM, joiners, BOM, …) still matches. NUL is ignored too: a
 * UTF-16LE file decoded as UTF-8 (or a value with NULs between its characters) still carries the secret. */
const IGNORED = /[\s\0'"`,+\\\u200b-\u200f\u2060-\u2064\ufeff\u00ad\u180e]|\u034f/gu;
const IGNORED_CHAR = /[\s\0'"`,+\\\u200b-\u200f\u2060-\u2064\ufeff\u00ad\u180e]|\u034f/;

const EPHEMERAL_SECRET_LIMIT = 256;
const secretWindows = new Set<string>();
const permanentSecretWindows = new Set<string>();
const ephemeralWindowCounts = new Map<string, number>();
const ephemeralRing: string[][] = [];
export let secretIndexGeneration = 0; // moves on every index change: `previewMemo` drops results of an older index

function normalize(text: string): string {
	return text.replace(IGNORED, "");
}

function hexEncode(text: string, upper: boolean): string {
	let out = "";
	for (const byte of new TextEncoder().encode(text)) out += byte.toString(16).padStart(2, "0");
	return upper ? out.toUpperCase() : out;
}

function base64Forms(text: string): string[] {
	const bytes = new TextEncoder().encode(text);
	const forms: string[] = [];
	// The full-value encodings (a whole-secret leak) plus per-alignment stable prefixes (a tail cut mid-value:
	// the last base64 chars depend on bytes that are not present in the fragment, so only the prefix is stable).
	const full = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")).replaceAll("=", "");
	forms.push(full, full.replaceAll("+", "-").replaceAll("/", "_"));
	for (let offset = 0; offset < 3 && offset < bytes.length; offset++) {
		let std = btoa(Array.from(bytes.slice(offset), (byte) => String.fromCharCode(byte)).join("")).replaceAll("=", "");
		if (std.length > 3) std = std.slice(0, -3);
		forms.push(std, std.replaceAll("+", "-").replaceAll("/", "_"));
	}
	return forms;
}

function htmlEntityForms(text: string): string[] {
	const base = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
	return [base.replaceAll("'", "&#39;"), base.replaceAll("'", "&#x27;"), base.replaceAll("'", "&#X27;")];
}

function urlEncodedForms(text: string): string[] {
	const std = encodeURIComponent(text);
	const strict = std.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
	const forms: string[] = [std, std.replaceAll("%20", "+"), strict, strict.replaceAll("%20", "+")];
	const lower = forms.map((f) => f.replace(/%[0-9A-Fa-f]{2}/g, (m) => m.toLowerCase()));
	return [...new Set([...forms, ...lower])];
}

function collectWindows(target: Set<string>, form: string): void {
	const normalized = normalize(form);
	for (let start = 0; start + WINDOW <= normalized.length; start++) {
		target.add(normalized.slice(start, start + WINDOW));
	}
}

function collectSecretWindows(raw: string): Set<string> | undefined {
	const value = normalize(raw);
	if (value.length < MIN_SECRET_LENGTH) return undefined;
	const windows = new Set<string>();
	// Windows come from the normalized value; byte encodings come from BOTH the raw and the normalized bytes —
	// a leaked copy is the encoding of the original bytes, which may include the ignored characters.
	for (const variant of [raw.trim(), value]) {
		collectWindows(windows, normalize(variant));
		collectWindows(windows, normalize([...variant].reverse().join("")));
		collectWindows(windows, normalize(hexEncode(variant, false)));
		collectWindows(windows, normalize(hexEncode(variant, true)));
		for (const prefix of base64Forms(variant)) collectWindows(windows, prefix);
	}
	for (const form of htmlEntityForms(raw)) collectWindows(windows, form);
	for (const form of urlEncodedForms(raw)) collectWindows(windows, form);
	return windows.size > 0 ? windows : undefined;
}

/**
 * Indexes one secret value (and its transformed forms) for fragment matching. Values shorter than
 * `MIN_SECRET_LENGTH` are ignored — they cannot fill a match window and would only invite false positives.
 * Returns false when the value was not indexed.
 */
export function indexSecretValue(raw: string): boolean {
	const windows = collectSecretWindows(raw);
	if (windows === undefined) return false;
	for (const w of windows) {
		permanentSecretWindows.add(w);
		secretWindows.add(w);
	}
	secretIndexGeneration += 1;
	return true;
}

/**
 * Indexes a short-lived secret value (such as a per-session host MCP bearer token) into the same O(1) lookup set,
 * bounded by a FIFO ring of `limit` entries. Permanent entries added via `indexSecretValue` are never evicted.
 */
export function indexEphemeralSecretValue(raw: string, limit = EPHEMERAL_SECRET_LIMIT): boolean {
	if (limit <= 0) return false;
	const windows = collectSecretWindows(raw);
	if (windows === undefined) return false;
	const list = [...windows];
	ephemeralRing.push(list);
	for (const w of list) {
		ephemeralWindowCounts.set(w, (ephemeralWindowCounts.get(w) ?? 0) + 1);
		secretWindows.add(w);
	}
	while (ephemeralRing.length > limit) {
		const evicted = ephemeralRing.shift();
		if (evicted === undefined) break;
		for (const w of evicted) {
			const next = (ephemeralWindowCounts.get(w) ?? 1) - 1;
			if (next <= 0) {
				ephemeralWindowCounts.delete(w);
				if (!permanentSecretWindows.has(w)) secretWindows.delete(w);
			} else {
				ephemeralWindowCounts.set(w, next);
			}
		}
	}
	secretIndexGeneration += 1;
	return true;
}

/** Test seam: the indexed secret windows are module-level state shared by every test, so tests drop them to start empty. */
export function clearSecretIndex(): void {
	secretWindows.clear();
	permanentSecretWindows.clear();
	ephemeralWindowCounts.clear();
	ephemeralRing.length = 0;
	secretIndexGeneration += 1;
}

/**
 * Replaces every maximal run of the text that covers a known 16-char window with `REDACTED`. Runs on the
 * normalization-projected text and maps hits back to original offsets, so formatting split secrets still match.
 */
export function maskKnownFragments(text: string): string {
	if (secretWindows.size === 0 || text.length < WINDOW) return text;
	const projected: string[] = [];
	const originalIndex: number[] = [];
	for (let i = 0; i < text.length; i++) {
		const ch = text.charAt(i);
		if (IGNORED_CHAR.test(ch)) continue;
		projected.push(ch);
		originalIndex.push(i);
	}
	const normalized = projected.join("");
	// Maximal ranges of projected indices whose 16-char windows are indexed; disjoint hits mask separately.
	let spanStart = -1;
	let spanEndProjected = -1;
	let replaced = "";
	let copiedTo = 0;
	const flush = (endProjectedExclusive: number) => {
		// Spans are only opened on confirmed hits, so both indices exist; the defaults only satisfy the checker.
		const from = originalIndex[spanStart] ?? 0;
		let to = (originalIndex[endProjectedExclusive - 1] ?? text.length - 1) + 1;
		// Base64 padding is not part of any indexed form; swallow it so `[REDACTED]=` does not hint at the tail.
		for (let pad = 0; pad < 2 && text.charAt(to) === "="; pad++) to++;
		replaced += text.slice(copiedTo, from) + REDACTED;
		copiedTo = to;
		spanStart = -1;
	};
	for (let start = 0; start + WINDOW <= normalized.length; start++) {
		if (!secretWindows.has(normalized.slice(start, start + WINDOW))) continue;
		if (spanStart >= 0 && start > spanEndProjected) flush(spanEndProjected);
		if (spanStart < 0) spanStart = start;
		spanEndProjected = start + WINDOW;
	}
	if (spanStart >= 0) flush(spanEndProjected);
	replaced += text.slice(copiedTo);
	return replaced;
}

const WHOLE_SECRET = new RegExp(`^(?:${secretShapes("+")})$`);

/**
 * A secret-shaped token wrapped onto the next line (a terminal paste): the shapes are matched again on the text
 * with line breaks taken out, and a hit that spans a break is masked as its whole original run — but only when the
 * part before the first break is not a complete shape by itself (then the next line is prose, as in `exit 1 with
 * <token>` + newline + `more`). Only line breaks are joined: joining spaces would swallow the words after a token.
 */
function maskWrappedShapes(text: string): string {
	if (!/[\r\n]/.test(text)) return text;
	const projected: string[] = [];
	const originalIndex: number[] = [];
	for (let i = 0; i < text.length; i++) {
		const ch = text.charAt(i);
		if (ch === "\r" || ch === "\n") continue;
		projected.push(ch);
		originalIndex.push(i);
	}
	let replaced = "";
	let copiedTo = 0;
	for (const match of projected.join("").matchAll(SECRET_PATTERN)) {
		const start = match.index ?? 0;
		if (match[0].length === 0) continue;
		const from = originalIndex[start] ?? 0;
		const to = (originalIndex[start + match[0].length - 1] ?? text.length - 1) + 1;
		const run = text.slice(from, to);
		const head = run.split(/[\r\n]/, 1)[0] ?? "";
		if (head === run || WHOLE_SECRET.test(head)) continue;
		replaced += text.slice(copiedTo, from) + REDACTED;
		copiedTo = to;
	}
	return replaced + text.slice(copiedTo);
}

/**
 * OAuth bearer credentials: a JWT (Entra access tokens, so also any `Authorization: Bearer eyJ…` header), and the
 * value of a credential-named field in JSON, a form body or an `Authorization` header (a `Basic` base64 user:password, or a non-JWT `Bearer` token — the scheme word goes with the value, the header name stays). Chat masking only: the upload check keeps `secretShapes`.
 */
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
/**
 * A credential-named field masks values of 8+ chars: the field name already establishes the credential. `Authorization`
 * keeps the 16-char floor: a short Basic value is the documented R15 residual. `redact-json.ts` applies the same names
 * and floors to object keys. A name with a prefix (`DB_PASSWORD`, `X-Auth-Token`) is an environment variable, a column,
 * a flag or a header: more words name a credential there, and a value that only refers to another variable stays
 * readable. A camelCase name (`dbPassword`) is mostly source code, where a bare value is an expression: it masks only
 * a quoted value or one under a quoted name.
 */
/** A scheme word in front of a credential: masked with it, not counted for the floor. */
export const CREDENTIAL_SCHEME = /^(?:Basic|Bearer)\s+/i;
/** Authorization header schemes: broader than general fields so `Token`, `Bot`, `Digest`, etc. mask cleanly. */
export const AUTH_SCHEME = /^(?:Basic|Bearer|Token|Bot|Digest|ApiKey|OAuth|Hawk|Negotiate|NTLM|AWS4-HMAC-SHA256)\s+/i;
export const CREDENTIAL_FIELDS = [
	{
		names: "(?:(?:access|refresh|id)_token|client[_-]?secret|api[_-]?key|password|passwd|secret(?:[_-]?key)?)",
		floor: 8,
		reference: false,
	},
	{
		names:
			"[a-z0-9][a-z0-9_]*[_-](?:token|cookie|client[_-]?secret|(?:api|access|private|secret)[_-]?key|password|passwd|secret)",
		floor: 8,
		reference: true,
	},
	{
		names: "[A-Za-z][A-Za-z0-9]*(?:Token|Cookie|Password|Passwd|Secret|(?:Api|Access|Private|Secret)Key)",
		floor: 8,
		reference: true,
		camel: true,
	},
	{ names: "(?:[a-z0-9_]*_)?authorization", floor: 16, reference: false, scheme: AUTH_SCHEME },
].map((field) => ({
	camel: false,
	scheme: CREDENTIAL_SCHEME,
	...field,
	flags: "camel" in field ? "" : "i",
}));
const SHELL_VARIABLE = /\$(?:[A-Z_][A-Z0-9_]*(?![A-Za-z0-9_])|\{[A-Z_][A-Z0-9_]*\})/y;
/** A longer `$(command)` counts as a value, and a value or statement is followed no further: masking stays linear. */
const COMMAND_MAX_CHARS = 500;
/** What may follow a reference without being part of the value: the end of a word, of the string around it or of a field. */
const VALUE_ENDS =
	/[;|)\]}]*(?:(?=[\s&]|$|\\+[nrt])|,(?=\s|$)|`(?=[\s.,;:!?)\]}\u0080-\uffff]|$)|(?:\\*["'][;)\]}]*)?,\s*\\*["'][\w.-]+\\*["']\s*:|(?=\\*["'][;,)\]}|&]*(?:[\s<>]|$)))/y;
/** Behind a quoted reference's closing quote also: a particle (`"$X"을`) or the next key (`"$X",page:`). */
const CLOSED_VALUE_ENDS = /[;|)\]}]*(?:(?=[\u0080-\uffff])|,\s*[\w.-]+\s*:)/y;
/** A quote with nothing glued behind it: the end of a string when one of its kind is open. */
const ENDING_QUOTE = /\\*["'](?![\w$"'`-])/y;
/** The rest of a word glued to a reference, its quoted parts included: masked with the reference. */
const GLUED =
	/(?:[^"'&\s,}]|[,}](?![\s"',}\]])|,(?=\\*["'][^,}\]:\s"'])|"(?![,}\]:\s])[^"\r\n]*"?|'(?![,}\]:\s])[^'\r\n]*'?)*/y;
/** A quote here closes: what follows it does not start a value. A letter outside ASCII is a particle (`"…"을`). */
const CLOSER_AHEAD = /(?=[\s;,.:)\]}|&+<>!?`"'\\\u0080-\uffff]|$)/y;
/** The end of a credential name and its `=` or `:` right before a quote: that quote opens the name's value. */
const NAME_BEFORE =
	/(?:password|passwd|secret|token|cookie|authorization|(?:api|access|private|secret)[_-]?key)\\*["']?\s*[:=]\s*$/i;
const FIELD_RULES = CREDENTIAL_FIELDS.map(({ names, floor, reference, camel, scheme, flags }) => ({
	// `name:` / `"name": "` / `\"name\":\"`: group 1 closes the quoted name, group 2 opens the quoted value.
	head: new RegExp(`\\b${names}(\\\\*["'])?\\s*[:=]\\s*(\\\\*["'])?`, `g${flags}`),
	bare: new RegExp(`(?:${scheme.source.slice(1)})?[^"'&\\s,}]{${floor},}`, "iy"),
	schemeAt: new RegExp(scheme.source.slice(1), "iy"),
	floor,
	reference,
	camel,
}));

/**
 * Where the value opened by `opener` (a quote behind `depth` backslashes) ends: before its closing quote, which may be
 * up to `COMMAND_MAX_CHARS` on for a value of several lines, or at the end of the line when nothing closes it. Inside a
 * string nested `depth` deep a quote of the value itself carries `2 * depth + 1` backslashes more than whole escaped
 * pairs; any other quote closes the value or a string around it.
 * `wrapped`: a `'` value inside a `"` string. The outer string doubles the backslashes but leaves `'` bare, so there
 * any backslash before a `'` makes it part of the value.
 */
function quotedValueEnd(text: string, from: number, opener: string, wrapped: boolean): number {
	const quote = opener.at(-1);
	const depth = opener.length - 1;
	const period = 2 * (depth + 1);
	let slashes = 0;
	let lineEnd: number | undefined;
	for (let i = from; i < text.length && (lineEnd === undefined || i < from + COMMAND_MAX_CHARS); i++) {
		const ch = text[i];
		if (ch === "\n" || ch === "\r") lineEnd ??= i;
		else if (ch === quote && (wrapped ? slashes === 0 : slashes % period !== period - 1))
			return i - (slashes % (depth + 1));
		slashes = ch === "\\" ? slashes + 1 : 0;
	}
	return lineEnd ?? text.length;
}

/** The strings open at a position of its line, read once from left to right (`readTo`, `skipTo` only move forward). */
class OpenQuotes {
	readonly #open = new Set<string>();
	#doubles = 0;
	#at = 0;
	constructor(readonly text: string) {}

	/** An even run of backslashes before a quote is escaped pairs: that quote is not nested. */
	#key = (quote: string, slashes: number): string => `${quote}${slashes % 2 === 0 ? 0 : slashes}`;

	has = (opener: string): boolean => this.#open.has(this.#key(opener.at(-1) ?? "", opener.length - 1));

	/** Inside a `"` string of any depth. */
	get inDouble(): boolean {
		return this.#doubles > 0;
	}

	skipTo(end: number): void {
		this.#at = Math.max(this.#at, end);
	}

	readTo(end: number): void {
		let slashes = 0;
		for (; this.#at < end; this.#at++) {
			const ch = this.text.charAt(this.#at);
			if (ch === "\n" || ch === "\r") {
				this.#open.clear();
				this.#doubles = 0;
			} else if (ch === '"' || (ch === "'" && !this.#apostrophe())) {
				const key = this.#key(ch, slashes);
				const closes = this.#open.delete(key);
				if (!closes) this.#open.add(key);
				if (ch === '"') this.#doubles += closes ? -1 : 1;
			}
			slashes = ch === "\\" ? slashes + 1 : 0;
		}
	}

	/** `it's`: between two letters a `'` is no quote. */
	#apostrophe = (): boolean => /^[a-z]'[a-z]$/i.test(this.text.slice(Math.max(0, this.#at - 1), this.#at + 2));
}

/** What follows a closing quote in a command or a call, and hardly ever starts a value: `" `, `"; `, `")`. */
const AFTER_CLOSING_QUOTE = /[;,)\]}|&]*(?:\s|$)/y;
const CONCATENATION = /\+(?=["'\w(])/y;

const matchEnd = (pattern: RegExp, text: string, from: number): number | undefined => {
	pattern.lastIndex = from;
	return pattern.test(text) ? pattern.lastIndex : undefined;
};

const closes = (text: string, at: number): boolean => matchEnd(CLOSER_AHEAD, text, at) !== undefined;

const followsName = (text: string, at: number): boolean => {
	let last = at - 1;
	while (text[last] === " " || text[last] === "\t" || text[last] === "\n") last--;
	return (text[last] === "=" || text[last] === ":") && NAME_BEFORE.test(text.slice(Math.max(0, last - 40), at));
};

/** `quotedValueEnd`, past a quote that opens the next credential's value: both values are then under one mask. */
function credentialValueEnd(text: string, from: number, opener: string, wrapped: boolean): number {
	let end = quotedValueEnd(text, from, opener, wrapped);
	let lineEnd = from;
	while (text.startsWith(opener, end) && followsName(text, end)) {
		// A quote behind a name on a later line opens that field: this value is unclosed and ends with its line.
		while (lineEnd < end && text[lineEnd] !== "\n" && text[lineEnd] !== "\r") lineEnd++;
		if (lineEnd < end) return lineEnd;
		const after = end + opener.length;
		const next = quotedValueEnd(text, after, opener, wrapped);
		if (closes(text, after) && !(text.startsWith(opener, next) && closes(text, next + opener.length))) break;
		end = next;
	}
	return end;
}

/** A quote later on this line, in closing position: what starts at `from` is a quoted value whatever stands before it. */
function closedOnLine(text: string, from: number, opener: string, wrapped: boolean): boolean {
	const end = quotedValueEnd(text, from, opener, wrapped);
	if (!text.startsWith(opener, end) || !closes(text, end + opener.length) || followsName(text, end)) return false;
	return !/[\r\n]/.test(text.slice(from, end));
}

/** `const name = …`: what stands before a declared name. */
const DECLARATION = /(?:^|[^\w$.-])(?:const|let|var)[ \t]+$/;
/** An expression of names only (`process.env.X`, `config.apiKey`, `crypto.randomUUID()`) to the end of its statement. */
const NAMED_EXPRESSION = /((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)(\(\))?[ \t]*(?:([;,])(?=\s|$)|(?=[\r\n]|$))/y;
const ENV_READ = /^(?:process|Bun|import\.meta)\.env\.\w+$/;
/** A call or a dotted name behind a property is code, not prose. */
const CODE_START = /[A-Za-z_$][\w$]*(?:\(|\.[A-Za-z_$])/y;
/** What in an expression can hold a value of its own: a string, an argument or a second operand. */
const CARRIES_VALUE = /["'`+]|\(\s*[^\s)]|\?\?|\|\|/;
const REST_OF_LINE = /[^\r\n]*/y;
/**
 * A credential field's name and `separator` where a value would be, behind a bracket, a diff mark or a `path:12:`.
 * One pattern per rule: a camel name stays case-sensitive. Gives where the first of them ends.
 */
const fieldAhead = (
	separator: (floor: number) => string,
	fields = CREDENTIAL_FIELDS,
): ((text: string, at: number) => number | undefined) => {
	const patterns = fields.map(({ names, floor, flags }) => {
		const lead = `(?:[{[(]\\s*){0,8}(?:\\\\*["'])?[^"'&\\s,}]{0,100}?`;
		return new RegExp(`${lead}\\b(?:${names})${separator(floor)}`, `y${flags}`);
	});
	return (text, at) => {
		let first: number | undefined;
		for (const pattern of patterns) {
			const end = matchEnd(pattern, text, at);
			if (end !== undefined && (first === undefined || end < first)) first = end;
		}
		return first;
	};
};
/** `password: "…"`, `dev_password: denied`: a name whose own value follows. */
const fieldWithValue = fieldAhead(() => `(?:\\\\*["'])?\\s*(?:[:=](?=\\\\*["'])|:(?=\\s+\\\\*["']?[^\\s"'&,}\\\\]))`);
/** A key on a line below, when its own rule masks its value: any with a quoted one, or a name that masks bare ones. */
const bareKeyAhead = fieldAhead(
	// (an already masked value counts, so that a second pass leaves the key as it is)
	(floor) => `\\s*[:=]\\s*(?:\\$|\\[REDACTED\\]|(?:${AUTH_SCHEME.source.slice(1)})?[^"'&\\s,}]{${floor}})`,
	CREDENTIAL_FIELDS.filter((field) => !field.camel),
);
const quotingKeyAhead = fieldAhead(() => `(?:\\\\*["'])?\\s*[:=]\\s*\\\\*["']`);
/** `"db_password":` behind the quote that the value would open. */
const quotedKeyAhead = fieldAhead(() => `\\\\*["']\\s*:`);
const QUOTE = /\\*["']/y;
const VALUE_OF_KEY = /\\*["']\s*[:=]\s*/y;
const BLANKS = /[ \t]*/y;
const bareName = (name = ""): string => name.toLowerCase().replace(/[_-]/g, "");

/** Where the statement at `from` ends (`;` or `,` before a space, or the line); past the bound, at the line's end. */
function statementEnd(text: string, from: number): number {
	let depth = 0;
	let quote = "";
	let i = from;
	for (; i < text.length && text[i] !== "\n" && text[i] !== "\r"; i++) {
		if (i - from >= COMMAND_MAX_CHARS) return matchEnd(REST_OF_LINE, text, i) ?? i;
		const ch = text.charAt(i);
		if (quote !== "") {
			if (ch === "\\") i++;
			else if (ch === quote) quote = "";
		} else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
		else if (ch === "(" || ch === "[" || ch === "{") depth++;
		else if (ch === ")" || ch === "]" || ch === "}") depth--;
		else if (depth <= 0 && (ch === ";" || ch === ",") && /^\s?$/.test(text.charAt(i + 1))) break;
	}
	return i;
}

/**
 * The unquoted value of `const name = …` or of a line's own `name: …` property is source code. `true`: an expression
 * that holds no value, shown as it is. A number: where a statement carrying more ends, masked whole. Else undefined.
 */
function codeValue(text: string, head: RegExpExecArray, from: number): true | number | undefined {
	const declared = head[0].includes("=") && DECLARATION.test(text.slice(Math.max(0, head.index - 16), head.index));
	let before = head.index - 1;
	while (text[before] === " " || text[before] === "\t") before--;
	const property = !declared && head[0].includes(":") && (before < 0 || text[before] === "\n");
	if (!declared && !property) return undefined;
	NAMED_EXPRESSION.lastIndex = from;
	const [, path, call, terminator] = NAMED_EXPRESSION.exec(text) ?? [];
	if (path !== undefined && (declared || terminator !== ";")) {
		const repeatsName =
			path.includes(".") && bareName(path.slice(path.lastIndexOf(".") + 1)) === bareName(/^[\w-]+/.exec(head[0])?.[0]);
		if (call === undefined ? ENV_READ.test(path) || repeatsName : declared) return true;
	}
	if (!declared && matchEnd(CODE_START, text, from) === undefined) return undefined;
	const end = statementEnd(text, from);
	if (end - from < COMMAND_MAX_CHARS && !CARRIES_VALUE.test(text.slice(from, end))) return undefined;
	return text[end] === ";" ? end + 1 : end;
}

/** Where a shell reference at `from` ends (`$NAME`, `${NAME}`, a one-line `$(command)`); it holds no secret itself. */
function shellReferenceEnd(text: string, from: number): number | undefined {
	if (!text.startsWith("$(", from)) return matchEnd(SHELL_VARIABLE, text, from);
	let depth = 0;
	for (let i = from + 1; i < Math.min(text.length, from + COMMAND_MAX_CHARS); i++) {
		const ch = text[i];
		if (ch === "\n" || ch === "\r") return undefined;
		if (ch === "(") depth++;
		else if (ch === ")" && --depth === 0) return i + 1;
	}
	return undefined;
}

/** The whole value is one shell reference. */
export const isShellReference = (value: string): boolean => shellReferenceEnd(value, 0) === value.length;

/** Masks each credential-named field's value: a quoted one up to its closing quote, a bare one up to a delimiter. */
function maskCredentialFields(
	text: string,
	{ head, bare, schemeAt, floor, reference, camel }: (typeof FIELD_RULES)[number],
): string {
	let masked = "";
	let copiedTo = 0;
	const quotes = new OpenQuotes(text);
	head.lastIndex = 0;
	for (let match = head.exec(text); match !== null; match = head.exec(text)) {
		const from = head.lastIndex;
		const [, nameQuote, opener] = match;
		quotes.readTo(match.index);
		const closesString = (at: number): boolean => {
			const quoteEnd = matchEnd(ENDING_QUOTE, text, at);
			return quoteEnd !== undefined && quotes.has(text.slice(at, quoteEnd));
		};
		// `rg 'password="' src`: the string around the name ends right behind the quote, which opens nothing.
		const emptied = opener !== undefined && nameQuote === undefined && text[from] !== opener.at(-1);
		if (emptied && closesString(from) && matchEnd(AFTER_CLOSING_QUOTE, text, from + 1) !== undefined) continue;
		// A field on the line below is a key, not this name's value: the search goes on to it.
		if (/[\r\n]/.test(match[0])) {
			const key =
				opener === undefined ? (bareKeyAhead(text, from) ?? quotingKeyAhead(text, from)) : quotedKeyAhead(text, from);
			if (key !== undefined) continue;
		}
		const inner = opener === undefined ? fieldWithValue(text, from) : undefined;
		const wrapped = opener === "'" && quotes.inDouble;
		let opensValue = opener !== undefined && nameQuote !== undefined;
		if (opener !== undefined && !opensValue) {
			// `"Enter password: " && …`: the quote closes the string the name is in, so it opens no value. With only
			// one of the two signs (an open string, a closer right behind), a later closing quote decides.
			const fresh = !quotes.has(opener);
			// `url+"?token="+x`: behind an open string a `+` joins it to the next operand.
			const starts =
				matchEnd(AFTER_CLOSING_QUOTE, text, from) === undefined &&
				(fresh || matchEnd(CONCATENATION, text, from) === undefined);
			opensValue = (fresh && starts) || ((fresh || starts) && closedOnLine(text, from, opener, wrapped));
		}
		if (camel && !opensValue && nameQuote === undefined) continue;
		const referenceEnd = shellReferenceEnd(text, from);
		let end = from;
		if (opensValue && opener !== undefined) {
			const value = matchEnd(schemeAt, text, from) ?? from;
			if (referenceEnd !== undefined && text.startsWith(opener, referenceEnd)) {
				const closed = referenceEnd + opener.length;
				const whole =
					matchEnd(VALUE_ENDS, text, closed) !== undefined ||
					matchEnd(CLOSED_VALUE_ENDS, text, closed) !== undefined ||
					closesString(closed);
				if (whole && reference) continue;
				end = whole ? referenceEnd : (matchEnd(GLUED, text, closed) ?? closed);
			} else end = credentialValueEnd(text, (reference ? referenceEnd : undefined) ?? value, opener, wrapped);
			if (end - value < floor) continue;
		} else if (inner !== undefined) {
			// `password=dev_password: denied`: the word may be the value or name the one behind it, so both are masked.
			// A quote there that ends the string around them leaves the word alone.
			const behind = matchEnd(BLANKS, text, inner) ?? inner;
			const quoted = matchEnd(QUOTE, text, behind);
			if (quoted !== undefined && !closesString(behind)) {
				end = quotedValueEnd(text, quoted, text.slice(behind, quoted), false);
				// `apiToken="password": …`: the quoted word is a key itself.
				const value = matchEnd(VALUE_OF_KEY, text, end);
				if (value !== undefined) end = matchEnd(bare, text, value) ?? end;
			} else end = matchEnd(bare, text, quoted === undefined ? behind : from) ?? matchEnd(bare, text, from) ?? from;
			if (end - from < floor) continue;
		} else {
			const isCode = opener === undefined && nameQuote === undefined && !(reference && referenceEnd !== undefined);
			const code = isCode ? codeValue(text, match, from) : undefined;
			if (code === true) continue;
			if (code !== undefined) end = code;
			else if (referenceEnd === undefined) end = matchEnd(bare, text, from) ?? from;
			else if (matchEnd(VALUE_ENDS, text, referenceEnd) === undefined && !closesString(referenceEnd))
				end = matchEnd(GLUED, text, referenceEnd) ?? referenceEnd;
			else if (reference) continue;
			else end = matchEnd(bare, text, from) ?? from;
			if (end === from || ((code !== undefined || referenceEnd !== undefined) && end - from < floor)) continue;
		}
		masked += text.slice(copiedTo, from) + REDACTED;
		copiedTo = end;
		head.lastIndex = end;
		quotes.readTo(from);
		quotes.skipTo(end);
	}
	return masked + text.slice(copiedTo);
}

/**
 * A password in a URL's userinfo (`https://user:pass@host`: only the password is masked, up to the last `@` of the
 * authority; the user name may be empty, as in `redis://:pass@host`) and the value of a signing/credential query
 * parameter (`X-Amz-Signature=`, `sig=`, `token=`, `api_key=`, …): the rest of the link stays readable. Chat masking
 * only: the upload check keeps `secretShapes`.
 */
const URL_USERINFO_PATTERN = /(?<![A-Za-z0-9+.-])([A-Za-z0-9+.-]+:\/\/[^\s/:@?#]*:)[^\s/?#]+(?=@)/g;
const URL_SIGNED_QUERY_PATTERN =
	/([?&](?:X-Amz-Signature|X-Amz-Security-Token|X-Goog-Signature|Signature|sig|token|access_token|api[_-]?key|client[_-]?secret|password|passwd|secret)=)[^&\s#"'<>)]+/gi;

export const redactSecrets: Redactor = (text) =>
	maskKnownFragments(
		maskHarAuthorization(
			FIELD_RULES.reduce(
				maskCredentialFields,
				maskWrappedShapes(text).replace(SECRET_PATTERN, REDACTED).replace(JWT_PATTERN, REDACTED),
			),
			REDACTED,
			AUTH_SCHEME,
			isShellReference,
		)
			.replace(URL_USERINFO_PATTERN, `$1${REDACTED}`)
			.replace(URL_SIGNED_QUERY_PATTERN, `$1${REDACTED}`),
	);
export const redact: Redactor = (text) => maskHomePath(redactSecrets(text));

export { maskPersonal } from "./redact-personal";

const CUT_HIGH_HALF = /[\uD800-\uDBFF]$/;
const CUT_LOW_HALF = /^[\uDC00-\uDFFF]/;

const cutMarker = (dropped: number): string => `\n…[truncated ${dropped} chars]…\n`;

/** Joins `head` and `tail` within `max` UTF-16 units with a newline-delimited cut marker, never splitting a surrogate pair. */
export function joinHeadTail(head: string, tail: string, totalChars: number, max: number): string {
	if (max <= 0) return "";
	if (totalChars <= max) return head;
	const maxMarker = cutMarker(totalChars);
	if (max < 40 || max - maxMarker.length < 4) {
		const h = Math.ceil(max / 2);
		const t = max - h;
		const safeHead = head.slice(0, h).replace(CUT_HIGH_HALF, "");
		const safeTail = (t > 0 ? tail.slice(-t) : "").replace(CUT_LOW_HALF, "");
		return `${safeHead}${safeTail}`;
	}
	const room = max - maxMarker.length;
	const hRoom = Math.ceil(room / 2);
	const tRoom = room - hRoom;
	let safeHead = head.slice(0, hRoom).replace(CUT_HIGH_HALF, "");
	const safeTail = (tRoom > 0 ? tail.slice(-tRoom) : "").replace(CUT_LOW_HALF, "");
	const dropped = Math.max(1, totalChars - safeHead.length - safeTail.length);
	const marker = cutMarker(dropped);
	const over = safeHead.length + marker.length + safeTail.length - max;
	if (over > 0) safeHead = safeHead.slice(0, Math.max(0, safeHead.length - over)).replace(CUT_HIGH_HALF, "");
	return `${safeHead}${marker}${safeTail}`;
}

/** The first `max` characters of `text`, masked whole first (a pre-mask cut leaves a token head too short for its shape); never ends on a lone high surrogate (channel/text.ts cuts the same way). */
export const redactThenClip = (text: string, max: number): string => {
	const clipped = redact(text).slice(0, max);
	return /[\uD800-\uDBFF]$/.test(clipped) ? clipped.slice(0, -1) : clipped;
};

/** Masks `text` whole, then keeps both ends within `max` characters via `joinHeadTail` so trailing summaries survive. */
export const redactThenClipHeadTail = (text: string, max: number): string => {
	if (max <= 0) return "";
	const masked = redact(text);
	return masked.length <= max ? masked : joinHeadTail(masked, masked, masked.length, max);
};

/** A gate receipt's reason as a card shows it: masked, at most 200 characters, `?` when there is none. */
export const cardReason = (reason = "?"): string => redactThenClip(reason, 200);

export function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/** Longest prefix of `text` whose UTF-8 encoding fits in `maxBytes`, never splitting a code point. */
export function truncateUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (byteLength(text) <= maxBytes) return text;
	let bytes = 0;
	let end = 0;
	for (const ch of text) {
		const size = byteLength(ch);
		if (bytes + size > maxBytes) break;
		bytes += size;
		end += ch.length;
	}
	return text.slice(0, end);
}
