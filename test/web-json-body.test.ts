import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { issueCsrfCookie } from "../src/web/auth";
import {
	createWebRouterContext,
	type EventStreamFn,
	handleWebRequest,
	type WebDashboardOptions,
} from "../src/web/routes";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

const CSRF_SECRET = Buffer.from("0123456789abcdef0123456789abcdef");
const LOCAL_TOKEN = "local-secret-token-xyz";

let home = "";

/** A router context with a local-token auth and stub daemon, plus POST headers that pass auth and CSRF. */
function setup(jsonReadTimeoutMs?: number): {
	ctx: NonNullable<ReturnType<typeof createWebRouterContext>>;
	headers: Record<string, string>;
	daemonCalls: unknown[];
} {
	home = tempDir("jabbu-web-json-body-");
	mkdirSync(join(home, "state"), { mode: 0o700 });
	const localTokenPath = join(home, "state", "web-local.token");
	writeFileSync(localTokenPath, `${LOCAL_TOKEN}\n`, { mode: 0o600 });
	chmodSync(localTokenPath, 0o600);
	const daemonCalls: unknown[] = [];
	const options: WebDashboardOptions = {
		homeDir: home,
		auth: {
			ownerEmails: ["owner@example.com"],
			accessTeamDomain: "team.cloudflareaccess.com",
			accessAud: "cf-access-aud-123",
			localTokenPath,
			csrfSecret: CSRF_SECRET,
		},
		callDaemon: async (request) => {
			daemonCalls.push(request);
			return { ok: true };
		},
		...(jsonReadTimeoutMs === undefined ? {} : { jsonReadTimeoutMs }),
	};
	const ctx = createWebRouterContext(options);
	if (ctx === undefined) throw new Error("router context expected");
	const { token } = issueCsrfCookie(new Request("http://x/"), ctx.auth);
	return {
		ctx,
		headers: {
			authorization: `Bearer ${LOCAL_TOKEN}`,
			"sec-fetch-site": "same-origin",
			cookie: `jabbu_csrf=${token}`,
			"x-jabbu-csrf": token,
			"content-type": "application/json",
		},
		daemonCalls,
	};
}

const eventStreamStub: EventStreamFn = () => {
	throw new Error("the event stream is not under test here");
};

beforeEach(() => {
	home = "";
});

afterEach(() => {
	if (home !== "") rmSync(home, { recursive: true, force: true });
});

describe("JSON POST body reads have a wall-clock deadline", () => {
	test("a body that stalls mid-stream fails 408 after the read deadline", async () => {
		const { ctx, headers } = setup(50);
		// Delivers one chunk, then never delivers another byte: the second read stalls until the deadline.
		const stalledBody = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("{"));
			},
			pull() {
				// Never enqueues again.
			},
		});
		const request = new Request("http://x/api/web/send", {
			method: "POST",
			headers,
			body: stalledBody,
			duplex: "half",
		});
		const response = await handleWebRequest(request, "/api/web/send", new URL(request.url), ctx, {}, eventStreamStub);
		expect(response.status).toBe(408);
		expect(await response.json()).toEqual({ error: "body_read_timeout" });
	});

	test("a complete JSON body still reads normally", async () => {
		const { ctx, headers, daemonCalls } = setup();
		const request = new Request("http://x/api/web/send", {
			method: "POST",
			headers,
			body: JSON.stringify({ conversation: "c", text: "hi" }),
			duplex: "half",
		});
		const response = await handleWebRequest(request, "/api/web/send", new URL(request.url), ctx, {}, eventStreamStub);
		expect(response.status).toBe(200);
		expect(daemonCalls).toHaveLength(1);
		expect(daemonCalls[0]).toMatchObject({ op: "web_send", conversation: "c", text: "hi" });
	});
});

describe("JSON POST body read failures are 5xx, not 400", () => {
	test("a body stream that errors mid-read is 502 body_read_failed, not 400 invalid_json", async () => {
		const { ctx, headers } = setup();
		const request = new Request("http://x/api/web/send", {
			method: "POST",
			headers,
			body: new ReadableStream<Uint8Array>({
				pull(controller) {
					controller.error(new Error("connection reset"));
				},
			}),
			duplex: "half",
		});
		const response = await handleWebRequest(request, "/api/web/send", new URL(request.url), ctx, {}, eventStreamStub);
		expect(response.status).toBe(502);
		expect(await response.json()).toEqual({ error: "body_read_failed" });
	});

	test("a malformed JSON body is still 400 invalid_json", async () => {
		const { ctx, headers } = setup();
		const request = new Request("http://x/api/web/send", {
			method: "POST",
			headers,
			body: "{not json",
			duplex: "half",
		});
		const response = await handleWebRequest(request, "/api/web/send", new URL(request.url), ctx, {}, eventStreamStub);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "invalid_json" });
	});
});
