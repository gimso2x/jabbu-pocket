import { afterEach, describe, expect, test } from "bun:test";
import { proxyPaneGet } from "../src/dashboard/proxy";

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

/** Resolves with `value` or throws after WAIT_MS. */
function bounded<T>(promise: Promise<T>, what: string): Promise<T> {
	return Promise.race([
		promise,
		new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), WAIT_MS)),
	]);
}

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
		const refused = await proxyPaneGet("conversation", `http://127.0.0.1:${refusedPort}`, CARD, new URLSearchParams(), {
			onError: (error) => errors.push(error),
		});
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
