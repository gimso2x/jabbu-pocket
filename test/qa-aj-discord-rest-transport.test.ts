import { afterEach, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { DiscordRateLimitedError } from "../src/channel/discord-errors";
import type { MessageRef } from "../src/channel/port";
import { DiscordChannel } from "../src/discord/channel";
import { ReactionPacer } from "../src/discord/reaction-pacer";
import { DiscordRest } from "../src/discord/rest";
import { routeKey } from "../src/discord/rest-route";
import { DiscordSocketTransport } from "../src/discord/socket-transport";
import { DiscordGatewayFatalError, type DiscordHandlers, type RateLimitInfo } from "../src/discord/transport";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

// Not a real token: assembled at runtime so no token-shaped literal sits in the repo.
const TOKEN = ["TEST", "qa", "token"].join(".");
const CHANNEL = "111111111111111111";
const OTHER_CHANNEL = "222222222222222222";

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
