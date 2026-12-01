import { redact } from "../redact";
import type { BoardCard } from "./board";
import { fetchPaneUpstream, type UpstreamPaneOptions } from "./proxy-fetch";

/** Only paging query params are forwarded. */
const CONVERSATION_QUERY = ["before", "since", "from"] as const;
const HEADERS = {
	"content-type": "application/json; charset=utf-8",
	"cache-control": "no-store",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
};

export type PaneKind = "conversation" | "plan";

/** Masks secrets in every string of a JSON value. */
function redactJson(value: unknown): unknown {
	if (typeof value === "string") return redact(value);
	if (Array.isArray(value)) return value.map(redactJson);
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, redactJson(inner)]));
	}
	return value;
}

/** The upstream body as received, unless masking changed a string in it (then the masked JSON). */
function maskedBody(body: string): string {
	// One try for parse + redact + stringify: redactJson recurses per nesting level, so a
	// deeply-nested (but parseable) body throws RangeError; string-level redact keeps the
	// 200 passthrough instead of escaping the pane route's 502 contract as a bare 500.
	try {
		const parsed: unknown = JSON.parse(body);
		const masked = JSON.stringify(redactJson(parsed));
		return masked === JSON.stringify(parsed) ? body : masked;
	} catch {
		return redact(body);
	}
}

/** Read-only GET proxy to herdr-web-ui's pane conversation/plan (2xx/409 pass through masked, others 502). */
export async function proxyPaneGet(
	kind: PaneKind,
	origin: string,
	card: Pick<BoardCard, "local" | "machineId" | "paneId">,
	params: URLSearchParams,
	options: UpstreamPaneOptions = {},
): Promise<Response> {
	const query = new URLSearchParams({ pane_id: card.paneId });
	if (kind === "conversation") {
		for (const name of CONVERSATION_QUERY) {
			const value = params.get(name);
			if (value !== null) query.set(name, value);
		}
	}
	const path = card.local ? `/api/pane/${kind}` : `/api/machines/${encodeURIComponent(card.machineId)}/pane/${kind}`;
	const fetched = await fetchPaneUpstream(`${origin}${path}?${query}`, origin, options);
	if (!fetched.ok) {
		return Response.json({ error: "herdr_unreachable" }, { status: 502, headers: HEADERS });
	}
	if ((fetched.status >= 200 && fetched.status < 300) || fetched.status === 409) {
		return new Response(maskedBody(fetched.body), { status: fetched.status, headers: HEADERS });
	}
	return Response.json({ error: "upstream", status: fetched.status }, { status: 502, headers: HEADERS });
}
