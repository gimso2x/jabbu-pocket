import { describe, expect, test } from "bun:test";
import { DiscordCallError } from "../src/channel/discord-errors";
import { DiscordChannel } from "../src/discord/channel";
import { initialWorkingTagId, nextForumStatusTags } from "../src/discord/forum-status-tags";
import { type ForumTag, parseAppliedTags } from "../src/discord/forum-tags";
import { DiscordRest } from "../src/discord/rest";
import { type DiscordChannelInfo, parseChannelInfo } from "../src/discord/transport";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

const OWNER = "100000000000000001";
const GUILD = "300000000000000001";
const FROM = "111111111111111111";
const FORUM = "222222222222222222";
const THREAD = "333333333333333333";
const REQUIRE_TAG = 1 << 4;

const bug: ForumTag = { id: "tag-bug", name: "bug", moderated: false };
const staff: ForumTag = { id: "tag-staff", name: "staff", moderated: true };
const working: ForumTag = { id: "tag-working", name: "Working", moderated: false };
const waiting: ForumTag = { id: "tag-waiting", name: "waiting", moderated: false };
const done: ForumTag = { id: "tag-done", name: "done", moderated: false };
const doneModerated: ForumTag = { id: "tag-done-mod", name: "done", moderated: true };

function forum(availableTags: ForumTag[], over: Partial<DiscordChannelInfo> = {}): DiscordChannelInfo {
	return { id: FORUM, type: 15, guildId: GUILD, availableTags, ...over };
}

function setup(forumInfo: DiscordChannelInfo = forum([bug, staff, working, waiting, done, doneModerated])): {
	transport: FakeDiscordTransport;
	channel: DiscordChannel;
} {
	const transport = new FakeDiscordTransport();
	transport.setChannel({ id: FROM, type: 0, guildId: GUILD });
	transport.setChannel(forumInfo);
	const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
	return { transport, channel };
}

describe("nextForumStatusTags", () => {
	test("swaps only the state tag in place and keeps the owner's and moderator's tags", () => {
		const tags = nextForumStatusTags(
			forum([bug, staff, working, waiting, done, doneModerated]),
			[bug.id, staff.id, waiting.id],
			"done",
		);
		expect(tags).toEqual([bug.id, staff.id, done.id]);
	});

	test("matches the state word without case and takes the first unmoderated tag of that name", () => {
		const second = { id: "tag-working-2", name: "WORKING", moderated: false };
		expect(nextForumStatusTags(forum([second, working]), undefined, "working")).toEqual([second.id]);
		expect(nextForumStatusTags(forum([working]), undefined, "working")).toEqual([working.id]);
	});

	test("a moderated tag named like the state word is not a state tag", () => {
		expect(nextForumStatusTags(forum([doneModerated]), [doneModerated.id], "done")).toBeUndefined();
		expect(nextForumStatusTags(forum([doneModerated, done]), [doneModerated.id], "done")).toEqual([
			doneModerated.id,
			done.id,
		]);
	});

	test("a forum without the word's tag is a deliberate no-op", () => {
		expect(nextForumStatusTags(forum([bug]), [bug.id], "working")).toBeUndefined();
		expect(nextForumStatusTags(forum([]), undefined, "waiting")).toBeUndefined();
	});

	test("a post with no tags gets just the word's tag; a post already carrying it does not change", () => {
		expect(nextForumStatusTags(forum([working]), undefined, "working")).toEqual([working.id]);
		expect(nextForumStatusTags(forum([working]), [bug.id, working.id], "working")).toBeUndefined();
	});

	test("a full post of five user tags is left alone rather than pushed over Discord's cap", () => {
		const users: ForumTag[] = Array.from({ length: 5 }, (_, i) => ({
			id: `user-${i}`,
			name: `u${i}`,
			moderated: false,
		}));
		const applied = users.map((tag) => tag.id);
		expect(nextForumStatusTags(forum([...users, working]), applied, "working")).toBeUndefined();
	});

	test("a full post that already carries a state tag swaps it inside the cap", () => {
		const users: ForumTag[] = Array.from({ length: 4 }, (_, i) => ({
			id: `user-${i}`,
			name: `u${i}`,
			moderated: false,
		}));
		const applied = [...users.map((tag) => tag.id), waiting.id];
		expect(nextForumStatusTags(forum([...users, waiting, working]), applied, "working")).toEqual([
			...users.map((tag) => tag.id),
			working.id,
		]);
	});
});

