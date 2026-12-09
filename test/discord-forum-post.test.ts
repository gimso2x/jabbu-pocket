// Lane threads as forum posts: channel parsing, tag choice, the one-shot post creation and its REST body.
import { describe, expect, test } from "bun:test";
import { DiscordCallError } from "../src/channel/discord-errors";
import { DiscordChannel } from "../src/discord/channel";
import { chooseTags, isForumChannel, requiresTag } from "../src/discord/forum-post";
import { DiscordRest } from "../src/discord/rest";
import { type DiscordChannelInfo, parseChannelInfo } from "../src/discord/transport";
import type { LogFields } from "../src/log";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

const OWNER = "100000000000000001";
const FROM = "111111111111111111";
const FORUM = "222222222222222222";
const GUILD = "300000000000000001";
const OTHER_GUILD = "300000000000000002";
const TOKEN = ["TEST", "discord", "token"].join(".");
const REQUIRE_TAG = 1 << 4;

const bug = { id: "t1", name: "bug", moderated: false };
const idea = { id: "t2", name: "idea", moderated: false };
const staff = { id: "t3", name: "staff", moderated: true };

function forum(over: Partial<DiscordChannelInfo> = {}): DiscordChannelInfo {
	return { id: FORUM, type: 15, guildId: GUILD, availableTags: [], ...over };
}

/** A warning the channel logged, in order. */
type Warn = { event: string; fields?: LogFields };

function setup(forumInfo: DiscordChannelInfo = forum()): {
	transport: FakeDiscordTransport;
	channel: DiscordChannel;
	warns: Warn[];
} {
	const transport = new FakeDiscordTransport();
	transport.setChannel({ id: FROM, type: 0, guildId: GUILD });
	transport.setChannel(forumInfo);
	const warns: Warn[] = [];
	const channel = new DiscordChannel(transport, {
		ownerUserId: OWNER,
		log: { warn: (event, fields) => warns.push({ event, fields }) },
	});
	return { transport, channel, warns };
}

const posts = (transport: FakeDiscordTransport) => transport.calls.filter((c) => c.method === "createForumPost");

describe("forum channel info and tag choice", () => {
	test("parseChannelInfo reads a forum's flags and tags, and gives none to other channels", () => {
		const tags = [bug, staff, { id: 5 }, "x"];
		const body = { id: FORUM, type: 15, guild_id: GUILD, flags: REQUIRE_TAG, available_tags: tags };
		expect(parseChannelInfo(body)).toEqual({
			id: FORUM,
			type: 15,
			guildId: GUILD,
			flags: REQUIRE_TAG,
			availableTags: [bug, staff],
		});
		expect(parseChannelInfo({ id: FORUM, type: 16 })?.availableTags).toEqual([]);
		expect(parseChannelInfo({ id: FORUM, type: 15, available_tags: "none" })?.availableTags).toEqual([]);
		const text = parseChannelInfo({ id: FROM, type: 0, available_tags: [bug] });
		expect(text).toEqual({ id: FROM, type: 0 });
		expect("availableTags" in (text ?? {})).toBe(false);
	});

	test("isForumChannel and requiresTag", () => {
		expect([15, 16, 0, 11].map((type) => isForumChannel({ id: "1", type }))).toEqual([true, true, false, false]);
		expect(requiresTag({ id: "1", type: 15, flags: REQUIRE_TAG | 2 })).toBe(true);
		expect(requiresTag({ id: "1", type: 15, flags: 2 })).toBe(false);
		expect(requiresTag({ id: "1", type: 15 })).toBe(false);
	});

	test("a required-tag forum with two choices is not guessed, and the reason names the tags", () => {
		const result = chooseTags(forum({ flags: REQUIRE_TAG, availableTags: [bug, idea] }), []);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toMatch(/^포럼 태그를 고를 수 없음.*bug, idea/);
	});

	test("a required-tag forum with one open tag takes it; only moderated tags refuse", () => {
		expect(chooseTags(forum({ flags: REQUIRE_TAG, availableTags: [staff, idea] }), [])).toEqual({
			ok: true,
			tags: [idea.id],
		});
		expect(chooseTags(forum({ flags: REQUIRE_TAG, availableTags: [staff] }), []).ok).toBe(false);
		expect(chooseTags(forum({ flags: REQUIRE_TAG }), []).ok).toBe(false);
	});

	test("without a required tag nothing is applied", () => {
		expect(chooseTags(forum({ availableTags: [bug, idea] }), [])).toEqual({ ok: true, tags: [] });
	});

	test("wanted tags are matched by id or name; too many, duplicate, unknown and moderated ones are refused", () => {
		const info = forum({ availableTags: [bug, idea, staff] });
		expect(chooseTags(info, ["bug", idea.id])).toEqual({ ok: true, tags: [bug.id, idea.id] });
		expect(chooseTags(info, ["a", "b", "c", "d", "e", "f"]).ok).toBe(false);
		expect(chooseTags(info, ["bug", bug.id]).ok).toBe(false);
		expect(chooseTags(info, ["nope"]).ok).toBe(false);
		const moderated = chooseTags(info, ["staff"]);
		expect(moderated.ok).toBe(false);
		if (!moderated.ok) expect(moderated.reason).toContain("bug, idea, staff");
	});
});

