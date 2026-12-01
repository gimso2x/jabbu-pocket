import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readCappedText } from "../src/core/capped-body";
import { fetchPaneUpstream, type UpstreamPaneResult } from "../src/dashboard/proxy-fetch";
import { type AuthOutcome, authenticateWebRequest, createWebAuthState } from "../src/web/auth";

const PANE_MAX = 10 * 1024 * 1024;
const JWKS_MAX = 1 * 1024 * 1024;
const MIB = new Uint8Array(1024 * 1024).fill(0x61);

/** A pull-only body (no pre-read): `pulls` counts reads asked of it, `cancelled` flips when the reader gives up. */
function trackedBody(chunks: Uint8Array[]): { stream: ReadableStream<Uint8Array>; pulls: number; cancelled: boolean } {
	const state = { stream: undefined as unknown as ReadableStream<Uint8Array>, pulls: 0, cancelled: false };
	let next = 0;
	state.stream = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				state.pulls += 1;
				const chunk = chunks[next++];
				if (chunk === undefined) controller.close();
				else controller.enqueue(chunk);
			},
			cancel() {
				state.cancelled = true;
			},
		},
		{ highWaterMark: 0 },
	);
	return state;
}

let restore: (() => void) | undefined;
afterEach(() => {
	restore?.();
	restore = undefined;
});

/** Every `fetch` answers with `respond()`; restored after the test. */
function stubFetch(respond: () => Response): void {
	const spy = spyOn(globalThis, "fetch").mockImplementation((async () => respond()) as unknown as typeof fetch);
	restore = () => spy.mockRestore();
}

async function paneRead(): Promise<{ result: UpstreamPaneResult; errors: string[] }> {
	const errors: string[] = [];
	const result = await fetchPaneUpstream("http://herdr.test/api/pane", "http://herdr.test", {
		onError: (error) => errors.push(error),
	});
	return { result, errors };
}

/** A structurally valid Access JWT (RS256, kid `k1`): the JWKS is fetched before any signature check. */
function accessJwt(): string {
	const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${part({ alg: "RS256", kid: "k1" })}.${part({ email: "owner@example.test" })}.${Buffer.from("sig").toString("base64url")}`;
}

async function accessLogin(): Promise<AuthOutcome> {
	const state = createWebAuthState({
		ownerEmails: ["owner@example.test"],
		accessTeamDomain: "team.example.test",
		accessAud: "aud",
		localTokenPath: "/nonexistent/web-token",
	});
	const request = new Request("http://127.0.0.1/", { headers: { "cf-access-jwt-assertion": accessJwt() } });
	return authenticateWebRequest(request, state);
}

describe("capped body read: upstream pane", () => {
	test("a declared length past the cap fails before any byte is read", async () => {
		const body = trackedBody([MIB]);
		stubFetch(() => new Response(body.stream, { headers: { "content-length": String(PANE_MAX + 1) } }));
		const { result, errors } = await paneRead();
		expect(result).toEqual({ ok: false });
		expect(errors).toEqual([`Error: upstream body too large: ${PANE_MAX + 1} bytes`]);
		expect(body.pulls).toBe(0);
	});

	test("a body growing past the cap while read is cancelled and fails", async () => {
		const body = trackedBody(Array.from({ length: 11 }, () => MIB));
		stubFetch(() => new Response(body.stream));
		const { result, errors } = await paneRead();
		expect(result).toEqual({ ok: false });
		expect(errors).toEqual([`Error: upstream body over ${PANE_MAX} bytes`]);
		expect(body.cancelled).toBe(true);
	});

	test("a body within the cap comes back whole, multibyte text split across chunks intact", async () => {
		const bytes = new TextEncoder().encode('{"text":"가나다"}');
		const body = trackedBody([bytes.slice(0, 10), bytes.slice(10)]);
		stubFetch(() => new Response(body.stream, { status: 200 }));
		const { result, errors } = await paneRead();
		expect(result).toEqual({ ok: true, status: 200, body: '{"text":"가나다"}' });
		expect(errors).toEqual([]);
	});
});

describe("capped body read: Access JWKS", () => {
	test("a declared length past the cap is refused unread and the login is jwks_unavailable", async () => {
		const body = trackedBody([MIB]);
		stubFetch(() => new Response(body.stream, { headers: { "content-length": String(JWKS_MAX + 1) } }));
		expect(await accessLogin()).toEqual({ ok: false, status: 401, error: "jwks_unavailable" });
		expect(body.pulls).toBe(0);
	});

	test("a body growing past the cap while read is cancelled and the login is jwks_unavailable", async () => {
		const body = trackedBody([MIB, new Uint8Array(1).fill(0x61)]);
		stubFetch(() => new Response(body.stream));
		expect(await accessLogin()).toEqual({ ok: false, status: 401, error: "jwks_unavailable" });
		expect(body.cancelled).toBe(true);
	});

	test("a key set within the cap is read and used (no matching kid → unknown_jwt_kid)", async () => {
		stubFetch(() => Response.json({ keys: [] }));
		expect(await accessLogin()).toEqual({ ok: false, status: 401, error: "unknown_jwt_kid" });
	});
});

describe("readCappedText: the error text names its source", () => {
	test("declared past the cap → `<label> body too large: <n> bytes`, nothing read", async () => {
		const body = trackedBody([MIB]);
		const res = new Response(body.stream, { headers: { "content-length": String(JWKS_MAX + 1) } });
		await expect(readCappedText(res, JWKS_MAX, "jwks")).rejects.toThrow(`jwks body too large: ${JWKS_MAX + 1} bytes`);
		expect(body.pulls).toBe(0);
	});

	test("grown past the cap while read → `<label> body over <max> bytes`, reader cancelled", async () => {
		const body = trackedBody([MIB, new Uint8Array(1).fill(0x61)]);
		await expect(readCappedText(new Response(body.stream), JWKS_MAX, "jwks")).rejects.toThrow(
			`jwks body over ${JWKS_MAX} bytes`,
		);
		expect(body.cancelled).toBe(true);
	});

	test("exactly at the cap → the body as text", async () => {
		const body = trackedBody([MIB]);
		expect(await readCappedText(new Response(body.stream), JWKS_MAX, "jwks")).toBe("a".repeat(JWKS_MAX));
	});
});