describe("initialWorkingTagId", () => {
	test("is the forum's unmoderated working tag, matched without case", () => {
		expect(initialWorkingTagId(forum([staff, working]))).toBe(working.id);
		expect(initialWorkingTagId(forum([{ id: "tag-w", name: "Working", moderated: false }]))).toBe("tag-w");
	});

	test("is undefined without an unmoderated working tag", () => {
		expect(initialWorkingTagId(forum([{ id: "tag-w", name: "working", moderated: true }]))).toBeUndefined();
		expect(initialWorkingTagId(forum([bug, waiting]))).toBeUndefined();
		expect(initialWorkingTagId(forum([]))).toBeUndefined();
	});
});

describe("lane posts open with the working tag", () => {
	const forumRef = { forumId: FORUM, from: FROM };
	const posts = (transport: FakeDiscordTransport) =>
		transport.calls.filter((call) => call.method === "createForumPost");

	test("a REQUIRE_TAG forum with several open tags opens with working instead of refusing", async () => {
		const { transport, channel } = setup(forum([bug, staff, working, waiting, done], { flags: REQUIRE_TAG }));
		const ref = await channel.openForumThread(forumRef, "제목", "글");
		expect(posts(transport).map((post) => post.appliedTags)).toEqual([[working.id]]);
		expect(await channel.channelInfo(ref.messageId)).toMatchObject({ appliedTags: [working.id] });
	});

	test("a plain forum with a working tag also opens with it", async () => {
		const { transport, channel } = setup(forum([bug, working, waiting]));
		await channel.openForumThread(forumRef, "제목", "글");
		expect(posts(transport).map((post) => post.appliedTags)).toEqual([[working.id]]);
	});

	test("without a working tag the old choice stands: the one open tag, else a refusal", async () => {
		const one = setup(forum([staff, done], { flags: REQUIRE_TAG }));
		await one.channel.openForumThread(forumRef, "제목", "글");
		expect(posts(one.transport).map((post) => post.appliedTags)).toEqual([[done.id]]);
		const two = setup(forum([bug, done], { flags: REQUIRE_TAG }));
		await expect(two.channel.openForumThread(forumRef, "제목", "글")).rejects.toThrow("하나로 정할 수 없음");
		expect(posts(two.transport)).toEqual([]);
	});
});

