import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { appAssets, PAGE_CSS } from "../src/dashboard/assets";
import { FETCH_TIMEOUT_CLIENT } from "../src/dashboard/client-ui-helpers";
import { SCRIPT } from "../src/dashboard/html";
import { proxyPaneGet } from "../src/dashboard/proxy";
import { startDashboardServer } from "../src/dashboard/server";
import type { DashboardSnapshot } from "../src/dashboard/snapshot";
import { SCRIPT_GZIP_BUDGET } from "./helpers/dashboard-budget";
import { within } from "./helpers/within";

describe("dashboard-assets", () => {
	const KIB = 1024;
	const off = { ok: false as const, error: "not in this test" };
	const SNAPSHOT: DashboardSnapshot = {
		generatedAt: "2026-11-25T10:00:00+09:00",
		timezone: "Asia/Seoul",
		daemon: {
			ok: true,
			running: true,
			// Long enough that the JSON clears the 1 KB gzip floor.
			ompVersion: "v".repeat(3000),
			origins: 1,
			busy: 0,
			ledger: { pending: 0, inflight: 0, confirmed: 0, ambiguous: 0, expired: 0 },
			inbound: { pending: 0, dispatched: 0, answered: 0, failed_notified: 0, discarded: 0, uncertain: 0 },
			monitors: { count: 0, next: null },
			openGates: [],
		},
		turns: off,
		tasks: { ok: true, items: [] },
		lanes: off,
		herdr: { ok: true, hosts: [] },
		approvals: off,
		monitors: off,
		alerts: off,
		gates: off,
		backup: off,
		jobs: off,
	};

	const heard: string[] = [];
	let base = "";
	let stop = (): void => {};
	const assets = appAssets(SCRIPT, PAGE_CSS);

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
		test("page, script, style and snapshot go out gzip-encoded under their budgets", async () => {
			const budgets: Array<[string, number]> = [
				["/", 20 * KIB],
				[`/${assets.js.name}`, SCRIPT_GZIP_BUDGET],
				[`/${assets.css.name}`, 20 * KIB],
				["/api/snapshot", 20 * KIB],
			];
			for (const [path, budget] of budgets) {
				const response = await raw(path, "gzip, deflate");
				expect([path, response.status, response.headers.get("content-encoding")]).toEqual([path, 200, "gzip"]);
				expect(response.headers.get("vary")).toContain("accept-encoding");
				const bytes = new Uint8Array(await response.arrayBuffer());
				expect([path, bytes.byteLength < budget]).toEqual([path, true]);
				expect(gunzipSync(bytes).byteLength).toBeGreaterThan(bytes.byteLength);
			}
		});

		test("without gzip in Accept-Encoding the same bodies come uncompressed", async () => {
			for (const accept of [undefined, "gzip;q=0", "br"]) {
				for (const path of ["/", `/${assets.js.name}`, `/${assets.css.name}`, "/api/snapshot"]) {
					const plain = await raw(path, accept);
					expect([path, accept, plain.headers.get("content-encoding")]).toEqual([path, accept, null]);
					const zipped = await raw(path, "gzip");
					expect(await plain.text()).toBe(gunzipSync(new Uint8Array(await zipped.arrayBuffer())).toString("utf8"));
				}
			}
		});

		test("a body under 1 KB, an event stream and an icon are not compressed", async () => {
			for (const path of ["/healthz", "/manifest.webmanifest", "/icons/icon-192.png", "/api/board/events"]) {
				const response = await raw(path, "gzip");
				expect([path, response.headers.get("content-encoding")]).toEqual([path, null]);
				await response.body?.cancel();
			}
		});
	});

	describe("script and style assets (AC-2)", () => {
		test("the page has no inline script body or style block, links the hashed assets and allows script-src 'self'", async () => {
			const response = await fetch(`${base}/`);
			const html = await response.text();
			expect(html).not.toMatch(/<script(?![^>]*\bsrc=)(?![^>]*type="application\/json")[^>]*>/);
			expect(html).not.toContain("<style");
			expect(html).toContain(`<script src="${assets.js.name}"></script>`);
			expect(html).toContain(`<link rel="stylesheet" href="${assets.css.name}">`);
			expect(response.headers.get("cache-control")).toBe("no-store");
			const csp = response.headers.get("content-security-policy") ?? "";
			expect(csp).toContain("script-src 'self'");
			expect(csp).toContain("style-src 'self' 'unsafe-inline'");
			expect(csp).toContain("img-src 'self' data:");
			expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
		});

		test("the hashes are content hashes: 12 hex digits, equal to the served bodies' own", async () => {
			expect(assets.js.name).toMatch(/^app-[0-9a-f]{12}\.js$/);
			expect(assets.css.name).toMatch(/^app-[0-9a-f]{12}\.css$/);
			expect(await (await raw(`/${assets.js.name}`)).text()).toBe(SCRIPT);
			expect(await (await raw(`/${assets.css.name}`)).text()).toBe(PAGE_CSS);
		});

		test("the current hash is 200 and immutable; any other hash is 404 — also under a prefix", async () => {
			const wrongJs = `app-${"f".repeat(12)}.js`;
			const wrongCss = `app-${"0".repeat(12)}.css`;
			for (const prefix of ["", "/task"]) {
				for (const asset of [assets.js, assets.css]) {
					const response = await fetch(`${base}${prefix}/${asset.name}`);
					expect([prefix, asset.name, response.status]).toEqual([prefix, asset.name, 200]);
					expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
					expect(response.headers.get("content-type")).toBe(asset.type);
					await response.arrayBuffer();
				}
				for (const name of [wrongJs, wrongCss, "app-short.js", `${assets.js.name}x`]) {
					const response = await fetch(`${base}${prefix}/${name}`);
					expect([prefix, name, response.status]).toEqual([prefix, name, 404]);
					await response.arrayBuffer();
				}
				const page = await fetch(`${base}${prefix}/`);
				expect([prefix, page.status]).toEqual([prefix, 200]);
				await page.arrayBuffer();
			}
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

describe("dashboard-proxy", () => {
	/** How long any awaited proxy answer may take before the test fails (a bound, not a sleep). */
	const WAIT_MS = 5_000;

	const CARD = { local: true, machineId: "local", paneId: "w1:p1" };

	const servers: Array<() => void> = [];

	afterEach(() => {
		while (servers.length > 0) servers.pop()?.();
	});

	/** A loopback server answering with `respond`; its stop is registered for cleanup. */
	function serve(respond: (req: Request) => Response | Promise<Response>): string {
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: respond,
		});
		servers.push(() => server.stop(true));
		return `http://127.0.0.1:${server.port}`;
	}

	/** Resolves with `promise` or throws after WAIT_MS. */
	const bounded = <T>(promise: Promise<T>, what: string): Promise<T> => within(promise, WAIT_MS, what);

	describe("proxyPaneGet", () => {
		test("a 2xx body passes through masked", async () => {
			const origin = serve(() => Response.json({ history_id: "h1", turns: [] }));
			const res = await proxyPaneGet("conversation", origin, CARD, new URLSearchParams());
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ history_id: "h1", turns: [] });
		});

		test("a deeply-nested JSON body still answers 200 instead of throwing", async () => {
			const depth = 30_000;
			const body = "[".repeat(depth) + "]".repeat(depth);
			const origin = serve(() => new Response(body, { headers: { "content-type": "application/json" } }));
			const res = await bounded(
				proxyPaneGet("conversation", origin, CARD, new URLSearchParams()),
				"the deep-body answer",
			);
			expect(res.status).toBe(200);
			expect(await res.text()).toBe(body);
		});

		test("a redirect to another origin is not followed", async () => {
			let secondHits = 0;
			const second = serve(() => {
				secondHits += 1;
				return Response.json({ leaked: true });
			});
			const errors: string[] = [];
			const origin = serve(() => new Response(null, { status: 302, headers: { location: `${second}/secret` } }));
			const res = await proxyPaneGet("conversation", origin, CARD, new URLSearchParams(), {
				onError: (error) => errors.push(error),
			});
			expect(res.status).toBe(502);
			expect(await res.json()).toEqual({ error: "herdr_unreachable" });
			expect(secondHits).toBe(0);
			expect(errors.join(" ")).toContain("redirect outside herdr origin");
		});

		test("a redirect within the origin is followed", async () => {
			const origin = serve((req) => {
				const url = new URL(req.url);
				if (url.searchParams.has("redirected")) return Response.json({ redirected: true });
				return new Response(null, {
					status: 302,
					headers: { location: `${url.origin}/api/pane/conversation?pane_id=w1:p1&redirected=1` },
				});
			});
			const res = await proxyPaneGet("conversation", origin, CARD, new URLSearchParams());
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ redirected: true });
		});

		test("an oversize body is rejected as soon as the cap is crossed, without waiting for the stream", async () => {
			let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
			const { promise: started, resolve: markStarted } = Promise.withResolvers<void>();
			const origin = serve(
				() =>
					new Response(
						new ReadableStream<Uint8Array>({
							start(c) {
								controller = c;
								markStarted();
							},
						}),
						{ headers: { "content-type": "application/json" } },
					),
			);
			const errors: string[] = [];
			const answering = proxyPaneGet("conversation", origin, CARD, new URLSearchParams(), {
				onError: (error) => errors.push(error),
			});
			await bounded(started, "the upstream stream to start");
			// The cap is 10 MiB: 11 MiB with the stream still open must already be enough for a rejection.
			const chunk = new TextEncoder().encode("x".repeat(1024 * 1024));
			for (let i = 0; i < 11; i++) controller?.enqueue(chunk);
			const res = await bounded(answering, "the oversize rejection");
			expect(res.status).toBe(502);
			expect(await res.json()).toEqual({ error: "herdr_unreachable" });
			expect(errors.join(" ")).toContain("over 10485760 bytes");
			controller?.close();
		});

		test("a refused connection and a timeout are distinguished on onError", async () => {
			const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null) });
			const refusedPort = closed.port;
			closed.stop(true);
			const errors: string[] = [];
			const refused = await proxyPaneGet(
				"conversation",
				`http://127.0.0.1:${refusedPort}`,
				CARD,
				new URLSearchParams(),
				{
					onError: (error) => errors.push(error),
				},
			);
			expect(refused.status).toBe(502);
			expect(await refused.json()).toEqual({ error: "herdr_unreachable" });
			expect(errors.length).toBe(1);
			expect(errors[0]?.length).toBeGreaterThan(0);

			const hanging = serve(() => new Promise<Response>(() => {}));
			const timeouts: string[] = [];
			const timedOut = await proxyPaneGet("conversation", hanging, CARD, new URLSearchParams(), {
				onError: (error) => timeouts.push(error),
				timeoutMs: 50,
			});
			expect(timedOut.status).toBe(502);
			expect(timeouts.join(" ")).toContain("TimeoutError");
		});
	});
});

