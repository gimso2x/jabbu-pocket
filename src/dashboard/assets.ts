import { OPENBOARD_STYLE } from "./openboard-style";
import type { DashboardSnapshot } from "./snapshot";
import { STYLE } from "./style";
import { TASK_WORK_STYLE } from "./task-work-client";
import { UX_STYLE } from "./ux-style";

const compactCss = (css: string): string =>
	css
		.replace(/\/\*[^*]*(?:\*(?!\/)[^*]*)*\*\//g, "")
		.replace(/\s+/g, " ")
		.replace(/\s*([{};,])\s*/g, "$1")
		.replace(/:\s+/g, ":")
		.replace(/;}/g, "}")
		.trim();

/** The page's stylesheet: the shared style plus UX layers and card-link rules, safely compacted within gzip budget. */
export const PAGE_CSS = compactCss(
	`${STYLE}${TASK_WORK_STYLE}${UX_STYLE}${OPENBOARD_STYLE}.card-thread{position:relative}.card-link{display:flex;flex-direction:column;gap:var(--sp-1);min-width:0}.card-link::after{content:"";position:absolute;inset:0;border-radius:var(--r-m)}.card-job{position:relative;z-index:1}.card-job:hover{text-decoration:underline}`,
);

/** Web app manifest for "install as app" in Chrome/Edge; URLs are relative so any tunnel prefix keeps working. */
export const WEB_MANIFEST = JSON.stringify({
	id: "./",
	name: "jabbu 현황판",
	short_name: "jabbu",
	start_url: "./",
	scope: "./",
	display: "standalone",
	background_color: "#0F100E",
	theme_color: "#171915",
	lang: "ko",
	icons: [
		{ src: "icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
		{ src: "icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
		{ src: "icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
	],
});

/** A response under this size goes out as it is: gzip would save nothing worth the CPU. */
const MIN_GZIP_BYTES = 1024;
const COMPRESSIBLE = /^(?:application\/(?:json|javascript)|text\/(?:html|css|javascript))\b/;
const ASSET = /^\/(?:.*\/)?app-([0-9a-f]{12})\.(js|css)$/;

interface Asset {
	body: string;
	gzip: Uint8Array<ArrayBuffer>;
	/** File name relative to the page, e.g. `app-0123456789ab.js`. */
	name: string;
	type: string;
}
export interface AppAssets {
	js: Asset;
	css: Asset;
}

let built: { script: string; css: string; assets: AppAssets } | undefined;

const asset = (body: string, ext: "js" | "css", type: string): Asset => {
	const hash = new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, 12);
	return { body, gzip: Bun.gzipSync(body, { level: 9 }), name: `app-${hash}.${ext}`, type };
};

/** The script and stylesheet as content-hashed assets; built once per content (at the first page of a server's life). */
export function appAssets(script: string, css: string): AppAssets {
	if (built?.script !== script || built.css !== css) {
		built = {
			script,
			css,
			assets: {
				js: asset(script, "js", "text/javascript; charset=utf-8"),
				css: asset(css, "css", "text/css; charset=utf-8"),
			},
		};
	}
	return built.assets;
}

export const acceptsGzip = (request: Request): boolean =>
	/(?:^|[\s,])gzip\s*(?:;\s*q=(?!0(?:\.0{0,3})?\s*(?:,|$))[0-9.]+)?\s*(?:,|$)/i.test(
		request.headers.get("accept-encoding") ?? "",
	);

/**
 * `app-<hash>.js` / `.css`: 200 with an immutable cache only when the hash is exactly the current one, else 404.
 * Undefined when the path is not an asset path at all.
 */
export function serveAsset(
	request: Request,
	pathname: string,
	assets: AppAssets,
	headers: Record<string, string>,
): Response | undefined {
	const match = ASSET.exec(pathname);
	if (match === null) return undefined;
	const found = match[2] === "js" ? assets.js : assets.css;
	if (found.name !== pathname.slice(pathname.lastIndexOf("/") + 1)) {
		return new Response("not found\n", {
			status: 404,
			headers: { ...headers, "content-type": "text/plain; charset=utf-8" },
		});
	}
	const gzip = acceptsGzip(request);
	return new Response(request.method === "HEAD" ? null : gzip ? found.gzip : found.body, {
		headers: {
			...headers,
			"content-type": found.type,
			"cache-control": "public, max-age=31536000, immutable",
			vary: "accept-encoding",
			...(gzip ? { "content-encoding": "gzip" } : {}),
		},
	});
}

/**
 * Gzips a text answer (page, JSON, script, style) when the client accepts it. Streams, images, HEAD, empty and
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