describe("thread status moves the forum tag with the word", () => {
	const ref = { platform: "discord" as const, conversationId: FORUM, messageId: THREAD, threadId: THREAD };
	const patches = (transport: FakeDiscordTransport) =>
		transport.calls.filter((call) => call.method === "patchChannel" && call.channelId === THREAD);

	function threadPost(name: string, appliedTags: string[]): FakeDiscordTransport {
		const { transport } = setup();
		transport.setChannel({ id: THREAD, type: 11, parentId: FORUM, guildId: GUILD, name, appliedTags });
		return transport;
	}

	test("working → waiting → done sends one PATCH per step, preserving user and moderator tags", async () => {
		const transport = threadPost("[working] 로그 회전", [bug.id, staff.id, working.id]);
		const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
		await channel.setThreadStatus(ref, "waiting");
		await channel.setThreadStatus(ref, "done");
		expect(patches(transport)).toEqual([
			{
				method: "patchChannel",
				channelId: THREAD,
				name: "[waiting] 로그 회전",
				appliedTags: [bug.id, staff.id, waiting.id],
			},
			{ method: "patchChannel", channelId: THREAD, name: "[done] 로그 회전", appliedTags: [bug.id, staff.id, done.id] },
		]);
		expect(await channel.channelInfo(THREAD)).toMatchObject({ appliedTags: [bug.id, staff.id, done.id] });
	});

	test("a title that already carries the word gets a tags-only PATCH", async () => {
		const transport = threadPost("[working] 로그 회전", [bug.id]);
		const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
		await channel.setThreadStatus(ref, "working");
		expect(patches(transport)).toEqual([
			{ method: "patchChannel", channelId: THREAD, appliedTags: [bug.id, working.id] },
		]);
	});

	test("a full post of user tags stays as it is; the name still moves", async () => {
		const users = ["user-0", "user-1", "user-2", "user-3", "user-4"];
		const transport = threadPost("[working] 로그 회전", users);
		const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
		await channel.setThreadStatus(ref, "waiting");
		expect(patches(transport)).toEqual([{ method: "patchChannel", channelId: THREAD, name: "[waiting] 로그 회전" }]);
	});

	test("a title already at the word and tags at the cap: nothing is sent", async () => {
		const transport = threadPost("[working] 로그 회전", ["user-0", "user-1", "user-2", "user-3", "user-4"]);
		const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
		await channel.setThreadStatus(ref, "working");
		expect(patches(transport)).toEqual([]);
	});

	test("a forum without state tags keeps the name-only behavior", async () => {
		const { transport } = setup(forum([bug, staff]));
		transport.setChannel({ id: THREAD, type: 11, parentId: FORUM, guildId: GUILD, name: "[working] 로그 회전" });
		const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
		await channel.setThreadStatus(ref, "waiting");
		expect(patches(transport)).toEqual([{ method: "patchChannel", channelId: THREAD, name: "[waiting] 로그 회전" }]);
	});

	test("a text-channel thread and a failed parent read are name-only", async () => {
		const parentless = setup(forum([working]));
		parentless.transport.setChannel({
			id: THREAD,
			type: 11,
			parentId: FROM,
			guildId: GUILD,
			name: "[working] 로그 회전",
		});
		await parentless.channel.setThreadStatus(ref, "waiting");
		expect(patches(parentless.transport)).toEqual([
			{ method: "patchChannel", channelId: THREAD, name: "[waiting] 로그 회전" },
		]);

		const transport = new (class extends FakeDiscordTransport {
			override async getChannel(channelId: string): Promise<DiscordChannelInfo> {
				if (channelId === FORUM) throw new DiscordCallError("ambiguous", "forum read down");
				return super.getChannel(channelId);
			}
		})();
		transport.setChannel(forum([working]));
		transport.setChannel({
			id: THREAD,
			type: 11,
			parentId: FORUM,
			guildId: GUILD,
			name: "[working] 로그 회전",
			appliedTags: [],
		});
		const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
		await channel.setThreadStatus(ref, "waiting");
		expect(patches(transport)).toEqual([{ method: "patchChannel", channelId: THREAD, name: "[waiting] 로그 회전" }]);
	});

	for (const status of [400, 403]) {
		test(`a ${status} on the tag PATCH falls back once to the name alone`, async () => {
			const transport = threadPost("[working] 로그 회전", [bug.id, working.id]);
			const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
			transport.failNext.patchChannel = [new DiscordCallError("definitive", `discord_http_${status}`, status)];
			await channel.setThreadStatus(ref, "waiting");
			expect(patches(transport)).toEqual([
				{
					method: "patchChannel",
					channelId: THREAD,
					name: "[waiting] 로그 회전",
					appliedTags: [bug.id, waiting.id],
				},
				{ method: "patchChannel", channelId: THREAD, name: "[waiting] 로그 회전" },
			]);
			// Only the name landed: the cached post still carries the old tag.
			expect(await channel.channelInfo(THREAD)).toMatchObject({
				name: "[waiting] 로그 회전",
				appliedTags: [bug.id, working.id],
			});
		});
	}

	test("a refusal that is not the tags' (429 or ambiguous) is thrown, not retried", async () => {
		const transport = threadPost("[working] 로그 회전", [bug.id, working.id]);
		const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
		transport.failNext.patchChannel = [new DiscordCallError("ambiguous", "discord_http_503", 503)];
		await expect(channel.setThreadStatus(ref, "waiting")).rejects.toMatchObject({ status: 503 });
		expect(patches(transport)).toHaveLength(1);
	});
});

describe("applied tags at the wire boundary", () => {
	test("parseChannelInfo keeps a post's applied_tags and drops what is not a string id", () => {
		expect(parseChannelInfo({ id: THREAD, type: 11, parent_id: FORUM, applied_tags: ["a", 3, "b"] })).toEqual({
			id: THREAD,
			type: 11,
			parentId: FORUM,
			appliedTags: ["a", "b"],
		});
		expect("appliedTags" in (parseChannelInfo({ id: THREAD, type: 11 }) ?? {})).toBe(false);
		expect(parseAppliedTags("none")).toEqual([]);
	});

	test("PATCH /channels sends applied_tags only when it is given", async () => {
		const seen: unknown[] = [];
		const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
			seen.push(JSON.parse(String(init?.body)));
			return new Response(null, { status: 204 });
		}) as unknown as typeof fetch;
		const client = new DiscordRest({ token: "TEST-token", baseUrl: "http://discord.invalid/api/v10", fetchImpl });
		await client.patchChannel({ channelId: THREAD, name: "[working] T", appliedTags: ["t1", "t2"] });
		await client.patchChannel({ channelId: THREAD, archived: true });
		await client.patchChannel({ channelId: THREAD, name: "n" });
		expect(seen).toEqual([{ name: "[working] T", applied_tags: ["t1", "t2"] }, { archived: true }, { name: "n" }]);
	});
});