describe("DiscordChannel.openForumThread", () => {
	const forumRef = { forumId: FORUM, from: FROM };

	test("creates one post with the cut title, the start text and the one open tag, and invites the owner", async () => {
		const { transport, channel } = setup(forum({ flags: REQUIRE_TAG, availableTags: [staff, idea] }));
		const ref = await channel.openForumThread(forumRef, "가".repeat(150), "시작 글 &lt;b&gt; <@123> @everyone");

		expect(posts(transport)).toEqual([
			{
				method: "createForumPost",
				id: ref.messageId,
				channelId: FORUM,
				name: "가".repeat(100),
				content: "시작 글 <b> <@123> @everyone", // mrkdwn entities decoded as in `post`; mentions stay off (REST)
				appliedTags: [idea.id],
			},
		]);
		const threadId = ref.messageId;
		expect(ref).toEqual({ platform: "discord", conversationId: FORUM, messageId: threadId, threadId });
		expect(transport.calls.filter((c) => c.method === "addThreadMember")).toEqual([
			{ method: "addThreadMember", threadId: ref.messageId, userId: OWNER },
		]);
		// The new thread is cached under the forum, in its server.
		expect(await channel.channelInfo(ref.messageId)).toMatchObject({ type: 11, parentId: FORUM, guildId: GUILD });
	});

	test("lane start reads the forum fresh, not from a stale cache", async () => {
		// The cache remembers a required-tag forum with two open tags (unanswerable); the forum now has one.
		const { transport, channel } = setup(forum({ flags: REQUIRE_TAG, availableTags: [bug, idea] }));
		channel.remember(forum({ flags: REQUIRE_TAG, availableTags: [bug, idea] }));
		transport.setChannel(forum({ flags: REQUIRE_TAG, availableTags: [idea] }));
		const ref = await channel.openForumThread(forumRef, "제목", "글");
		expect(posts(transport)).toHaveLength(1);
		expect(posts(transport)[0]?.appliedTags).toEqual([idea.id]);
		expect(ref.threadId).toBeTruthy();
		expect(transport.calls.filter((call) => call.method === "getChannel" && call.channelId === FORUM)).toHaveLength(1);
		// The fresh read also refreshes the cache.
		expect(await channel.channelInfo(FORUM)).toMatchObject({ availableTags: [idea] });
	});

	test("a post whose thread has another parent fails, after archiving it and logging its id", async () => {
		const { transport, channel, warns } = setup();
		transport.forumPostOverride = { parentId: FROM };
		await expect(channel.openForumThread(forumRef, "제목", "글")).rejects.toThrow("포럼 글의 부모가 포럼이 아님");
		expect(transport.count("addThreadMember")).toBe(0);
		const created = posts(transport)[0];
		if (created === undefined) throw new Error("expected a forum post");
		expect(transport.calls.filter((c) => c.method === "patchChannel")).toEqual([
			{ method: "patchChannel", channelId: created.id, archived: true },
		]);
		expect(warns).toEqual([
			{
				event: "lane_forum_post_parent_mismatch",
				fields: { forumId: FORUM, threadId: created.id, parentId: FROM },
			},
		]);
	});

	test("a channel that is no forum, or sits in another server, is refused before any post", async () => {
		const text = setup(forum({ type: 0 }));
		await expect(text.channel.openForumThread(forumRef, "제목", "글")).rejects.toThrow(
			"laneForumId가 같은 서버의 포럼이 아님",
		);
		const foreign = setup(forum({ guildId: OTHER_GUILD }));
		await expect(foreign.channel.openForumThread(forumRef, "제목", "글")).rejects.toThrow(
			"laneForumId가 같은 서버의 포럼이 아님",
		);
		const missing = setup();
		missing.transport.deleteChannel(FORUM);
		await expect(missing.channel.openForumThread(forumRef, "제목", "글")).rejects.toThrow(
			"laneForumId가 같은 서버의 포럼이 아님",
		);
		expect([posts(text.transport), posts(foreign.transport), posts(missing.transport)]).toEqual([[], [], []]);
	});

	test("a forum whose audience differs from the origin refuses, with a warning", async () => {
		const { transport, channel, warns } = setup();
		const forumOverwrites = [{ id: GUILD, type: 0, allow: "2048", deny: "0" }];
		transport.setChannel(forum({ permissionOverwrites: forumOverwrites }));
		transport.setChannel({
			id: FROM,
			type: 0,
			guildId: GUILD,
			permissionOverwrites: [{ id: GUILD, type: 0, allow: "1024", deny: "2048" }],
		});
		const got = await channel.openForumThread(forumRef, "제목", "글").catch((e: Error) => e.message);
		expect(got).toBe(`작업 포럼의 공개 범위가 원래 채널과 달라 포럼 글을 열지 않았습니다: ${FORUM}`);
		expect(posts(transport)).toEqual([]);
		const fields = { forumId: FORUM, originId: FROM };
		expect(warns).toEqual([{ event: "lane_forum_audience_mismatch", fields }]);
	});

	test("identical overwrites in another order open the thread as usual", async () => {
		const origin = [
			{ id: GUILD, type: 0, allow: "1024", deny: "2048" },
			{ id: "444444444444444445", type: 1, allow: "8", deny: "16" },
		];
		const shuffled = [
			{ id: "444444444444444445", type: 1, allow: "8", deny: "16" },
			{ id: GUILD, type: 0, allow: "1024", deny: "2048" },
		];
		const { transport, channel } = setup(forum({ permissionOverwrites: shuffled }));
		transport.setChannel({ id: FROM, type: 0, guildId: GUILD, permissionOverwrites: origin });
		const ref = await channel.openForumThread(forumRef, "제목", "글");
		expect(posts(transport)).toHaveLength(1);
		expect(ref.threadId).toBeTruthy();
		expect(transport.count("addThreadMember")).toBe(1);
	});

	test("r62 F4: lane start reads the origin fresh, not from a stale cache", async () => {
		const overwrites = [{ id: GUILD, type: 0, allow: "1024", deny: "2048" }];
		const { transport, channel } = setup(forum({ permissionOverwrites: overwrites }));
		// The cache remembers the origin with different overwrites; the origin now matches the forum.
		channel.remember({
			id: FROM,
			type: 0,
			guildId: GUILD,
			permissionOverwrites: [{ id: GUILD, type: 0, allow: "2048", deny: "0" }],
		});
		transport.setChannel({ id: FROM, type: 0, guildId: GUILD, permissionOverwrites: overwrites });
		const ref = await channel.openForumThread(forumRef, "제목", "글");
		expect(posts(transport)).toHaveLength(1);
		expect(ref.threadId).toBeTruthy();
		expect(transport.calls.filter((call) => call.method === "getChannel" && call.channelId === FROM)).toHaveLength(1);
		// The fresh read also refreshes the cache.
		expect(await channel.channelInfo(FROM)).toMatchObject({ permissionOverwrites: overwrites });
	});

	test("r62 F3: a category overwrite the origin hides behind but the forum does not refuses", async () => {
		const CAT_OPEN = "333333333333333333";
		const CAT_CLOSED = "444444444444444444";
		const denyEveryone = [{ id: GUILD, type: 0, allow: "0", deny: "1024" }];
		// Channel overwrites are identical (both empty); the origin's category denies @everyone, the forum's does not.
		const { transport, channel } = setup(forum({ parentId: CAT_OPEN, permissionOverwrites: [] }));
		transport.setChannel({ id: FROM, type: 0, guildId: GUILD, parentId: CAT_CLOSED, permissionOverwrites: [] });
		transport.setChannel({ id: CAT_OPEN, type: 4, guildId: GUILD, permissionOverwrites: [] });
		transport.setChannel({ id: CAT_CLOSED, type: 4, guildId: GUILD, permissionOverwrites: denyEveryone });
		const got = await channel.openForumThread(forumRef, "제목", "글").catch((e: Error) => e.message);
		expect(got).toBe(`작업 포럼의 공개 범위가 원래 채널과 달라 포럼 글을 열지 않았습니다: ${FORUM}`);
		expect(posts(transport)).toEqual([]);
	});

	test("r62 F3: a channel overwrite wins over its shared category's for the same target", async () => {
		const CAT = "333333333333333333";
		const denyEveryone = [{ id: GUILD, type: 0, allow: "0", deny: "1024" }];
		const openEveryone = [{ id: GUILD, type: 0, allow: "1024", deny: "0" }];
		// Both sides sit in the same closed category; both channels override it open for @everyone.
		const { transport, channel } = setup(forum({ parentId: CAT, permissionOverwrites: openEveryone }));
		transport.setChannel({ id: FROM, type: 0, guildId: GUILD, parentId: CAT, permissionOverwrites: openEveryone });
		transport.setChannel({ id: CAT, type: 4, guildId: GUILD, permissionOverwrites: denyEveryone });
		const ref = await channel.openForumThread(forumRef, "제목", "글");
		expect(posts(transport)).toHaveLength(1);
		expect(ref.threadId).toBeTruthy();
		// The shared parent is read once.
		expect(transport.calls.filter((c) => c.method === "getChannel" && c.channelId === CAT)).toHaveLength(1);
	});

	test("overwrites known on only one side refuse, since the other is unknown", async () => {
		const forumOverwrites = [{ id: GUILD, type: 0, allow: "1024", deny: "0" }];
		const onlyForum = setup(forum({ permissionOverwrites: forumOverwrites }));
		await expect(onlyForum.channel.openForumThread(forumRef, "제목", "글")).rejects.toThrow(
			"작업 포럼의 공개 범위가 원래 채널과 달라",
		);
		const { channel: originChannel, transport: originTransport } = setup();
		originTransport.setChannel({ id: FROM, type: 0, guildId: GUILD, permissionOverwrites: [] });
		await expect(originChannel.openForumThread(forumRef, "제목", "글")).rejects.toThrow(
			"작업 포럼의 공개 범위가 원래 채널과 달라",
		);
		expect(posts(onlyForum.transport)).toEqual([]);
		expect(posts(originTransport)).toEqual([]);
	});

	test("no overwrites on either side open the thread as usual", async () => {
		const { transport, channel } = setup();
		const ref = await channel.openForumThread(forumRef, "제목", "글");
		expect(posts(transport)).toHaveLength(1);
		expect(ref.threadId).toBeTruthy();
	});

	test("a tag-requiring forum that cannot be answered refuses without posting", async () => {
		const { transport, channel } = setup(forum({ flags: REQUIRE_TAG, availableTags: [bug, idea] }));
		await expect(channel.openForumThread(forumRef, "제목", "글")).rejects.toThrow("포럼 태그를 고를 수 없음");
		expect(posts(transport)).toEqual([]);
	});

	test("an ambiguous failure surfaces once, as unknown outcome, and is not retried — with the forum and title logged", async () => {
		const { transport, channel, warns } = setup();
		transport.failNext.createForumPost = [new DiscordCallError("ambiguous", "discord_http_503")];
		await expect(channel.openForumThread(forumRef, "제목", "글")).rejects.toThrow(
			`포럼 글을 만들었는지 알 수 없음(포럼 ${FORUM}, 글이 생겼을 수 있음): discord_http_503`,
		);
		expect(posts(transport)).toHaveLength(1);
		expect(transport.count("addThreadMember")).toBe(0);
		expect(warns).toEqual([{ event: "lane_forum_post_ambiguous", fields: { forumId: FORUM, title: "제목" } }]);
	});

	test("a definitive refusal is thrown as it came", async () => {
		const { transport, channel } = setup();
		const refusal = new DiscordCallError("definitive", "discord_http_403:50013 Missing Permissions", 403, 50013);
		transport.failNext.createForumPost = [refusal];
		await expect(channel.openForumThread(forumRef, "제목", "글")).rejects.toBe(refusal);
		expect(posts(transport)).toHaveLength(1);
	});
});

