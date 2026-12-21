import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { startDashboardServer } from "../src/dashboard/server";
import { offSnapshot, runningDaemon } from "./helpers/dashboard-fixtures";

const ENDPOINTS = [
	"healthz",
	"api/snapshot",
	"api/turn/:id/trace",
	"api/job/trace",
	"api/thread/conversation",
	"api/thread/live",
	"api/thread/live/events",
	"api/monitor/detail",
	"api/diff",
];

describe("dashboard-assets", () => {
	const KIB = 1024;
	// Long enough that the JSON clears the 1 KB gzip floor.
	const SNAPSHOT = offSnapshot({
		generatedAt: "2026-11-25T10:00:00+09:00",
		daemon: runningDaemon({ ompVersion: "v".repeat(3000) }),
	});

	const heard: string[] = [];
	let base = "";
	let stop = (): void => {};

	beforeAll(() => {
		const server = startDashboardServer({
			port: 0,
			hostname: "127.0.0.1",
			snapshot: async () => SNAPSHOT,
			onRequest: (kind, detail) => heard.push(detail === undefined ? kind : `${kind} view=${detail}`),
		});
		stop = () => server.stop(true);
		base = `http://127.0.0.1:${server.port}`;
	});
	afterAll(() => stop());

	/** Raw bytes as sent: `Bun.fetch` decodes gzip unless told not to, so ask through `decompress: false`. */
	const raw = (path: string, acceptEncoding?: string) =>
		fetch(`${base}${path}`, {
			decompress: false,
			headers: acceptEncoding === undefined ? { "accept-encoding": "identity" } : { "accept-encoding": acceptEncoding },
		});

	describe("gzip (AC-1)", () => {
		test("the snapshot goes out gzip-encoded under its budget", async () => {
			const response = await raw("/api/snapshot", "gzip, deflate");
			expect([response.status, response.headers.get("content-encoding")]).toEqual([200, "gzip"]);
			expect(response.headers.get("vary")).toContain("accept-encoding");
			const bytes = new Uint8Array(await response.arrayBuffer());
			expect(bytes.byteLength).toBeLessThan(20 * KIB);
			expect(gunzipSync(bytes).byteLength).toBeGreaterThan(bytes.byteLength);
		});

		test("without gzip in Accept-Encoding the same snapshot body comes uncompressed", async () => {
			for (const accept of [undefined, "identity", "gzip;q=0", "br"]) {
				const plain = await raw("/api/snapshot", accept);
				expect([accept, plain.headers.get("content-encoding")]).toEqual([accept, null]);
				const zipped = await raw("/api/snapshot", "gzip");
				expect(await plain.text()).toBe(gunzipSync(new Uint8Array(await zipped.arrayBuffer())).toString("utf8"));
			}
		});

		test("a body under 1 KB, an event stream and the retired UI files are not compressed", async () => {
			for (const path of [
				"/healthz",
				"/api/board/events",
				"/manifest.webmanifest",
				"/icons/icon-192.png",
				"/favicon.ico",
			]) {
				const response = await raw(path, "gzip");
				expect([path, response.headers.get("content-encoding")]).toEqual([path, null]);
				await response.body?.cancel();
			}
		});
	});

	describe("retired UI files (AC-2)", () => {
		test("hashed app files, the favicon, manifest and icons are 404 — also under a prefix", async () => {
			const names = [
				"app-deadbeef.js",
				"app-deadbeef.css",
				`app-${"f".repeat(12)}.js`,
				"app-0x12.css",
				"app-short.js",
				"app-deadbeef.jsx",
				"favicon.ico",
				"manifest.webmanifest",
				"icons/icon-192.png",
			];
			for (const prefix of ["", "/task"]) {
				for (const name of names) {
					const response = await fetch(`${base}${prefix}/${name}`);
					expect([prefix, name, response.status]).toEqual([prefix, name, 404]);
					await response.arrayBuffer();
				}
			}
		});
	});

	describe("JSON index at / (AC-4)", () => {
		const expected = { ok: true, mode: "api", endpoints: ENDPOINTS };
		const common = (response: Response): void => {
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toStartWith("application/json");
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(response.headers.get("x-content-type-options")).toBe("nosniff");
			expect(response.headers.get("referrer-policy")).toBe("no-referrer");
		};

		test("GET / and GET /task/ return the JSON index and are not logged", async () => {
			heard.length = 0;
			for (const path of ["/", "/task/"]) {
				const response = await fetch(`${base}${path}`);
				common(response);
				expect(await response.json()).toEqual(expected);
			}
			expect(heard).toEqual([]);
		});

		test("HEAD / answers 200 with the same headers and an empty body, and is not logged", async () => {
			heard.length = 0;
			const response = await fetch(`${base}/`, { method: "HEAD" });
			common(response);
			expect(await response.text()).toBe("");
			expect(heard).toEqual([]);
		});
	});

	describe("status page at / for browsers", () => {
		const accept = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

		test("an HTML client gets the page, also under a prefix; its script may only talk to this server", async () => {
			heard.length = 0;
			for (const path of ["/", "/task/"]) {
				const response = await fetch(`${base}${path}`, { headers: { accept } });
				expect([path, response.status]).toEqual([path, 200]);
				expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
				expect(response.headers.get("cache-control")).toBe("no-store");
				const policy = response.headers.get("content-security-policy") ?? "";
				expect(policy).toContain("default-src 'none'");
				expect(policy).toContain("connect-src 'self'");
				const html = await response.text();
				expect(html).toContain("api/snapshot?view=page");
				expect(html).not.toMatch(/\.innerHTML|insertAdjacentHTML|document\.write/);
			}
			expect(heard).toEqual([]);
		});

		test("the page's inline script parses", async () => {
			const html = await (await fetch(`${base}/`, { headers: { accept } })).text();
			const script = /<script>\n([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
			expect(script).not.toBe("");
			expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(script)).not.toThrow();
		});
	});

	describe("snapshot usage log (AC-3)", () => {
		test("api/snapshot?view= is heard as snapshot with the view; a hidden tab as snapshot_hidden", async () => {
			heard.length = 0;
			for (const path of [
				"/api/snapshot?view=flow",
				"/api/snapshot?view=turns&hidden=1",
				"/task/api/snapshot",
				"/api/snapshot?view=flow&hidden=0",
			]) {
				await (await fetch(`${base}${path}`)).arrayBuffer();
			}
			expect(heard).toEqual(["snapshot view=flow", "snapshot_hidden view=turns", "snapshot", "snapshot view=flow"]);
		});

		test("api/snapshot returns an ETag and answers 304 Not Modified on matching If-None-Match", async () => {
			const first = await raw("/api/snapshot", "gzip");
			const etag = first.headers.get("etag");
			expect(first.status).toBe(200);
			expect(etag).toMatch(/^"[0-9a-f]{16}"$/);
			await first.arrayBuffer();

			for (const header of [etag as string, `W/${etag}`, `"deadbeef", ${etag}`]) {
				const hit = await fetch(`${base}/api/snapshot`, {
					decompress: false,
					headers: { "accept-encoding": "gzip", "if-none-match": header },
				});
				expect([header, hit.status, hit.headers.get("etag"), hit.headers.get("cache-control")]).toEqual([
					header,
					304,
					etag,
					"no-store",
				]);
				expect((await hit.arrayBuffer()).byteLength).toBe(0);
			}

			const miss = await fetch(`${base}/api/snapshot`, {
				decompress: false,
				headers: { "accept-encoding": "gzip", "if-none-match": '"0000000000000000"' },
			});
			expect(miss.status).toBe(200);
			expect(miss.headers.get("content-encoding")).toBe("gzip");
			await miss.arrayBuffer();
		});
	});
});
