/**
 * The hardened GET behind `proxyPaneGet`: manual redirects (at most 3, each re-checked against the herdr origin),
 * a capped streaming body read, and the failure reason for the caller to log (the 502 body stays generic).
 */

/** herdr-web-ui gets this long to answer a pane read. */
const UPSTREAM_TIMEOUT_MS = 10_000;
/** Largest upstream pane body accepted (a pane conversation is bounded JSON, not a bulk export). */
const UPSTREAM_BODY_MAX_BYTES = 10 * 1024 * 1024;
/** Redirect hops followed before the upstream is treated as unreachable. */
const UPSTREAM_REDIRECTS = 3;

export type UpstreamPaneResult = { ok: true; status: number; body: string } | { ok: false };

export interface UpstreamPaneOptions {
	/** Hears the failure reason (`name: message`); the 502 body never carries it. */
	onError?: (error: string) => void;
	/** Overrides the upstream timeout (tests only; default 10 s). */
	timeoutMs?: number;
}

/** Reads a body with a byte cap; a declared length past it is refused before any byte is read. */
async function readCappedText(res: Response): Promise<string> {
	const declared = Number(res.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > UPSTREAM_BODY_MAX_BYTES) {
		throw new Error(`upstream body too large: ${declared} bytes`);
	}
	const reader = res.body?.getReader();
	if (reader === undefined) return "";
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > UPSTREAM_BODY_MAX_BYTES) {
			await reader.cancel().catch(() => undefined);
			throw new Error(`upstream body over ${UPSTREAM_BODY_MAX_BYTES} bytes`);
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return new TextDecoder().decode(out);
}

/**
 * One GET to a herdr-web-ui pane path: redirects are followed manually and only within the configured origin
 * (a hop elsewhere is an SSRF attempt, not a follow), the body is capped, and any failure is `{ ok: false }`
 * with the reason on `onError` (timeout vs refused vs TLS stay distinguishable in the log, not in the reply).
 */
export async function fetchPaneUpstream(
	url: string,
	origin: string,
	options: UpstreamPaneOptions = {},
): Promise<UpstreamPaneResult> {
	const allowed = new URL(origin).origin;
	let current = url;
	try {
		let upstream: Response | undefined;
		for (let hop = 0; hop <= UPSTREAM_REDIRECTS; hop++) {
			if (new URL(current).origin !== allowed) throw new Error("redirect outside herdr origin");
			upstream = await fetch(current, {
				method: "GET",
				redirect: "manual",
				signal: AbortSignal.timeout(options.timeoutMs ?? UPSTREAM_TIMEOUT_MS),
				headers: { accept: "application/json" },
			});
			const location = upstream.headers.get("location");
			if (upstream.status < 300 || upstream.status >= 400 || location === null) break;
			await upstream.body?.cancel().catch(() => undefined);
			if (!URL.canParse(location, current)) throw new Error("invalid redirect");
			current = new URL(location, current).href;
		}
		if (upstream === undefined) throw new Error("no upstream response");
		return { ok: true, status: upstream.status, body: await readCappedText(upstream) };
	} catch (error) {
		options.onError?.(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
		return { ok: false };
	}
}
