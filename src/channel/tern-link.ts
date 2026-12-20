/** `tern://omp` deep links (`app/tern/src/view/session_link.rs`): absolute `.jsonl` session files only. */
import { isAbsolute } from "node:path";

export interface TernOmpLinkInput {
	sessionFile: string;
	host?: string | undefined;
	/** Tern pane id; headless RPC turns have none, so `0` lets Tern resume the session in a new tab. */
	pane?: number | undefined;
}

/** A `tern://omp?v=1&pane=…&session=…[&host=…]` link, or undefined for a relative or non-`.jsonl` session file. */
export function buildTernOmpLink({ sessionFile, host, pane = 0 }: TernOmpLinkInput): string | undefined {
	if (!isAbsolute(sessionFile) || !sessionFile.endsWith(".jsonl")) return undefined;
	if (!Number.isSafeInteger(pane) || pane < 0) return undefined;
	const query = new URLSearchParams();
	query.set("v", "1");
	query.set("pane", String(pane));
	query.set("session", sessionFile);
	if (host !== undefined && host.trim() !== "") query.set("host", host.trim());
	return `tern://omp?${query.toString()}`;
}
