// Guards for the Discord gateway connection: the timing constants and reconnect plan the client runs on,
// the inbound frame size cap, the version/encoding query a gateway URL carries, and the allowlist a resume
// gateway URL must pass. No socket of its own.

/** No HELLO this long after connecting, or no READY/RESUMED this long after HELLO: closed, retried after the backoff. */
export const HELLO_TIMEOUT_MS = 30_000;

/** The longest delay a timer takes (2^31-1 ms); above it the runtime clamps to 1 ms, a beat per millisecond. Discord sends about 41250. */
export const MAX_HEARTBEAT_MS = 2 ** 31 - 1;

/** The gateway URL with the API version and encoding query (`v=10`, `encoding=json`) a connect adds. */
export function withQuery(url: string): string {
	const parsed = new URL(url);
	if (!parsed.searchParams.has("v")) parsed.searchParams.set("v", "10");
	if (!parsed.searchParams.has("encoding")) parsed.searchParams.set("encoding", "json");
	return parsed.toString();
}

/** A connection counts as stable once it was acknowledged and has been up this long since READY/RESUMED. */
export const STABLE_MS = 60_000;

/** Wait after close 4008 (rate limited) before the next connection. */
export const RATE_LIMITED_WAIT_MS = 60_000;

/** Discord allows 1000 Identifies a day (the token is reset past it): from this many in the window on, the next new
 * session waits `IDENTIFY_SLOW_MS`. At that pace a day adds at most 144 more. */
export const IDENTIFY_SOFT_LIMIT = 800;
export const IDENTIFY_WINDOW_MS = 24 * 60 * 60 * 1_000;
export const IDENTIFY_SLOW_MS = 10 * 60 * 1_000;

/** Client-side close code that keeps the session resumable (1000/1001 would end it). */
export const RESUMABLE_CLOSE = 4900;

/** Close codes after which the session cannot be resumed: 4003 not authenticated, 4006 invalid session, 4007 invalid seq, 4009 session timed out. */
export const NEW_SESSION_CLOSE: ReadonlySet<number> = new Set([4003, 4006, 4007, 4009]);

/** Inbound frames past this size (1 MiB) are dropped before parsing; the session resumes past the frame. */
export const MAX_GATEWAY_FRAME_BYTES = 1_048_576;

export interface Frame {
	op?: number;
	d?: unknown;
	s?: number | null;
	t?: string | null;
}

export interface ReconnectPlan {
	/** Drop the session and Identify anew instead of resuming. */
	newSession: boolean;
	/** `backoff`: exponential from `backoffBaseMs`; a number: that exact wait; 0: at once. */
	delay: number | "backoff";
	/** Wait that replaces an at-once reconnect when one already happened and no session came up since (default: backoff). */
	repeat?: number;
	/** The wait is at least this long. */
	minDelay?: number;
}

const frameEncoder = new TextEncoder();

/** The wire size of an inbound frame: text as its UTF-8 bytes, an ArrayBuffer/TypedArray as its bytes, a Blob as
 * its size; shapes the gateway never sends report no size. */
export function frameByteLength(data: unknown): number | undefined {
	if (typeof data === "string") return frameEncoder.encode(data).length;
	if (data instanceof ArrayBuffer) return data.byteLength;
	if (ArrayBuffer.isView(data)) return data.byteLength;
	if (data instanceof Blob) return data.size;
	return undefined;
}

/** The report line for a frame past the cap, with the byte count. */
export function oversizedFrameError(bytes: number): string {
	return `디스코드 게이트웨이 프레임이 1 MiB를 넘겨 연결을 끊습니다: ${bytes}B`;
}

/** The `s` of a frame too big to parse, read from its top-level keys: Discord sends `op, d, s, t`, so the
 * sequence sits after the payload, not before it. The text is walked once with depth tracking, so an `s` inside
 * the payload never counts; a missing or null `s`, or an older one, keeps the current sequence. A resume then
 * starts past the discarded frame instead of replaying it. */
export function skippedFrameSeq(data: unknown, current: number | undefined): number | undefined {
	let text: string | undefined;
	if (typeof data === "string") text = data;
	else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data);
	else if (ArrayBuffer.isView(data))
		text = new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
	if (text === undefined) return current;
	const seq = topLevelSeq(text);
	return seq !== undefined && (current === undefined || seq > current) ? seq : current;
}

