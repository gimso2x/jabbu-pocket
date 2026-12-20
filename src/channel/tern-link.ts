/** `tern://omp` deep links (`app/tern/src/view/session_link.rs`): absolute `.jsonl` session files only. */
import { isAbsolute } from "node:path";

export interface TernOmpLinkInput {
	sessionFile: string;
	host?: string | undefined;
	/** Tern pane id; headless RPC turns have none, so `0` lets Tern resume the session in a new tab. */
	pane?: number | undefined;
}

const LINK_PREFIX = "tern://omp?";
const SESSION_MAX = 4096;
/** A Tern host name: no leading `-`, no whitespace or control characters. */
const HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const PANE = /^(?:0|[1-9]\d{0,15})$/;
const QUERY_KEYS: Record<string, true> = { v: true, pane: true, session: true, host: true };

/** An absolute `.jsonl` path of at most 4096 characters with no `..` segment and no control characters. */
function validSessionFile(sessionFile: string): boolean {
	return (
		sessionFile.length <= SESSION_MAX &&
		isAbsolute(sessionFile) &&
		sessionFile.endsWith(".jsonl") &&
		!/\p{Cc}/u.test(sessionFile) &&
		!sessionFile.split(/[\\/]/).includes("..")
	);
}

/**
 * A `tern://omp?v=1&pane=…&session=…[&host=…]` link, or undefined when the session file is not a valid absolute
 * `.jsonl` path, the pane is not a safe non-negative integer, or a non-blank host is not a plain host name.
 */
export function buildTernOmpLink({ sessionFile, host, pane = 0 }: TernOmpLinkInput): string | undefined {
	if (!validSessionFile(sessionFile)) return undefined;
	if (!Number.isSafeInteger(pane) || pane < 0) return undefined;
	const hostName = host?.trim() ?? "";
	if (hostName !== "" && !HOST.test(hostName)) return undefined;
	const query = new URLSearchParams();
	query.set("v", "1");
	query.set("pane", String(pane));
	query.set("session", sessionFile);
	if (hostName !== "") query.set("host", hostName);
	return `${LINK_PREFIX}${query.toString()}`;
}

/**
 * The link input of a relayed `tern://omp` query, or undefined for an unknown, repeated or empty key, a `v` other than
 * `1`, a missing or non-canonical `pane`, a missing `session` or a host that is not a plain host name. The caller still
 * rebuilds the link with {@link buildTernOmpLink}, which checks the session file.
 */
export function parseTernOmpQuery(search: URLSearchParams): TernOmpLinkInput | undefined {
	const seen = new Map<string, string>();
	for (const [key, value] of search) {
		if (!Object.hasOwn(QUERY_KEYS, key) || seen.has(key) || value === "") return undefined;
		seen.set(key, value);
	}
	const pane = seen.get("pane");
	const sessionFile = seen.get("session");
	const host = seen.get("host");
	if (seen.get("v") !== "1" || pane === undefined || !PANE.test(pane) || sessionFile === undefined) return undefined;
	if (host !== undefined && !HOST.test(host)) return undefined;
	const paneId = Number(pane);
	if (!Number.isSafeInteger(paneId)) return undefined;
	return { sessionFile, pane: paneId, ...(host === undefined ? {} : { host }) };
}

/** The https relay URL of a `tern://omp` link: `<openBase without trailing slashes>/tern/omp?<same query>`. */
export function ternOpenUrl(openBase: string, link: string): string {
	const query = link.startsWith(LINK_PREFIX) ? link.slice(LINK_PREFIX.length) : "";
	return `${openBase.replace(/\/+$/, "")}/tern/omp?${query}`;
}
