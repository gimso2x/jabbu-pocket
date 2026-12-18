import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Glob, type ServerWebSocket } from "bun";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import type { MessageRef } from "../src/channel/port";
import { DiscordChannel } from "../src/discord/channel";
import { toDiscordEmoji, UnknownEmojiError } from "../src/discord/emoji";
import { ReactionPacer } from "../src/discord/reaction-pacer";
import { DiscordRest } from "../src/discord/rest";
import { routeKey } from "../src/discord/rest-route";
import { DiscordSocketTransport } from "../src/discord/socket-transport";
import { FileFakeDiscordTransport } from "../src/discord/test-transport";
import {
	DiscordGatewayFatalError,
	type DiscordHandlers,
	type DiscordInteraction,
	type DiscordMessageEvent,
	type DiscordTransport,
	deliveryNonce,
	type RateLimitInfo,
	UPLOAD_LIMIT_BYTES,
} from "../src/discord/transport";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

describe("discord-rest", () => {
	// Not a real token: assembled at runtime so no token-shaped literal sits in the repo.
	const TOKEN = ["TEST", "discord", "token"].join(".");
	const CHANNEL = "111111111111111111";
	const OTHER_CHANNEL = "222222222222222222";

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

	afterEach(() => {
		server?.stop();
		server = undefined;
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
			expect(await client.getCurrentApplication()).toEqual({
				flags: (1 << 18) | (1 << 19),
				interactionsEndpointUrl: "",
			});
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
				const client = new DiscordRest({
					token: TOKEN,
					baseUrl: "http://discord.invalid",
					fetchImpl,
					now: () => 1_000,
				});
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
			await expect(
				client.editMessage({ channelId: CHANNEL, messageId: "1", content: "b".repeat(2001) }),
			).rejects.toThrow("2000");
			expect(server.seen).toHaveLength(0);
			await client.createMessage({ channelId: CHANNEL, content: "a".repeat(2000) });
			expect(server.seen).toHaveLength(1);
		});

		test("upload sends files[0] and payload_json with the attachment entry", async () => {
			server = startServer(() => Response.json({ id: "901" }));
			const result = await rest(server.base).uploadFile({
				channelId: CHANNEL,
				filename: "report.md",
				bytes: new TextEncoder().encode("# 보고서\n"),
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

		test("passes redirect: error on API fetch requests", async () => {
			let seenInit: RequestInit | undefined;
			const fetchImpl = ((_url: string, init?: RequestInit) => {
				seenInit = init;
				return Promise.resolve(Response.json({ id: "901" }));
			}) as unknown as typeof fetch;
			const client = new DiscordRest({ token: TOKEN, baseUrl: "http://discord.invalid", fetchImpl });
			await expect(client.createMessage({ channelId: CHANNEL, content: "hi" })).resolves.toEqual({ id: "901" });
			expect(seenInit?.redirect).toBe("error");
		});

		test("a large upload outlives the default timeout while bytes are flowing", async () => {
			const bytes = new Uint8Array(128 * 1024).fill(1);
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
			const uploading = client.uploadFile({ channelId: CHANNEL, filename: "slow.bin", bytes });
			// sleep-ok: the wait proves the 50 ms base deadline did not fire for this upload.
			await Bun.sleep(120);
			expect(seenSignal?.aborted).toBe(false);
			const error = await caught(uploading);
			expect(error).toBeInstanceOf(DiscordCallError);
			expect((error as DiscordCallError).kind).toBe("ambiguous");
		});

		test("a file over 25 MiB fails before any request", async () => {
			server = startServer();
			const bytes = new Uint8Array(UPLOAD_LIMIT_BYTES + 1);
			const error = await caught(rest(server.base).uploadFile({ channelId: CHANNEL, filename: "big.bin", bytes }));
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
			const bytes = new TextEncoder().encode("x");
			await rest(server.base).uploadFile({
				channelId: CHANNEL,
				filename: "a.txt",
				bytes,
				content: "c",
				nonce: "def456",
			});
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

	describe("reaction route key", () => {
		test("PUT and DELETE on a reaction share one key; other routes keep their method", () => {
			const put = routeKey("PUT", `/channels/${CHANNEL}/messages/5/reactions/%F0%9F%91%80/@me`);
			expect(routeKey("DELETE", `/channels/${CHANNEL}/messages/9/reactions/%F0%9F%91%80/@me`)).toBe(put);
			expect(routeKey("POST", `/channels/${CHANNEL}/messages`)).not.toBe(
				routeKey("GET", `/channels/${CHANNEL}/messages`),
			);
		});
	});

	describe("DiscordRest reaction bucket", () => {
		function setup() {
			const wire: string[] = [];
			let clock = 1_000_000;
			let spent = true;
			const fetchImpl = (async (url: string, init: { method: string }) => {
				wire.push(`${init.method} ${new URL(url).pathname}`);
				const headers: Record<string, string> = spent
					? { "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "2.5" }
					: { "x-ratelimit-remaining": "3" };
				return new Response(null, { status: 204, headers });
			}) as unknown as typeof fetch;
			const rest = new DiscordRest({ token: TOKEN, baseUrl: "http://discord.test/api", fetchImpl, now: () => clock });
			return {
				rest,
				wire,
				advance: (ms: number) => {
					clock += ms;
				},
				refill: () => {
					spent = false;
				},
				now: () => clock,
			};
		}
		const args = (channelId: string, messageId: string) => ({ channelId, messageId, emoji: "\u{1F440}" });

		test("a spent PUT blocks the immediate DELETE locally and the DELETE goes out once the reset passed", async () => {
			const t = setup();
			const info = await t.rest.addReaction(args(CHANNEL, "5"));
			expect(info).toEqual({ remaining: 0, resetAfterMs: 2_500 });
			expect(t.rest.blockedUntil()).toBe(t.now() + 2_500);
			const blocked = await t.rest.removeReaction(args(CHANNEL, "5")).catch((err: unknown) => err);
			expect(blocked).toBeInstanceOf(DiscordRateLimitedError);
			expect((blocked as DiscordRateLimitedError).retryAfterMs).toBe(2_500);
			expect(t.wire).toHaveLength(1);
			t.advance(2_501);
			t.refill();
			await t.rest.removeReaction(args(CHANNEL, "5"));
			expect(t.wire.map((line) => line.split(" ")[0])).toEqual(["PUT", "DELETE"]);
		});

		test("another channel's reactions are a different bucket and still go out", async () => {
			const t = setup();
			await t.rest.addReaction(args(CHANNEL, "5"));
			await t.rest.removeReaction(args(OTHER_CHANNEL, "6"));
			expect(t.wire).toHaveLength(2);
			expect(t.wire[1]).toContain(`/channels/${OTHER_CHANNEL}/`);
		});
	});

	describe("DiscordChannel.react pacing", () => {
		test("a DELETE after a spent PUT waits out the bucket through the pacer, then reaches the transport", async () => {
			let now = 10_000;
			const waits: number[] = [];
			const pacer = new ReactionPacer({ now: () => now }, async (ms) => {
				waits.push(ms);
				now += ms;
			});
			const transport = new FakeDiscordTransport();
			const order: string[] = [];
			const spent: RateLimitInfo = { remaining: 0, resetAfterMs: 1_500 };
			transport.addReaction = async (a) => {
				order.push(`add@${now}:${a.channelId}`);
				return spent;
			};
			transport.removeReaction = async (a) => {
				order.push(`remove@${now}:${a.channelId}`);
				return undefined;
			};
			const channel = new DiscordChannel(transport, { ownerUserId: "owner", reactionPacer: pacer });
			const ref: MessageRef = { platform: "discord", conversationId: CHANNEL, messageId: "77" };
			await channel.react(ref, "eyes", true);
			expect(waits).toEqual([]);
			await channel.react(ref, "eyes", false);
			expect(waits).toEqual([1_500]);
			expect(order).toEqual([`add@10000:${CHANNEL}`, `remove@11500:${CHANNEL}`]);
		});
	});

	describe("DiscordSocketTransport start with a fatal in flight", () => {
		let server: ReturnType<typeof Bun.serve> | undefined;
		let transport: DiscordSocketTransport | undefined;
		afterEach(async () => {
			await transport?.stop();
			void server?.stop(true);
			server = undefined;
			transport = undefined;
		});

		test("a gateway fatal during the display-name PATCH rejects start, frees the slot, and a later start works", async () => {
			const sockets: Array<ServerWebSocket<undefined>> = [];
			const patchSeen = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let patches = 0;
			let port = 0; // read by the handlers below, set once the server listens (they run only afterwards)
			const bun = Bun.serve<undefined>({
				port: 0,
				async fetch(req, s) {
					if (s.upgrade(req)) return undefined;
					const { pathname } = new URL(req.url);
					if (pathname.endsWith("/gateway/bot")) return Response.json({ url: `ws://localhost:${port}/gateway` });
					if (pathname.endsWith("/oauth2/applications/@me"))
						return Response.json({ id: "app-id", flags: (1 << 18) | (1 << 19) });
					if (req.method === "PATCH") {
						patches += 1;
						if (patches === 1) {
							patchSeen.resolve();
							await release.promise;
						}
					}
					return Response.json({ id: "bot" });
				},
				websocket: {
					open(ws) {
						sockets.push(ws);
						ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
					},
					message(ws, raw) {
						const frame = JSON.parse(String(raw)) as { op: number };
						if (frame.op === 2)
							ws.send(
								JSON.stringify({
									op: 0,
									t: "READY",
									s: 1,
									d: {
										v: 10,
										session_id: "s",
										resume_gateway_url: `ws://localhost:${port}/resume`,
										user: { id: "bot", bot: true },
										application: { id: "app-id" },
									},
								}),
							);
						if (frame.op === 1) ws.send(JSON.stringify({ op: 11 }));
					},
				},
			});
			port = bun.port ?? 0;
			server = bun;
			const fatal = Promise.withResolvers<DiscordGatewayFatalError>();
			const handlers: DiscordHandlers = { message: async () => {}, interaction: async () => {} };
			transport = new DiscordSocketTransport(
				{ botToken: TOKEN },
				{ baseUrl: `http://localhost:${port}/api/v10`, displayName: "bot-a", onFatal: fatal.resolve },
			);
			const started = transport.start(handlers).catch((err: unknown) => err);
			await patchSeen.promise;
			sockets[0]?.close(4004, "bad token");
			const seen = await fatal.promise;
			release.resolve();
			const outcome = await started;
			expect(outcome).toBe(seen);
			expect(outcome).toBeInstanceOf(DiscordGatewayFatalError);
			expect((outcome as DiscordGatewayFatalError).code).toBe(4004);
			expect(transport.connectionState().state).toBe("down");
			const second = await transport.start(handlers);
			expect(second).toEqual({ botUserId: "bot", applicationId: "app-id" });
			expect(sockets).toHaveLength(2);
		});
	});
});

describe("discord-fake-transport", () => {
	const CHANNEL = "111111111111111111";

	function recordingHandlers(): {
		handlers: DiscordHandlers;
		messages: DiscordMessageEvent[];
		interactions: DiscordInteraction[];
	} {
		const messages: DiscordMessageEvent[] = [];
		const interactions: DiscordInteraction[] = [];
		return {
			messages,
			interactions,
			handlers: {
				message: async (event) => {
					messages.push(event);
				},
				interaction: async (interaction) => {
					interactions.push(interaction);
				},
			},
		};
	}

	describe("FakeDiscordTransport contract", () => {
		test("start resolves the bot and application ids; posted message ids are numeric and strictly increasing", async () => {
			const fake = new FakeDiscordTransport({ botUserId: "500000000000000001", applicationId: "600000000000000001" });
			const started = await fake.start(recordingHandlers().handlers);
			expect(started).toEqual({ botUserId: "500000000000000001", applicationId: "600000000000000001" });
			const a = await fake.createMessage({ channelId: CHANNEL, content: "one" });
			const b = await fake.createMessage({ channelId: CHANNEL, content: "two" });
			const c = await fake.uploadFile({
				channelId: CHANNEL,
				filename: "x.txt",
				bytes: new Uint8Array(),
				content: "file",
			});
			for (const id of [a.id, b.id, c.id]) expect(id).toMatch(/^[0-9]+$/);
			expect(a.id).toBe("900000000000000001");
			expect(BigInt(b.id)).toBeGreaterThan(BigInt(a.id));
			expect(BigInt(c.id)).toBeGreaterThan(BigInt(b.id));
		});

		test("edit, delete, reactions, thread creation, upload and interaction replies land in the call log", async () => {
			const fake = new FakeDiscordTransport();
			await fake.start(recordingHandlers().handlers);
			const posted = await fake.createMessage({
				channelId: CHANNEL,
				content: "hi",
				messageReference: { messageId: "222222222222222222" },
				allowedMentions: { parse: [] },
			});
			await fake.editMessage({ channelId: CHANNEL, messageId: posted.id, content: "edited", components: [] });
			await fake.addReaction({ channelId: CHANNEL, messageId: posted.id, emoji: "👀" });
			await fake.removeReaction({ channelId: CHANNEL, messageId: posted.id, emoji: "👀" });
			const thread = await fake.startThread({ channelId: CHANNEL, messageId: posted.id, name: "질문" });
			await fake.uploadFile({
				channelId: thread.id,
				filename: "report.md",
				bytes: new TextEncoder().encode("r"),
				content: "보고서",
			});
			await fake.deleteMessage({ channelId: CHANNEL, messageId: posted.id });
			await fake.respondInteraction({ interactionId: "1", token: "tok", response: { type: 6 } });

			expect(fake.calls.map((call) => call.method)).toEqual([
				"createMessage",
				"editMessage",
				"addReaction",
				"removeReaction",
				"startThread",
				"uploadFile",
				"deleteMessage",
				"respondInteraction",
			]);
			expect(fake.calls[0]).toMatchObject({
				method: "createMessage",
				channelId: CHANNEL,
				content: "hi",
				messageReference: { messageId: "222222222222222222" },
				allowedMentions: { parse: [] },
				id: posted.id,
			});
			expect(fake.calls[1]).toMatchObject({
				method: "editMessage",
				messageId: posted.id,
				content: "edited",
				components: [],
			});
			expect(fake.calls[2]).toMatchObject({ method: "addReaction", messageId: posted.id, emoji: "👀" });
			expect(fake.calls[5]).toMatchObject({ method: "uploadFile", channelId: thread.id, filename: "report.md" });
			expect(fake.count("createMessage")).toBe(1);
		});

		test("a thread started from a message has the message's id and is a thread channel under the parent", async () => {
			const fake = new FakeDiscordTransport();
			fake.setChannel({ id: CHANNEL, type: 0, guildId: "333333333333333333" });
			const thread = await fake.startThread({ channelId: CHANNEL, messageId: "444444444444444444", name: "t" });
			expect(thread.id).toBe("444444444444444444");
			expect(await fake.getChannel(thread.id)).toEqual({
				id: "444444444444444444",
				type: 11,
				parentId: CHANNEL,
				guildId: "333333333333333333",
				name: "t",
			});
			expect(await fake.getChannel(CHANNEL)).toEqual({ id: CHANNEL, type: 0, guildId: "333333333333333333" });
		});

		test("an unknown channel is a definitive error; failNext queues one error for the method's next call", async () => {
			const fake = new FakeDiscordTransport();
			await expect(fake.getChannel("999")).rejects.toBeInstanceOf(DiscordCallError);
			fake.failNext.createMessage = [new DiscordCallError("ambiguous", "boom")];
			await expect(fake.createMessage({ channelId: CHANNEL, content: "x" })).rejects.toThrow("boom");
			expect((await fake.createMessage({ channelId: CHANNEL, content: "y" })).id).toMatch(/^[0-9]+$/);
			// A failed call is still in the log.
			expect(fake.count("createMessage")).toBe(2);
		});

		test("listMessages pages a canned history after a snowflake watermark, oldest first", async () => {
			const fake = new FakeDiscordTransport();
			const message = (id: string): DiscordMessageEvent => ({
				id,
				channel_id: CHANNEL,
				author: { id: "1" },
				content: id,
				type: 0,
			});
			fake.history.set(CHANNEL, [message("98"), message("100"), message("1000")]);
			const page = await fake.listMessages({ channelId: CHANNEL, after: "99", limit: 1 });
			expect(page.map((m) => m.id)).toEqual(["100"]);
			const rest = await fake.listMessages({ channelId: CHANNEL, after: "100" });
			expect(rest.map((m) => m.id)).toEqual(["1000"]);
		});

		test("a transient 503 is retried with the real default budget and the download lands", async () => {
			const fake = new FakeDiscordTransport();
			const dir = mkdtempSync(join(tmpdir(), "discord-download-retry-"));
			try {
				const url = "https://cdn.discordapp.com/attachments/1/2/x.png";
				const destPath = join(dir, "x.png");
				fake.downloads.set(url, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
				fake.downloadStatuses.set(url, [503]);
				await fake.downloadAttachment({ url, destPath, maxBytes: 1024 });
				expect(existsSync(destPath)).toBe(true);
				expect(fake.downloadRequests.filter((request) => request.url === url)).toHaveLength(2);
				expect(fake.downloadWaits).toEqual([1_000]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		test("three 503s spend the retry budget and fail definitively", async () => {
			const fake = new FakeDiscordTransport();
			const dir = mkdtempSync(join(tmpdir(), "discord-download-retry-"));
			try {
				const url = "https://cdn.discordapp.com/attachments/1/2/x.png";
				const destPath = join(dir, "x.png");
				fake.downloads.set(url, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
				fake.downloadStatuses.set(url, [503, 503, 503]);
				await expect(fake.downloadAttachment({ url, destPath, maxBytes: 1024 })).rejects.toThrow(
					"attachment_download_failed:http_503",
				);
				expect(fake.downloadRequests.filter((request) => request.url === url)).toHaveLength(3);
				expect(fake.downloadWaits).toEqual([1_000, 2_000]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		test("emitMessage and emitInteraction reach the handlers registered at start", async () => {
			const fake = new FakeDiscordTransport();
			const rec = recordingHandlers();
			await fake.start(rec.handlers);
			const message: DiscordMessageEvent = {
				id: "700000000000000001",
				channel_id: CHANNEL,
				author: { id: "800000000000000001" },
				content: "안녕",
				type: 0,
			};
			const interaction: DiscordInteraction = {
				id: "1",
				application_id: "2",
				type: 3,
				token: "tok",
				channel_id: CHANNEL,
				data: { custom_id: "jabbu:approval:approve:C:1", component_type: 2 },
			};
			await fake.emitMessage(message);
			await fake.emitInteraction(interaction);
			expect(rec.messages).toEqual([message]);
			expect(rec.interactions).toEqual([interaction]);
			await fake.stop();
			await fake.emitMessage(message);
			expect(rec.messages).toHaveLength(1);
		});
	});

	describe("FileFakeDiscordTransport", () => {
		test("logs every call as JSONL and resumes message ids across instances", async () => {
			const dir = mkdtempSync(join(tmpdir(), "discord-file-transport-"));
			try {
				const path = join(dir, "calls.jsonl");
				const first = new FileFakeDiscordTransport(path);
				const a = await first.createMessage({ channelId: CHANNEL, content: "a" });
				await first.addReaction({ channelId: CHANNEL, messageId: a.id, emoji: "👀" });
				const second = new FileFakeDiscordTransport(path);
				const b = await second.createMessage({ channelId: CHANNEL, content: "b" });
				expect(BigInt(b.id)).toBeGreaterThan(BigInt(a.id));
				const lines = readFileSync(path, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as { method: string });
				expect(lines.map((line) => line.method)).toEqual(["createMessage", "addReaction", "createMessage"]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});

	/** Every reaction name the code outside src/discord/ sends: literal reaction names and final marks. */
	async function reactionNamesInSrc(): Promise<Set<string>> {
		const names = new Set<string>();
		const patterns = [/(?:addReaction|removeReaction)\(\{[^)]*?name: "([^"]+)"/g, /\bmark: "([^"]+)"/g];
		for await (const file of new Glob("src/**/*.ts").scan(".")) {
			if (file.startsWith("src/discord/")) continue;
			const source = await Bun.file(file).text();
			for (const pattern of patterns) for (const match of source.matchAll(pattern)) if (match[1]) names.add(match[1]);
		}
		return names;
	}

	describe("emoji table", () => {
		test("every reaction name used in src maps to a unicode emoji", async () => {
			const names = await reactionNamesInSrc();
			for (const known of ["white_check_mark", "x", "warning"]) {
				expect(names.has(known)).toBe(true);
			}
			for (const name of names) {
				const unicode = toDiscordEmoji(name);
				expect(unicode).not.toBe(name);
				expect(unicode).not.toMatch(/[a-z_]/);
			}
			expect(toDiscordEmoji("eyes")).toBe("👀");
			expect(toDiscordEmoji("white_check_mark")).toBe("✅");
			expect(toDiscordEmoji("hourglass_flowing_sand")).toBe("⏳");
		});

		test("a name missing from the table is an error, not a silent skip", () => {
			expect(() => toDiscordEmoji("tada")).toThrow(UnknownEmojiError);
			expect(() => toDiscordEmoji("")).toThrow(UnknownEmojiError);
		});
	});
});

// UP-01: the bot's own thread is opened by the bot, so the owner is not a member of it until it is added.
// A refused invite (403, no thread-members scope) must never fail the thread the rest of the lane runs in.
describe("discord-thread-owner-invite", () => {
	const OWNER = "100000000000000001";
	const CH = "111111111111111111";
	const GUILD = "300000000000000001";
	const ROOT = "700000000000000001";

	let server: { base: string; seen: Array<{ method: string; path: string }>; stop(): void } | undefined;

	afterEach(() => {
		server?.stop();
		server = undefined;
	});

	/** A local Discord stand-in: records method+path, answers `respond`. */
	function startServer(respond: () => Response): NonNullable<typeof server> {
		const seen: Array<{ method: string; path: string }> = [];
		const bun = Bun.serve({
			port: 0,
			fetch(req) {
				seen.push({ method: req.method, path: new URL(req.url).pathname });
				return respond();
			},
		});
		const s = {
			base: `http://localhost:${bun.port}/api/v10`,
			seen,
			stop: () => {
				void bun.stop(true);
			},
		};
		server = s;
		return s;
	}

	function channelOver(transport: DiscordTransport): DiscordChannel {
		return new DiscordChannel(transport, { ownerUserId: OWNER });
	}

	describe("openThread invites the owner", () => {
		test("a thread the bot starts adds the owner as a member", async () => {
			const transport = new FakeDiscordTransport();
			transport.setChannel({ id: CH, type: 0, guildId: GUILD });
			const channel = channelOver(transport);

			await channel.openThread({ platform: "discord", conversationId: CH, messageId: ROOT }, "질문");

			expect(transport.calls.filter((c) => c.method === "addThreadMember")).toEqual([
				{ method: "addThreadMember", threadId: ROOT, userId: OWNER },
			]);
		});

		test("a refused invite (403) leaves the thread open and cached", async () => {
			const transport = new FakeDiscordTransport();
			transport.setChannel({ id: CH, type: 0, guildId: GUILD });
			transport.failNext.addThreadMember = [
				new DiscordCallError("definitive", "discord_http_403:50001 Missing Access", 403, 50001),
			];
			const channel = channelOver(transport);

			// The invite is best effort: openThread resolves instead of surfacing the 403.
			await expect(
				channel.openThread({ platform: "discord", conversationId: CH, messageId: ROOT }, "질문"),
			).resolves.toBeUndefined();
			// The thread is still the destination the lane answers in, guild id and all.
			await expect(channel.destination(CH, ROOT)).resolves.toEqual({ channelId: ROOT });
			expect(transport.calls.filter((c) => c.method === "startThread")).toHaveLength(1);
		});

		test("THREAD_EXISTS (160004) still invites the owner into the existing thread", async () => {
			const transport = new FakeDiscordTransport();
			transport.setChannel({ id: CH, type: 0, guildId: GUILD });
			transport.failNext.startThread = [
				new DiscordCallError("definitive", "discord_http_400:160004 thread already created", 400, 160004),
			];
			const channel = channelOver(transport);

			await channel.openThread({ platform: "discord", conversationId: CH, messageId: ROOT }, "질문");

			expect(transport.calls.filter((c) => c.method === "addThreadMember")).toEqual([
				{ method: "addThreadMember", threadId: ROOT, userId: OWNER },
			]);
			await expect(channel.destination(CH, ROOT)).resolves.toEqual({ channelId: ROOT });
		});

		test("a transport without addThreadMember opens the thread as before", async () => {
			const full = new FakeDiscordTransport();
			full.setChannel({ id: CH, type: 0, guildId: GUILD });
			// The optional method is what a bot without the thread-members scope looks like: absent, not throwing.
			const withoutInvite = new Proxy(full, {
				get(target, property, receiver) {
					if (property === "addThreadMember") return undefined;
					const value = Reflect.get(target, property, receiver);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const channel = channelOver(withoutInvite);

			await expect(
				channel.openThread({ platform: "discord", conversationId: CH, messageId: ROOT }, "질문"),
			).resolves.toBeUndefined();
			await expect(channel.destination(CH, ROOT)).resolves.toEqual({ channelId: ROOT });
			expect(full.count("startThread")).toBe(1);
		});
	});

	describe("DiscordRest.addThreadMember", () => {
		test("PUT /channels/{thread}/thread-members/{user} with no body", async () => {
			const s = startServer(() => new Response(null, { status: 204 }));
			const client = new DiscordRest({ token: ["TEST", "discord", "token"].join("."), baseUrl: s.base });

			await client.addThreadMember(ROOT, OWNER);

			expect(s.seen).toEqual([{ method: "PUT", path: `/api/v10/channels/${ROOT}/thread-members/${OWNER}` }]);
		});

		test("a 403 becomes a definitive DiscordCallError carrying the status and code", async () => {
			const s = startServer(() => Response.json({ code: 50001, message: "Missing Access" }, { status: 403 }));
			const client = new DiscordRest({ token: ["TEST", "discord", "token"].join("."), baseUrl: s.base });

			const error = await client.addThreadMember(ROOT, OWNER).then(
				() => undefined,
				(err: unknown) => err,
			);
			expect(error).toBeInstanceOf(DiscordCallError);
			expect((error as DiscordCallError).kind).toBe("definitive");
			expect((error as DiscordCallError).status).toBe(403);
			expect((error as DiscordCallError).code).toBe(50001);
		});
	});
});