describe("dashboard-client-timeout", () => {
	/** The shipped helper as a callable, driven by `stubFetch`. */
	function loadFetchTimeout(
		stubFetch: (url: string, init: { signal: AbortSignal }) => Promise<Response>,
	): (url: string, init: Record<string, unknown>, ms: number) => Promise<Response> {
		const factory = new Function(
			"fetch",
			"setTimeout",
			"clearTimeout",
			`${FETCH_TIMEOUT_CLIENT}; return fetchTimeout;`,
		) as (...args: unknown[]) => unknown;
		return factory(stubFetch, setTimeout, clearTimeout) as (
			url: string,
			init: Record<string, unknown>,
			ms: number,
		) => Promise<Response>;
	}

	/** A fetch that only settles when its signal aborts (a server that never answers). */
	function hangingFetch(_url: string, init: { signal: AbortSignal }): Promise<Response> {
		return new Promise((_resolve, reject) => {
			init.signal.addEventListener("abort", () => reject(new DOMException("The operation timed out", "TimeoutError")), {
				once: true,
			});
		});
	}

	describe("fetchTimeout", () => {
		test("a server that never answers rejects within the budget", async () => {
			const fetchTimeout = loadFetchTimeout(hangingFetch);
			// Race with a deadline: `await expect(neverSettling).rejects` hangs Bun's runner past its test timeout,
			// so the timeout branch below is what fails a helper that never aborts.
			const outcome = await Promise.race([
				fetchTimeout("http://127.0.0.1/x", {}, 50).then(
					() => "resolved" as const,
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				),
				// sleep-ok: the 1 s deadline is the assertion itself — it fires only when the helper never aborts.
				new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 1000)),
			]);
			expect(outcome).toContain("timed out");
		}, 5000);

		test("a fast response passes through", async () => {
			const fetchTimeout = loadFetchTimeout(async () => new Response("{}", { status: 200 }));
			const res = await fetchTimeout("http://127.0.0.1/x", { cache: "no-store" }, 8000);
			expect(res.status).toBe(200);
		});

		test("every dashboard fetch site reads through fetchTimeout", () => {
			// Dashboard page script: pane, monitor, diff, task-work conversation load, trace load.
			for (const site of [
				`fetchTimeout(path + "?" + query.toString(), { cache: "no-store" }, 8000)`,
				`fetchTimeout("api/monitor/detail?" + new URLSearchParams({ id: id }).toString(), { cache: "no-store" }, 8000)`,
				`fetchTimeout("api/diff?" + query.toString(), { cache: "no-store" }, 8000)`,
				`fetchTimeout(w.url + (before ? "&before=" + encodeURIComponent(before) : ""), { cache: "no-store" }, 8000)`,
				`fetchTimeout(url, { cache: "no-store" }, 8000)`,
			]) {
				expect(SCRIPT).toContain(site);
			}
			// getSnapshot keeps its own 8 s abort and is the only bare fetch left in the page script.
			expect(SCRIPT).toContain("signal: controller.signal");
			expect(SCRIPT).not.toContain(`fetch(path + "?" + query.toString()`);
			expect(SCRIPT).not.toContain(`fetch("api/diff?" + query.toString()`);
		});
	});
});
