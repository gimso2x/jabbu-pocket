import { describe, expect, test } from "bun:test";
import { offSnapshot } from "./helpers/dashboard-fixtures";
import { useDashboardServers } from "./helpers/dashboard-server";

const VALID = "v=1&pane=0&session=%2Fx%2Fs.jsonl&host=devbox";
const LINK = "tern://omp?v=1&amp;pane=0&amp;session=%2Fx%2Fs.jsonl&amp;host=devbox";

describe("dashboard tern relay", () => {
	const start = useDashboardServers();
	const serve = (allowedHosts?: string[]): string =>
		start({ ...(allowedHosts === undefined ? {} : { allowedHosts }), snapshot: async () => offSnapshot() }).base;

	// `fetch` cannot set `Host`; Bun.connect sends the raw request line and headers we want.
	async function raw(base: string, path: string, host: string): Promise<number> {
		let text = "";
		const done = Promise.withResolvers<void>();
		const socket = await Bun.connect({
			hostname: "127.0.0.1",
			port: Number(new URL(base).port),
			socket: {
				open(s) {
					s.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
				},
				data(_s, chunk) {
					text += chunk.toString();
				},
				close() {
					done.resolve();
				},
			},
		});
		await done.promise;
		socket.end();
		return Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1]);
	}

	test("a valid link answers an https relay page that redirects to the tern:// link", async () => {
		const base = serve();
		const response = await fetch(`${base}/tern/omp?${VALID}`);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toStartWith("text/html");
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("content-security-policy")).toBe("default-src 'none'");
		const body = await response.text();
		expect(body).toContain(`content="0;url=${LINK}"`);
		expect(body).toContain(`href="${LINK}"`);
		expect(body).not.toContain("<script");

		const head = await fetch(`${base}/tern/omp?${VALID}`, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(await head.text()).toBe("");

		expect((await fetch(`${base}/board/tern/omp?${VALID}`)).status).toBe(200);
		expect((await fetch(`${base}/a/b/tern/omp?${VALID}`)).status).toBe(404);
	});

	test("an invalid link is 400 invalid_link", async () => {
		const base = serve();
		const queries = [
			"",
			"v=1&pane=0&session=x.jsonl",
			"v=1&pane=0&session=%2Fx%2Fs.txt",
			"v=1&pane=0&session=%2Fx%2F..%2Fs.jsonl",
			"v=1&pane=0&session=%2Fx%2F%0Ds.jsonl",
			"v=1&pane=0&session=%2Fx%2F%0As.jsonl",
			"v=2&pane=0&session=%2Fx%2Fs.jsonl",
			"v=1&pane=-1&session=%2Fx%2Fs.jsonl",
			"v=1&pane=01&session=%2Fx%2Fs.jsonl",
			"v=1&pane=%2B1&session=%2Fx%2Fs.jsonl",
			"v=1&pane=1e2&session=%2Fx%2Fs.jsonl",
			"v=1&pane=0&session=%2Fx%2Fs.jsonl&host=-oX",
			"v=1&pane=0&session=%2Fx%2Fs.jsonl&host=dev%20box",
			"v=1&pane=0&session=%2Fx%2Fs.jsonl&host=",
			"v=1&pane=0&pane=0&session=%2Fx%2Fs.jsonl",
			"v=1&pane=0&session=%2Fx%2Fs.jsonl&x=1",
		];
		for (const query of queries) {
			const response = await fetch(`${base}/tern/omp?${query}`);
			expect([query, response.status]).toEqual([query, 400]);
			expect(await response.json()).toEqual({ error: "invalid_link" });
		}
		const head = await fetch(`${base}/tern/omp`, { method: "HEAD" });
		expect(head.status).toBe(400);
		expect(await head.text()).toBe("");
	});

	test("the Host guard and method check run before the relay; the API index lists it last", async () => {
		const base = serve(["board.example.com"]);
		expect(await raw(base, `/tern/omp?${VALID}`, "evil.example.net")).toBe(421);
		expect(await raw(base, `/tern/omp?${VALID}`, "board.example.com")).toBe(200);
		expect((await fetch(`${base}/tern/omp?${VALID}`, { method: "POST" })).status).toBe(405);
		const index = (await (await fetch(`${base}/`)).json()) as { endpoints: string[] };
		expect(index.endpoints.at(-1)).toBe("tern/omp");
	});
});