/** The index of the closing quote of the string starting at `start`, or -1 when it never closes. A backslash
 * always escapes the next character, so the scan stays inside the string. */
function stringEnd(text: string, start: number): number {
	let i = start + 1;
	while (i < text.length) {
		const ch = text.charAt(i);
		if (ch === "\\") i += 2;
		else if (ch === '"') return i;
		else i++;
	}
	return -1;
}

/** The top-level `s` of a JSON object text, or undefined when it is missing, null, or not a number. Strings are
 * skipped whole and brackets tracked, so a key nested inside the `d` payload — or a string value that merely
 * looks like an `s` key — never counts; only a depth-1 `"s"` followed by `:` is read. */
function topLevelSeq(text: string): number | undefined {
	let depth = 0;
	let i = 0;
	while (i < text.length) {
		const ch = text.charAt(i);
		if (ch === '"') {
			const end = stringEnd(text, i);
			if (end === -1) return undefined;
			if (depth === 1 && text.slice(i, end + 1) === '"s"') {
				let j = end + 1;
				while (j < text.length && isJsonSpace(text.charAt(j))) j++;
				if (text.charAt(j) === ":") {
					j++;
					while (j < text.length && isJsonSpace(text.charAt(j))) j++;
					let k = j;
					while (k < text.length && text.charAt(k) >= "0" && text.charAt(k) <= "9") k++;
					if (k === j) return undefined;
					return Number(text.slice(j, k));
				}
			}
			i = end + 1;
			continue;
		}
		if (ch === "{" || ch === "[") depth++;
		else if (ch === "}" || ch === "]") {
			depth--;
			if (depth === 0) return undefined;
		}
		i++;
	}
	return undefined;
}

/** JSON whitespace: space, tab, newline, carriage return. */
function isJsonSpace(ch: string): boolean {
	return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

/** The one refusal line every out-of-allowlist resume URL gets, so the log can grep it. */
const RESUME_DENIED = "허용 범위 밖의 디스코드 재개 게이트웨이 주소라 연결을 거절했습니다";

interface GatewayUrl {
	protocol: string;
	host: string;
	loopback: boolean;
	user: string;
	password: string;
}

function loopbackHost(host: string): boolean {
	if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
	// The dotted 127/8 loopback range only: `127.evil.com` has letters, so it never matches.
	return /^127(\.[0-9]+){3}$/.test(host);
}

function parseGatewayUrl(value: string | undefined): GatewayUrl | undefined {
	if (value === undefined) return undefined;
	try {
		const parsed = new URL(value);
		// A query or fragment can carry credentials outside userinfo (the allowlist's "credentials refuse at
		// once" rule), so it refuses the URL outright. The exception is the version/encoding query `withQuery`
		// adds, which a configured or looked-up URL may already carry: a numeric `v` and `encoding=json` only.
		if (parsed.hash !== "") return undefined;
		for (const [key, value] of parsed.searchParams)
			if (!(key === "v" && /^[0-9]+$/.test(value)) && !(key === "encoding" && value === "json")) return undefined;
		// `hostname` lower cases the host and brackets IPv6; the brackets come off before the loopback test.
		const host = parsed.hostname.replace(/^\[/, "").replace(/\]$/, "");
		return {
			protocol: parsed.protocol,
			host,
			loopback: loopbackHost(host),
			user: parsed.username,
			password: parsed.password,
		};
	} catch {
		return undefined;
	}
}

/** A resume URL is followed only when it belongs with the base lookup: credentials refuse at once (userinfo,
 * a fragment or any query but the version/encoding one), a loopback base (tests, tunnels) may
 * resume on a loopback ws/wss address only, and the production base only on wss with the discord.gg host
 * family. Anything else — or an unreadable base or resume — refuses with one fixed line. */
export function resumeGatewayError(url: string | undefined, baseUrl: string | undefined): string | undefined {
	const base = parseGatewayUrl(baseUrl);
	const resume = parseGatewayUrl(url);
	if (base === undefined || resume === undefined) return RESUME_DENIED;
	if (resume.user !== "" || resume.password !== "") return RESUME_DENIED;
	if (base.loopback) {
		if (resume.loopback && (resume.protocol === "ws:" || resume.protocol === "wss:")) return undefined;
		return RESUME_DENIED;
	}
	if (resume.protocol === "wss:" && (resume.host === "discord.gg" || resume.host.endsWith(".discord.gg")))
		return undefined;
	return RESUME_DENIED;
}
