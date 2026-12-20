import type { DashboardSnapshot } from "./snapshot";

/** A response under this size goes out as it is: gzip would save nothing worth the CPU. */
const MIN_GZIP_BYTES = 1024;
const COMPRESSIBLE = /^(?:application\/(?:json|javascript)|text\/(?:html|css|javascript))\b/;

export const acceptsGzip = (request: Request): boolean =>
	/(?:^|[\s,])gzip\s*(?:;\s*q=(?!0(?:\.0{0,3})?\s*(?:,|$))[0-9.]+)?\s*(?:,|$)/i.test(
		request.headers.get("accept-encoding") ?? "",
	);

/**
 * Gzips a text answer (JSON) when the client accepts it. Streams, images, HEAD, empty and
 * already-encoded answers and anything under 1 KB pass untouched.
 */
export async function withGzip(request: Request, response: Response): Promise<Response> {
	const type = response.headers.get("content-type") ?? "";
	if (request.method === "HEAD" || response.body === null || response.headers.has("content-encoding")) return response;
	if (!COMPRESSIBLE.test(type) || !acceptsGzip(request)) return response;
	const body = new Uint8Array(await response.arrayBuffer());
	const headers = new Headers(response.headers);
	headers.set("vary", "accept-encoding");
	headers.delete("content-length");
	if (body.byteLength < MIN_GZIP_BYTES) return new Response(body, { status: response.status, headers });
	headers.set("content-encoding", "gzip");
	return new Response(gzipped(body), { status: response.status, headers });
}

/** The last body gzipped and its result: tabs polling an unchanged snapshot get the same bytes again. */
let lastGzip: { input: Uint8Array<ArrayBuffer>; output: Uint8Array<ArrayBuffer> } | undefined;

interface SnapshotWire {
	json: string;
	etag: string;
	gzip?: Uint8Array<ArrayBuffer> | null;
}

const snapshotWires = new WeakMap<DashboardSnapshot, SnapshotWire>();

function etagMatches(header: string | null, etag: string): boolean {
	if (header === null || header === "") return false;
	for (const raw of header.split(",")) {
		const tag = raw.trim();
		if (tag === "*" || tag === etag || tag === `W/${etag}`) return true;
	}
	return false;
}

/** Serves `/api/snapshot` with per-snapshot JSON/gzip reuse and ETag/304 conditional responses. */
export function serveSnapshot(
	request: Request,
	snapshot: DashboardSnapshot,
	head: boolean,
	headers: Record<string, string>,
): Response {
	let wire = snapshotWires.get(snapshot);
	if (wire === undefined) {
		const json = JSON.stringify(snapshot);
		const hash = new Bun.CryptoHasher("sha256").update(json).digest("hex").slice(0, 16);
		wire = { json, etag: `"${hash}"` };
		snapshotWires.set(snapshot, wire);
	}
	if (etagMatches(request.headers.get("if-none-match"), wire.etag)) {
		return new Response(null, { status: 304, headers: { ...headers, etag: wire.etag, vary: "accept-encoding" } });
	}
	if (!head && acceptsGzip(request)) {
		if (wire.gzip === undefined) {
			const bytes = Buffer.from(wire.json, "utf8");
			wire.gzip = bytes.byteLength < MIN_GZIP_BYTES ? null : Bun.gzipSync(bytes, { level: 6 });
		}
		if (wire.gzip !== null) {
			return new Response(wire.gzip, {
				status: 200,
				headers: {
					...headers,
					"content-type": "application/json; charset=utf-8",
					"content-encoding": "gzip",
					vary: "accept-encoding",
					etag: wire.etag,
				},
			});
		}
	}
	return new Response(head ? null : wire.json, {
		status: 200,
		headers: {
			...headers,
			"content-type": "application/json; charset=utf-8",
			etag: wire.etag,
			vary: "accept-encoding",
		},
	});
}

function gzipped(body: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
	if (lastGzip !== undefined && Buffer.from(lastGzip.input).equals(body)) return lastGzip.output;
	const output = Bun.gzipSync(body, { level: 6 });
	lastGzip = { input: body, output };
	return output;
}