describe("DiscordRest.createForumPost", () => {
	test("posts name, start message without pings, tags and a one-day archive to the forum's threads route", async () => {
		const seen: Array<{ method: string; url: string; body: unknown }> = [];
		const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
			seen.push({ method: String(init?.method), url: String(input), body: JSON.parse(String(init?.body)) });
			return Response.json({ id: "900", type: 11, parent_id: FORUM, guild_id: GUILD, name: "제목" });
		}) as unknown as typeof fetch;
		const client = new DiscordRest({ token: TOKEN, baseUrl: "http://discord.invalid/api/v10", fetchImpl });

		const thread = await client.createForumPost({ channelId: FORUM, name: "제목", content: "글", appliedTags: ["t1"] });

		expect(thread).toEqual({ id: "900", type: 11, parentId: FORUM, guildId: GUILD, name: "제목" });
		expect(seen).toEqual([
			{
				method: "POST",
				url: `http://discord.invalid/api/v10/channels/${FORUM}/threads`,
				body: {
					name: "제목",
					auto_archive_duration: 1440,
					message: { content: "글", allowed_mentions: { parse: [] } },
					applied_tags: ["t1"],
				},
			},
		]);
	});

	test("content over the limit is refused before the request", async () => {
		let calls = 0;
		const fetchImpl = (async () => {
			calls += 1;
			return Response.json({});
		}) as unknown as typeof fetch;
		const client = new DiscordRest({ token: TOKEN, baseUrl: "http://discord.invalid", fetchImpl });
		await expect(client.createForumPost({ channelId: FORUM, name: "n", content: "x".repeat(2001) })).rejects.toThrow(
			"content too long",
		);
		expect(calls).toBe(0);
	});
});
