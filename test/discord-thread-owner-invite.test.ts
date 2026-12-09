// UP-01: the bot's own thread is opened by the bot, so the owner is not a member of it until it is added.
// A refused invite (403, no thread-members scope) must never fail the thread the rest of the lane runs in.
import { afterEach, describe, expect, test } from "bun:test";
import { DiscordCallError } from "../src/channel/discord-errors";
import { DiscordChannel } from "../src/discord/channel";
import { DiscordRest } from "../src/discord/rest";
import type { DiscordTransport } from "../src/discord/transport";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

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
