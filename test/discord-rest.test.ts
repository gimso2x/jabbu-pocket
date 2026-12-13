import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import { DiscordRest } from "../src/discord/rest";
import { deliveryNonce, UPLOAD_LIMIT_BYTES } from "../src/discord/transport";

// Not a real token: assembled at runtime so no token-shaped literal sits in the repo.
const TOKEN = ["TEST", "discord", "token"].join(".");
const CHANNEL = "111111111111111111";

interface SeenRequest {
	method: string;
	path: string;
	search: string;
	headers: Headers;
	body: string;
	/** Multipart parts by field name (uploads only). */
	parts: Map<string, unknown> | undefined;
}

interface Server {
	base: string;
	seen: SeenRequest[];
	respond: (req: SeenRequest) => Response;
	stop(): void;
}

let server: Server | undefined;
let tmp: string | undefined;

afterEach(() => {
	server?.stop();
	server = undefined;
	if (tmp !== undefined) rmSync(tmp, { recursive: true, force: true });
	tmp = undefined;
});

function startServer(respond: (req: SeenRequest) => Response = () => Response.json({ id: "900" })): Server {
	const seen: SeenRequest[] = [];
	const s: Server = {
		base: "",
		seen,
		respond,
		stop: () => {},
	};
	const bun = Bun.serve({
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const isForm = (req.headers.get("content-type") ?? "").startsWith("multipart/form-data");
			const parts = isForm ? new Map<string, unknown>((await req.formData()).entries()) : undefined;
			const body = isForm ? "" : await req.text();
			const entry: SeenRequest = {
				method: req.method,
				path: url.pathname,
				search: url.search,
				headers: req.headers,
				body,
				parts,
			};
			seen.push(entry);
			return s.respond(entry);
		},
	});
	s.base = `http://localhost:${bun.port}/api/v10`;
	s.stop = () => {
		void bun.stop(true);
	};
	return s;
}

function rest(base: string, now: () => number = () => 0): DiscordRest {
	return new DiscordRest({ token: TOKEN, baseUrl: base, now });
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
}

describe("DiscordRest", () => {
	test("every request carries the bot authorization and the DiscordBot user agent", async () => {
		server = startServer();
		const created = await rest(server.base).createMessage({
			channelId: CHANNEL,
			content: "안녕",
			messageReference: { messageId: "222222222222222222" },
			allowedMentions: { parse: [] },
		});
		expect(created).toEqual({ id: "900" });
		const req = server.seen[0];
		if (req === undefined) throw new Error("no request");
		expect(req.method).toBe("POST");
		expect(req.path).toBe(`/api/v10/channels/${CHANNEL}/messages`);
		expect(req.headers.get("authorization")).toBe(`Bot ${TOKEN}`);
		expect(req.headers.get("user-agent")).toStartWith("DiscordBot (");
		expect(JSON.parse(req.body)).toEqual({
			content: "안녕",
			message_reference: { message_id: "222222222222222222", fail_if_not_exists: false },
			allowed_mentions: { parse: [] },
		});
	});

	test("a fetch failure keeps the method, route family and cause", async () => {
		const failure = new DOMException("The operation timed out", "TimeoutError");
		const fetchImpl = (() => Promise.reject(failure)) as unknown as typeof fetch;
		const client = new DiscordRest({ token: TOKEN, baseUrl: "http://discord.invalid", fetchImpl, now: () => 1_000 });
		const error = await caught(client.createMessage({ channelId: CHANNEL, content: "hi" }));
		expect(error).toBeInstanceOf(DiscordCallError);
		expect((error as DiscordCallError).message).toBe(
			"discord request failed: POST /channels: TimeoutError: The operation timed out",
		);
		expect((error as DiscordCallError).cause).toBe(failure);
	});

	test("a body that fails to read is an ambiguous error, never an empty body", async () => {
		const failing = () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.error(new Error("connection reset"));
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		const fetchImpl = (async () => failing()) as unknown as typeof fetch;
		const client = new DiscordRest({ token: TOKEN, baseUrl: "http://discord.invalid", fetchImpl, now: () => 1_000 });
		const created = await caught(client.createMessage({ channelId: CHANNEL, content: "hi" }));
		expect(created).toBeInstanceOf(DiscordCallError);
		expect((created as DiscordCallError).kind).toBe("ambiguous");
		expect((created as DiscordCallError).message).toContain("body unreadable");
		expect((created as DiscordCallError).cause).toBeInstanceOf(Error);
		// A void call must not report success when its response was never read.
		const edited = await caught(client.editMessage({ channelId: CHANNEL, messageId: "2", content: "x" }));
		expect(edited).toBeInstanceOf(DiscordCallError);
		expect((edited as DiscordCallError).message).toContain("body unreadable");
	});

	test("a body over the cap is rejected instead of buffered", async () => {
		const oversized = "x".repeat(2 * 1024 * 1024 + 1);
		const byLength = (async () => new Response(oversized, { status: 200 })) as unknown as typeof fetch;
		const client = new DiscordRest({
			token: TOKEN,
			baseUrl: "http://discord.invalid",
			fetchImpl: byLength,
			now: () => 1_000,
		});
		const declared = await caught(client.createMessage({ channelId: CHANNEL, content: "hi" }));
		expect(declared).toBeInstanceOf(DiscordCallError);
		expect((declared as DiscordCallError).message).toContain("over 2097152 bytes");
		// A declared Content-Length past the cap is refused before any byte is read.
		const lying = (async () =>
			new Response("small", { status: 200, headers: { "content-length": "99999999" } })) as unknown as typeof fetch;
		const liar = new DiscordRest({
			token: TOKEN,
			baseUrl: "http://discord.invalid",
			fetchImpl: lying,
			now: () => 1_000,
		});
		const refused = await caught(liar.createMessage({ channelId: CHANNEL, content: "hi" }));
		expect(refused).toBeInstanceOf(DiscordCallError);
		expect((refused as DiscordCallError).message).toContain("too large");
		// And without a Content-Length the streaming read still stops at the cap.
		const streamed = (async () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("y".repeat(1024 * 1024)));
						controller.enqueue(new TextEncoder().encode("y".repeat(1024 * 1024)));
						controller.enqueue(new TextEncoder().encode("y"));
						controller.close();
					},
				}),
				{ status: 200 },
			)) as unknown as typeof fetch;
		const streaming = new DiscordRest({
			token: TOKEN,
			baseUrl: "http://discord.invalid",
			fetchImpl: streamed,
			now: () => 1_000,
		});
		const undeclared = await caught(streaming.createMessage({ channelId: CHANNEL, content: "hi" }));
		expect(undeclared).toBeInstanceOf(DiscordCallError);
		expect((undeclared as DiscordCallError).message).toContain("over 2097152 bytes");
	});

	test("patchCurrentUser PATCHes the global display name onto /users/@me", async () => {
		server = startServer();
		await rest(server.base).patchCurrentUser({ displayName: "bot-a" });
		const req = server.seen[0];
		if (req === undefined) throw new Error("no request");
		expect(req.method).toBe("PATCH");
		expect(req.path).toBe("/api/v10/users/@me");
		expect(req.headers.get("authorization")).toBe(`Bot ${TOKEN}`);
		expect(JSON.parse(req.body)).toEqual({ display_name: "bot-a" });
	});

	test("getCurrentApplication reads the bot's app record; fields it lacks stay undefined", async () => {
		let full = true;
		server = startServer((req) => {
			if (req.method === "GET" && req.path.endsWith("/oauth2/applications/@me"))
				return full
					? Response.json({ id: "900", flags: (1 << 18) | (1 << 19), interactions_endpoint_url: "" })
					: Response.json({ id: "900" });
			return Response.json({ id: "900" });
		});
		const client = rest(server.base);
		// An empty endpoint URL is a value, not an absence: the preflight warning depends on it.
		expect(await client.getCurrentApplication()).toEqual({ flags: (1 << 18) | (1 << 19), interactionsEndpointUrl: "" });
		full = false;
		// A stub answer with neither field still counts as an answer.
		expect(await client.getCurrentApplication()).toEqual({ flags: undefined, interactionsEndpointUrl: undefined });
		expect(server.seen.map((r) => `${r.method} ${r.path}`)).toEqual([
			"GET /api/v10/oauth2/applications/@me",
			"GET /api/v10/oauth2/applications/@me",
		]);
	});

	test("reaction emoji are URL-encoded into the path; edit, delete, threads and history hit their routes", async () => {
		server = startServer((req) => {
			if (req.method === "GET" && req.path.endsWith("/messages")) return Response.json([]);
			if (req.method === "GET")
				return Response.json({ id: CHANNEL, type: 11, parent_id: "5", guild_id: "6", name: "스레드", topic: 9 });
			if (req.path.endsWith("/threads")) return Response.json({ id: "333" });
			return new Response(null, { status: 204 });
		});
		const client = rest(server.base);
		await client.addReaction({ channelId: CHANNEL, messageId: "2", emoji: "👀" });
		await client.removeReaction({ channelId: CHANNEL, messageId: "2", emoji: "👀" });
		await client.editMessage({ channelId: CHANNEL, messageId: "2", content: "x", components: [] });
		await client.deleteMessage({ channelId: CHANNEL, messageId: "2" });
		expect(await client.startThread({ channelId: CHANNEL, messageId: "2", name: "질문" })).toEqual({ id: "333" });
		expect(await client.getChannel(CHANNEL)).toEqual({
			id: CHANNEL,
			type: 11,
			parentId: "5",
			guildId: "6",
			name: "스레드",
		});
		expect(await client.listMessages({ channelId: CHANNEL, after: "10", limit: 100 })).toEqual([]);
		const encoded = encodeURIComponent("👀");
		expect(server.seen.map((r) => `${r.method} ${r.path}${r.search}`)).toEqual([
			`PUT /api/v10/channels/${CHANNEL}/messages/2/reactions/${encoded}/@me`,
			`DELETE /api/v10/channels/${CHANNEL}/messages/2/reactions/${encoded}/@me`,
			`PATCH /api/v10/channels/${CHANNEL}/messages/2`,
			`DELETE /api/v10/channels/${CHANNEL}/messages/2`,
			`POST /api/v10/channels/${CHANNEL}/messages/2/threads`,
			`GET /api/v10/channels/${CHANNEL}`,
			`GET /api/v10/channels/${CHANNEL}/messages?after=10&limit=100`,
		]);
		expect(JSON.parse(server.seen[2]?.body ?? "")).toEqual({ content: "x", components: [] });
		expect(JSON.parse(server.seen[4]?.body ?? "")).toEqual({ name: "질문", auto_archive_duration: 1440 });
	});

	test("listMessages with a non-numeric id throws a classified DiscordCallError, not a raw TypeError (r64 r-lists F8)", async () => {
		server = startServer(() =>
			Response.json([
				{ id: "123", content: "ok" },
				{ id: "not-a-snowflake", content: "?" },
			]),
		);
		const client = rest(server.base);
		const error = await caught(client.listMessages({ channelId: CHANNEL }));
		expect(error).toBeInstanceOf(DiscordCallError);
		expect((error as DiscordCallError).kind).toBe("definitive");
		expect((error as Error).message).toContain("non-numeric id: not-a-snowflake");
	});

	test("a later 429 on the same route does not shorten the block a longer one already set", async () => {
		const waits: Array<(res: Response) => void> = [];
		let wire = 0;
		const fetchImpl = (() => {
			wire++;
			return new Promise<Response>((resolve) => waits.push(resolve));
		}) as unknown as typeof fetch;
		let now = 1_000;
		const client = new DiscordRest({ token: TOKEN, baseUrl: "http://discord.invalid", fetchImpl, now: () => now });
		const first = caught(client.createMessage({ channelId: CHANNEL, content: "a" }));
		const second = caught(client.createMessage({ channelId: CHANNEL, content: "b" }));
		await Promise.resolve();
		expect(wire).toBe(2);
		waits[0]?.(Response.json({ retry_after: 60 }, { status: 429 }));
		await first;
		waits[1]?.(Response.json({ retry_after: 1 }, { status: 429 }));
		await second;
		expect(client.blockedUntil()).toBe(61_000);
		now = 31_000;
		const third = await caught(client.createMessage({ channelId: CHANNEL, content: "c" }));
		expect(third).toBeInstanceOf(DiscordRateLimitedError);
		expect((third as DiscordRateLimitedError).retryAfterMs).toBe(30_000);
		expect(wire).toBe(2);
	});

	test("a remaining=0 success that arrives after a longer 429 does not shorten the block, in either order", async () => {
		const spent = () =>
			Response.json({ id: "9" }, { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "1" } });
		for (const successFirst of [false, true]) {
			const waits: Array<(res: Response) => void> = [];
			const fetchImpl = (() => new Promise<Response>((resolve) => waits.push(resolve))) as unknown as typeof fetch;
			const client = new DiscordRest({ token: TOKEN, baseUrl: "http://discord.invalid", fetchImpl, now: () => 1_000 });
			const limited = caught(client.createMessage({ channelId: CHANNEL, content: "a" }));
			const ok = client.createMessage({ channelId: CHANNEL, content: "b" });
			await Promise.resolve();
			const answers = [
				() => waits[0]?.(Response.json({ retry_after: 30 }, { status: 429 })),
				() => waits[1]?.(spent()),
			];
			for (const answer of successFirst ? answers.reverse() : answers) {
				answer();
				await Promise.resolve();
			}
			await Promise.all([limited, ok]);
			expect(client.blockedUntil()).toBe(31_000);
		}
	});

	test("keeping a longer block leaves other route keys, and a 429 on another route, on their own deadlines", async () => {
		const waits: Array<(res: Response) => void> = [];
		const fetchImpl = (() => new Promise<Response>((resolve) => waits.push(resolve))) as unknown as typeof fetch;
		const client = new DiscordRest({ token: TOKEN, baseUrl: "http://discord.invalid", fetchImpl, now: () => 1_000 });
		const calls = [
			caught(client.createMessage({ channelId: CHANNEL, content: "a" })),
			caught(client.createMessage({ channelId: CHANNEL, content: "b" })),
			caught(client.editMessage({ channelId: CHANNEL, messageId: "5", content: "c" })),
		];
		await Promise.resolve();
		waits[0]?.(Response.json({ retry_after: 60 }, { status: 429 }));
		waits[1]?.(Response.json({ retry_after: 1 }, { status: 429 }));
		waits[2]?.(Response.json({ retry_after: 2 }, { status: 429 }));
		await Promise.all(calls);
		const post = await caught(client.createMessage({ channelId: CHANNEL, content: "d" }));
		const edit = await caught(client.editMessage({ channelId: CHANNEL, messageId: "5", content: "e" }));
		expect((post as DiscordRateLimitedError).retryAfterMs).toBe(60_000);
		expect((edit as DiscordRateLimitedError).retryAfterMs).toBe(2_000);
	});

	test("a later global 429 does not shorten a longer global block", async () => {
		const waits: Array<(res: Response) => void> = [];
		const fetchImpl = (() => new Promise<Response>((resolve) => waits.push(resolve))) as unknown as typeof fetch;
		const client = new DiscordRest({ token: TOKEN, baseUrl: "http://discord.invalid", fetchImpl, now: () => 1_000 });
		const first = caught(client.createMessage({ channelId: CHANNEL, content: "a" }));
		const second = caught(client.createMessage({ channelId: "222222222222222222", content: "b" }));
		await Promise.resolve();
		waits[0]?.(Response.json({ retry_after: 30, global: true }, { status: 429 }));
		await first;
		waits[1]?.(Response.json({ retry_after: 2, global: true }, { status: 429 }));
		await second;
		expect(client.blockedUntil()).toBe(31_000);
	});

	test("a success response that arrives after a 429 does not lift the block", async () => {
		let release: (res: Response) => void = () => {};
		const slow = new Promise<Response>((resolve) => {
			release = resolve;
		});
		let calls = 0;
		const fetchImpl = (() => {
			calls++;
			return calls === 1 ? slow : Promise.resolve(Response.json({ retry_after: 10 }, { status: 429 }));
		}) as unknown as typeof fetch;
		const client = new DiscordRest({ token: TOKEN, baseUrl: "http://discord.invalid", fetchImpl, now: () => 1_000 });
		const first = client.createMessage({ channelId: CHANNEL, content: "slow" });
		expect(await caught(client.createMessage({ channelId: CHANNEL, content: "limited" }))).toBeInstanceOf(
			DiscordRateLimitedError,
		);
		release(Response.json({ id: "900" }));
		await first;
		expect(client.blockedUntil()).toBe(11_000);
		expect(await caught(client.createMessage({ channelId: CHANNEL, content: "again" }))).toBeInstanceOf(
			DiscordRateLimitedError,
		);
		expect(calls).toBe(2);
	});

	test("Remaining 0 with Reset-After blocks the same route locally until the reset passes", async () => {
		let clock = 1_000;
		server = startServer(
			() =>
				new Response(JSON.stringify({ id: "900" }), {
					headers: {
						"content-type": "application/json",
						"x-ratelimit-remaining": "0",
						"x-ratelimit-reset-after": "2.5",
						"x-ratelimit-bucket": "abc",
					},
				}),
		);
		const client = rest(server.base, () => clock);
		await client.createMessage({ channelId: CHANNEL, content: "1" });
		expect(client.blockedUntil()).toBe(3_500);
		const blocked = await caught(client.createMessage({ channelId: CHANNEL, content: "2" }));
		expect(blocked).toBeInstanceOf(DiscordRateLimitedError);
		expect((blocked as DiscordRateLimitedError).retryAfterMs).toBe(2_500);
		expect(server.seen).toHaveLength(1);
		// Another route is not blocked.
		await client.createMessage({ channelId: "222222222222222222", content: "other" });
		expect(server.seen).toHaveLength(2);
		clock = 3_500;
		await client.createMessage({ channelId: CHANNEL, content: "3" });
		expect(server.seen).toHaveLength(3);
	});

	test("429 retry_after (body) and Retry-After (header) become retryAfterMs", async () => {
		let mode: "body" | "header" = "body";
		server = startServer(() =>
			mode === "body"
				? Response.json({ message: "You are being rate limited.", retry_after: 1.5, global: false }, { status: 429 })
				: new Response("slow down", { status: 429, headers: { "retry-after": "2" } }),
		);
		let clock = 0;
		const client = rest(server.base, () => clock);
		const fromBody = await caught(client.createMessage({ channelId: CHANNEL, content: "a" }));
		expect(fromBody).toBeInstanceOf(DiscordRateLimitedError);
		expect((fromBody as DiscordRateLimitedError).retryAfterMs).toBe(1_500);
		clock = 10_000;
		mode = "header";
		const fromHeader = await caught(client.createMessage({ channelId: CHANNEL, content: "b" }));
		expect(fromHeader).toBeInstanceOf(DiscordRateLimitedError);
		expect((fromHeader as DiscordRateLimitedError).retryAfterMs).toBe(2_000);
		expect(server.seen).toHaveLength(2);
	});

	test("r50 F3: a 429 with retry_after 0 falls through to the doubled-wait fallback instead of parking nothing", async () => {
		server = startServer(() =>
			Response.json({ message: "You are being rate limited.", retry_after: 0 }, { status: 429 }),
		);
		const client = rest(server.base, () => 0);
		const limited = await caught(client.createMessage({ channelId: CHANNEL, content: "a" }));
		expect(limited).toBeInstanceOf(DiscordRateLimitedError);
		expect((limited as DiscordRateLimitedError).retryAfterMs).toBe(1_000);
		expect(client.blockedUntil()).toBe(1_000);
		// And a remaining=0 success with reset-after 0 records no block.
		const fetchImpl = (async () =>
			new Response(JSON.stringify({ id: "900" }), {
				headers: {
					"content-type": "application/json",
					"x-ratelimit-remaining": "0",
					"x-ratelimit-reset-after": "0",
				},
			})) as unknown as typeof fetch;
		const unblocked = new DiscordRest({
			token: TOKEN,
			baseUrl: "http://discord.invalid",
			fetchImpl,
			now: () => 1_000,
		});
		await unblocked.createMessage({ channelId: CHANNEL, content: "b" });
		expect(unblocked.blockedCount()).toBe(0);
	});

	test("expired route blocks are pruned on the next request instead of piling up", async () => {
		let clock = 1_000;
		let calls = 0;
		const fetchImpl = (async () => {
			calls += 1;
			return calls === 1
				? Response.json({ message: "You are being rate limited.", retry_after: 10, global: false }, { status: 429 })
				: Response.json({ id: "900" });
		}) as unknown as typeof fetch;
		const client = new DiscordRest({ token: TOKEN, baseUrl: "http://discord.invalid", fetchImpl, now: () => clock });
		// An interaction ACK has a unique route key (id + token stay whole), so its block is the pile-up case.
		const limited = await caught(
			client.respondInteraction({ interactionId: "77", token: "itok", response: { type: 6 } }),
		);
		expect(limited).toBeInstanceOf(DiscordRateLimitedError);
		expect(client.blockedCount()).toBe(1);
		clock = 11_000;
		await client.createMessage({ channelId: "222222222222222222", content: "other" });
		expect(calls).toBe(2);
		expect(client.blockedCount()).toBe(0);
	});

	test("a 429 with no retry_after anywhere doubles the route's last wait, capped at 60 s", async () => {
		let clock = 0;
		const fetchImpl = (async () => new Response("slow down", { status: 429 })) as unknown as typeof fetch;
		const client = new DiscordRest({ token: TOKEN, baseUrl: "http://discord.invalid", fetchImpl, now: () => clock });
		const waits: number[] = [];
		for (let i = 0; i < 8; i++) {
			const error = await caught(client.createMessage({ channelId: CHANNEL, content: "x" }));
			expect(error).toBeInstanceOf(DiscordRateLimitedError);
			const wait = (error as DiscordRateLimitedError).retryAfterMs;
			waits.push(wait);
			clock += wait;
		}
		expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
	});

	test("huge retry_after and x-ratelimit-reset-after values are capped at 24 h and never overflow to Infinity", async () => {
		let mode: "e308" | "e9" | "inf" | "header" = "e308";
		server = startServer(() => {
			if (mode === "e308") return Response.json({ retry_after: 1e308 }, { status: 429 });
			if (mode === "e9") return Response.json({ retry_after: 1e9 }, { status: 429 });
			if (mode === "inf") return new Response("slow down", { status: 429, headers: { "retry-after": "Infinity" } });
			return new Response(JSON.stringify({ id: "900" }), {
				headers: {
					"content-type": "application/json",
					"x-ratelimit-remaining": "0",
					"x-ratelimit-reset-after": "1e308",
				},
			});
		});
		let clock = 1_000;
		const client = rest(server.base, () => clock);
		const capMs = 86_400_000;

		const e308 = await caught(client.createMessage({ channelId: CHANNEL, content: "a" }));
		expect(e308).toBeInstanceOf(DiscordRateLimitedError);
		expect((e308 as DiscordRateLimitedError).retryAfterMs).toBe(capMs);
		expect(Number.isFinite(client.blockedUntil())).toBe(true);
		expect(client.blockedUntil()).toBe(1_000 + capMs);

		clock += capMs + 1;
		mode = "e9";
		const e9 = await caught(client.createMessage({ channelId: CHANNEL, content: "b" }));
		expect((e9 as DiscordRateLimitedError).retryAfterMs).toBe(capMs);

		clock += capMs + 1;
		mode = "inf";
		const inf = await caught(client.createMessage({ channelId: CHANNEL, content: "c" }));
		expect((inf as DiscordRateLimitedError).retryAfterMs).toBe(1_000);

		clock += 1_001;
		mode = "header";
		await client.createMessage({ channelId: CHANNEL, content: "d" });
		expect(client.blockedUntil()).toBe(clock + capMs);
	});

	test("400/401/403/404 are definitive and never retried; 500 is ambiguous", async () => {
		let status = 400;
		server = startServer(() => Response.json({ message: "nope", code: 50001 }, { status }));
		const client = rest(server.base);
		for (const code of [400, 401, 403, 404]) {
			status = code;
			const before = server.seen.length;
			const error = await caught(client.createMessage({ channelId: CHANNEL, content: "x" }));
			expect(error).toBeInstanceOf(DiscordCallError);
			expect((error as DiscordCallError).kind).toBe("definitive");
			expect((error as DiscordCallError).status).toBe(code);
			expect((error as DiscordCallError).code).toBe(50001);
			expect(server.seen.length - before).toBe(1);
		}
		status = 500;
		const before = server.seen.length;
		const error = await caught(client.createMessage({ channelId: CHANNEL, content: "x" }));
		expect((error as DiscordCallError).kind).toBe("ambiguous");
		expect(server.seen.length - before).toBe(1);
	});

	test("a network error is ambiguous", async () => {
		const gone = startServer();
		const base = gone.base;
		gone.stop();
		const error = await caught(rest(base).createMessage({ channelId: CHANNEL, content: "x" }));
		expect(error).toBeInstanceOf(DiscordCallError);
		expect((error as DiscordCallError).kind).toBe("ambiguous");
	});

	test("content over 2000 characters fails before any request", async () => {
		server = startServer();
		const client = rest(server.base);
		const error = await caught(client.createMessage({ channelId: CHANNEL, content: "a".repeat(2001) }));
		expect(error).toBeInstanceOf(DiscordCallError);
		expect((error as DiscordCallError).kind).toBe("definitive");
		await expect(client.editMessage({ channelId: CHANNEL, messageId: "1", content: "b".repeat(2001) })).rejects.toThrow(
			"2000",
		);
		expect(server.seen).toHaveLength(0);
		await client.createMessage({ channelId: CHANNEL, content: "a".repeat(2000) });
		expect(server.seen).toHaveLength(1);
	});

	test("upload sends files[0] and payload_json with the attachment entry", async () => {
		server = startServer(() => Response.json({ id: "901" }));
		tmp = mkdtempSync(join(tmpdir(), "discord-rest-"));
		const filePath = join(tmp, "report.md");
		writeFileSync(filePath, "# 보고서\n");
		const result = await rest(server.base).uploadFile({
			channelId: CHANNEL,
			filePath,
			content: "보고서입니다",
			messageReference: { messageId: "222222222222222222" },
			allowedMentions: { parse: [] },
		});
		expect(result).toEqual({ id: "901" });
		const parts = server.seen[0]?.parts;
		if (parts === undefined) throw new Error("no multipart request");
		const file = parts.get("files[0]");
		expect(file).toBeInstanceOf(Blob);
		expect((file as File).name).toBe("report.md");
		expect(await (file as File).text()).toBe("# 보고서\n");
		expect(JSON.parse(String(parts.get("payload_json")))).toEqual({
			content: "보고서입니다",
			attachments: [{ id: 0, filename: "report.md" }],
			message_reference: { message_id: "222222222222222222", fail_if_not_exists: false },
			allowed_mentions: { parse: [] },
		});
	});

	test("a large upload outlives the default timeout while bytes are flowing", async () => {
		tmp = mkdtempSync(join(tmpdir(), "discord-rest-"));
		const filePath = join(tmp, "slow.bin");
		writeFileSync(filePath, Buffer.alloc(128 * 1024, 1));
		let seenSignal: AbortSignal | undefined;
		const fetchImpl = ((_url: string, init: { signal: AbortSignal }) => {
			seenSignal = init.signal;
			return new Promise((_resolve, reject) => {
				init.signal.addEventListener(
					"abort",
					() => reject(new DOMException("The operation timed out", "TimeoutError")),
					{ once: true },
				);
			});
		}) as unknown as typeof fetch;
		// A 50 ms base deadline with a 128 KiB file: the size-proportional deadline is 500 ms.
		const client = new DiscordRest({ token: TOKEN, baseUrl: "http://discord.invalid", fetchImpl, timeoutMs: 50 });
		const uploading = client.uploadFile({ channelId: CHANNEL, filePath });
		// sleep-ok: the wait proves the 50 ms base deadline did not fire for this upload.
		await Bun.sleep(120);
		expect(seenSignal?.aborted).toBe(false);
		const error = await caught(uploading);
		expect(error).toBeInstanceOf(DiscordCallError);
		expect((error as DiscordCallError).kind).toBe("ambiguous");
	});

	test("a file over 25 MiB fails before any request", async () => {
		server = startServer();
		tmp = mkdtempSync(join(tmpdir(), "discord-rest-"));
		const filePath = join(tmp, "big.bin");
		writeFileSync(filePath, "");
		truncateSync(filePath, UPLOAD_LIMIT_BYTES + 1);
		const error = await caught(rest(server.base).uploadFile({ channelId: CHANNEL, filePath }));
		expect(error).toBeInstanceOf(DiscordCallError);
		expect((error as DiscordCallError).kind).toBe("definitive");
		expect(String(error)).toContain("25 MiB");
		expect(server.seen).toHaveLength(0);
	});

	test("a global 429 blocks bot routes but not interaction routes", async () => {
		server = startServer((req) => {
			if (req.path.endsWith("/messages")) return Response.json({ retry_after: 5, global: true }, { status: 429 });
			return new Response(null, { status: 204 });
		});
		const client = new DiscordRest({ token: TOKEN, baseUrl: server.base, now: () => 0 });
		const first = await caught(client.createMessage({ channelId: CHANNEL, content: "a" }));
		expect((first as DiscordRateLimitedError).global).toBe(true);
		const blocked = await caught(client.createMessage({ channelId: "222222222222222222", content: "b" }));
		expect(blocked).toBeInstanceOf(DiscordRateLimitedError);
		expect((blocked as DiscordRateLimitedError).retryAfterMs).toBe(5_000);
		expect(server.seen).toHaveLength(1);
		await client.respondInteraction({ interactionId: "77", token: "itok-secret", response: { type: 6 } });
		expect(server.seen).toHaveLength(2);
	});

	test("interaction callback uses the interaction route", async () => {
		server = startServer(() => new Response(null, { status: 204 }));
		const client = new DiscordRest({ token: TOKEN, baseUrl: server.base });
		await client.respondInteraction({ interactionId: "77", token: "itok", response: { type: 6 } });
		expect(server.seen.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /api/v10/interactions/77/itok/callback"]);
		expect(JSON.parse(server.seen[0]?.body ?? "")).toEqual({ type: 6 });
	});

	test("a nonce rides in the create payload with enforce_nonce; without one the payload gains no nonce key", async () => {
		server = startServer();
		const client = rest(server.base);
		await client.createMessage({ channelId: CHANNEL, content: "1", nonce: "abc123" });
		await client.createMessage({ channelId: CHANNEL, content: "2" });
		expect(JSON.parse(server.seen[0]?.body ?? "")).toEqual({
			content: "1",
			nonce: "abc123",
			enforce_nonce: true,
		});
		expect(JSON.parse(server.seen[1]?.body ?? "")).toEqual({ content: "2" });
	});

	test("upload carries the nonce in payload_json inside the multipart body", async () => {
		server = startServer(() => Response.json({ id: "902" }));
		tmp = mkdtempSync(join(tmpdir(), "discord-rest-"));
		const filePath = join(tmp, "a.txt");
		writeFileSync(filePath, "x");
		await rest(server.base).uploadFile({ channelId: CHANNEL, filePath, content: "c", nonce: "def456" });
		const payload = JSON.parse(String(server.seen[0]?.parts?.get("payload_json")));
		expect(payload).toEqual({
			content: "c",
			attachments: [{ id: 0, filename: "a.txt" }],
			nonce: "def456",
			enforce_nonce: true,
		});
	});

	test("followupInteraction posts to the webhook route with content and flags", async () => {
		server = startServer(() => Response.json({ id: "903" }));
		await rest(server.base).followupInteraction({
			applicationId: "600000000000000000",
			token: "itok-follow",
			content: "다시 눌러 주세요",
			flags: 64,
		});
		expect(server.seen.map((r) => `${r.method} ${r.path}`)).toEqual([
			"POST /api/v10/webhooks/600000000000000000/itok-follow",
		]);
		expect(JSON.parse(server.seen[0]?.body ?? "")).toEqual({ content: "다시 눌러 주세요", flags: 64 });
	});

	test("a same deliveryId:part yields the same nonce; another part or delivery differs", () => {
		expect(deliveryNonce("42:0")).toBe(deliveryNonce("42:0"));
		expect(deliveryNonce("42:0")).toMatch(/^[0-9a-f]{24}$/);
		expect(deliveryNonce("42:0")).not.toBe(deliveryNonce("42:1"));
		expect(deliveryNonce("42:0")).not.toBe(deliveryNonce("43:0"));
	});
});
