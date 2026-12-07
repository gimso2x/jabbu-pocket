import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChannelPort, MessageRef } from "../src/channel/port";
import { PROGRESS_INTERVAL_MS } from "../src/lanes/manager-constants";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { CHANNEL, GUILD, makeHome, type TestHome } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import type { FakeDiscordCall } from "./helpers/discord-fake-transport";
import { git, makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

// With `laneForumId` a lane's thread is a post in that forum (no `🔄` root, no openThread); a start that cannot open
// the post (not a forum of the request's server) is refused, never moved to the channel.

const FORUM = "310000000000000001";
const TEXT_CHANNEL = "310000000000000002";
const OTHER_FORUM = "310000000000000003";
const OTHER_GUILD = "410000000000000009";
const FORUM_TYPE = 15;

type Create = Extract<FakeDiscordCall, { method: "createMessage" }>;
type Edit = Extract<FakeDiscordCall, { method: "editMessage" }>;

let home: TestHome;
let repos: string[];
let h: LaneHarness;
let repo: string;

beforeEach(() => {
	home = makeHome("jabbu-lane-forum-home-");
	repos = [];
	repo = makeRepo(repos);
});

afterEach(() => {
	h?.close();
	home.remove();
	for (const dir of repos) removeRepoAndWorktrees(dir);
});

/** A harness whose fake Discord knows the request channel, a forum of its server, and look-alikes that are not. */
function harness(extra: Parameters<typeof laneHarness>[1] = {}): LaneHarness {
	const made = laneHarness(home.dir, extra);
	made.transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
	made.transport.setChannel({ id: FORUM, type: FORUM_TYPE, guildId: GUILD });
	made.transport.setChannel({ id: TEXT_CHANNEL, type: 0, guildId: GUILD });
	made.transport.setChannel({ id: OTHER_FORUM, type: FORUM_TYPE, guildId: OTHER_GUILD });
	return made;
}

const creates = (match: (call: Create) => boolean = () => true): Create[] =>
	h.transport.calls.filter((call): call is Create => call.method === "createMessage" && match(call));
const edits = (): Edit[] => h.transport.calls.filter((call): call is Edit => call.method === "editMessage");
const roots = () => creates((call) => (call.content ?? "").startsWith("🔄 "));
const threadsOpened = () => h.transport.calls.filter((call) => call.method === "startThread");
const forumPosts = () => h.transport.calls.filter((call) => (call.method as string) === "createForumPost");
const archives = () => h.transport.calls.filter((call) => call.method === "patchChannel" && call.archived === true);

const startLane = (title: string) => h.manager.start({ title, cwd: repo, channel: CHANNEL });

/** Closes `lane` as a landing would find it: a claim over committed work, verified by the core. */
async function claimLane(lane: { originKey: string; meta: { worktree?: string } }): Promise<void> {
	const worktree = lane.meta.worktree ?? "";
	writeFileSync(join(worktree, "report.txt"), "done\n");
	git(worktree, "add", "--", "report.txt");
	git(worktree, "commit", "-q", "-m", "report");
	expect(await h.manager.claimDone(lane.originKey, { repo: worktree, commit: "HEAD", summary: "report" })).toContain(
		"검증 통과",
	);
	await h.settle();
}

/** A local bare repository added to `repo` as `origin`, so an owner landing pushes and reaches `landed`. */
function addOrigin(repoDir: string): void {
	const bare = join(home.dir, "bare.git");
	mkdirSync(bare, { recursive: true });
	git(bare, "init", "-q", "--bare");
	git(repoDir, "remote", "add", "origin", bare);
	git(repoDir, "push", "-q", "origin", git(repoDir, "symbolic-ref", "--short", "HEAD"));
}

/** Nothing is posted after `call` (a post into an archived thread would auto-unarchive it). */
function nothingPostedAfter(calls: readonly FakeDiscordCall[], at: number): void {
	expect(calls.slice(at + 1).filter((call) => call.method === "createMessage")).toEqual([]);
}

const PARENT = "discord/dm/1";

/** A harness whose lane omp has no commands loaded: a `super-plan` start is refused at launch. */
function refusingHarness(): LaneHarness {
	const sessions = new FakeSessionStore();
	return harness({
		laneForumId: () => FORUM,
		driver: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true, commands: [] }),
	});
}

const launchRefusedStart = (title: string) =>
	h.manager.start({
		title,
		cwd: repo,
		channel: CHANNEL,
		parentOrigin: PARENT,
		workflow: { name: "super-plan", reason: "plan" },
	});

describe("a forum lane whose launch fails", () => {
	test("archives the post even when the status draw fails", async () => {
		h = refusingHarness();
		h.transport.failNext.editMessage = [new Error("edit down")];
		const lane = await launchRefusedStart("failed");
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		const threadId = lane.threadRef.split(":")[1];
		expect(archives()).toEqual([
			expect.objectContaining({ method: "patchChannel", channelId: threadId, archived: true }),
		]);
		// The ❌ notice went up, so no unarchived warning is needed.
		expect(h.logs.some((line) => line.includes("lane_forum_post_unarchived"))).toBe(false);
	});

	test("when the ❌ notice and the status draw both fail, the post is still archived and the warning names it", async () => {
		h = refusingHarness();
		// The status post is the first createMessage, the ❌ notice the second: fail only the notice.
		const original = h.transport.createMessage.bind(h.transport);
		let posts = 0;
		h.transport.createMessage = async (args) => {
			posts += 1;
			if (posts === 2) throw new Error("notice post down");
			return original(args);
		};
		h.transport.failNext.editMessage = [new Error("edit down")];
		const lane = await launchRefusedStart("failed-both");
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		const threadId = lane.threadRef.split(":")[1];
		if (threadId === undefined) throw new Error("expected a thread id");
		expect(archives()).toEqual([
			expect.objectContaining({ method: "patchChannel", channelId: threadId, archived: true }),
		]);
		expect(
			h.logs.some(
				(line) => line.includes("lane_forum_post_unarchived") && line.includes(FORUM) && line.includes(threadId),
			),
		).toBe(true);
	});
});

describe("redacting registry", () => {
	test("openForumThread hands the adapter the name and start text without secret-shaped values", async () => {
		const seen: Array<{ forumId: string; from: string; name: string; startText: string }> = [];
		const ref: MessageRef = { platform: "discord", conversationId: FORUM, messageId: "1", threadId: "1" };
		const port = {
			platform: "discord",
			openForumThread: async (forum: { forumId: string; from: string }, name: string, startText: string) => {
				seen.push({ ...forum, name, startText });
				return ref;
			},
		} as unknown as ChannelPort;
		const out = await registryOf(port)
			.get("discord")
			.openForumThread?.({ forumId: FORUM, from: CHANNEL }, "fix xoxb-TEST-0", "🔄 fix xoxb-TEST-0");
		expect(out).toEqual(ref);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.forumId).toBe(FORUM);
		expect(seen[0]?.from).toBe(CHANNEL);
		expect(seen[0]?.name).not.toContain("xoxb-TEST-0");
		expect(seen[0]?.startText).not.toContain("xoxb-TEST-0");
		expect(seen[0]?.startText.startsWith("🔄 fix ")).toBe(true);
	});
});

describe("a lane started with laneForumId", () => {
	test("opens as a forum post: threadRef <forum>:<thread>, no root, no openThread, status in the post", async () => {
		h = harness({ laneForumId: () => FORUM });
		const lane = await startLane("forumed");
		await h.settle();
		expect(forumPosts()).toHaveLength(1);
		const [forumId, threadId] = lane.threadRef.split(":");
		expect(forumId).toBe(FORUM);
		expect(threadId).toBeTruthy();
		expect(lane.meta.forumPost).toBe(true);
		expect(lane.meta.renderedRoot).toBeUndefined();
		expect(roots()).toEqual([]);
		expect(threadsOpened()).toEqual([]);
		const status = creates((call) => (call.content ?? "").startsWith("⏳ forumed"));
		expect(status).toHaveLength(1);
		expect(status[0]?.channelId).toBe(threadId);
		expect(lane.meta.statusTs).toBe(status[0]?.id);
		expect(h.prompts(lane.originKey)).toHaveLength(1);
	});

	test("its status draws never edit the post's start message", async () => {
		h = harness({ laneForumId: () => FORUM });
		const lane = await startLane("synced");
		await h.settle();
		const threadId = lane.threadRef.split(":")[1];
		h.advance(PROGRESS_INTERVAL_MS);
		await h.manager.tick();
		h.store.transitionLane(lane.name, "done-claimed", { event: "claimed" });
		h.store.transitionLane(lane.name, "closed", { event: "landed" }, { land: { state: "landed", attempts: 0 } });
		await h.manager.tick();
		await h.settle();
		expect(edits().length).toBeGreaterThan(0);
		expect(edits().filter((call) => call.messageId === threadId)).toEqual([]);
		expect(h.store.getLane(lane.name)?.meta.renderedRoot).toBeUndefined();
	});

	test("a start failing after the post exists archives it and edits nothing", async () => {
		h = harness({ laneForumId: () => FORUM });
		h.transport.failNext.createMessage = [new Error("status post down")];
		await expect(startLane("failing")).rejects.toThrow("status post down");
		expect(forumPosts()).toHaveLength(1);
		expect(edits()).toEqual([]);
		expect(archives()).toHaveLength(1);
		expect(roots()).toEqual([]);
	});

	test.each([
		["a text channel", TEXT_CHANNEL],
		["a forum of another server", OTHER_FORUM],
	])("%s is refused before any post, and no root lands in the channel", async (_name, forumId) => {
		h = harness({ laneForumId: () => forumId });
		await expect(startLane("refused")).rejects.toThrow("laneForumId가 같은 서버의 포럼이 아님");
		expect(forumPosts()).toEqual([]);
		expect(roots()).toEqual([]);
		expect(threadsOpened()).toEqual([]);
		expect(h.store.listLanes()).toEqual([]);
	});
});

describe("a closed forum lane whose landing is final", () => {
	test("discarding it archives the post once the result card is up", async () => {
		h = harness({ laneForumId: () => FORUM });
		const lane = await startLane("forumed");
		await h.settle();
		await claimLane(lane);
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		expect((await h.manager.discard(lane.name)).handled).toBe(true);
		await h.settle();
		const threadId = lane.threadRef.split(":")[1];
		expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("discarded");
		expect(archives()).toEqual([
			expect.objectContaining({ method: "patchChannel", channelId: threadId, archived: true }),
		]);
		const at = h.transport.calls.findIndex((call) => call.method === "patchChannel" && call.archived === true);
		nothingPostedAfter(h.transport.calls, at);
	});

	test("landing it archives the post once the result card is up", async () => {
		addOrigin(repo);
		h = harness({ laneForumId: () => FORUM });
		const lane = await startLane("forumed");
		await h.settle();
		await claimLane(lane);
		expect((await h.manager.requestLand(lane.name, "owner")).handled).toBe(true);
		await h.settle();
		const threadId = lane.threadRef.split(":")[1];
		expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("landed");
		expect(archives()).toEqual([
			expect.objectContaining({ method: "patchChannel", channelId: threadId, archived: true }),
		]);
		const at = h.transport.calls.findIndex((call) => call.method === "patchChannel" && call.archived === true);
		nothingPostedAfter(h.transport.calls, at);
	});

	test("a plain lane's discard leaves its thread open", async () => {
		h = harness();
		const lane = await startLane("plain");
		await h.settle();
		await claimLane(lane);
		expect((await h.manager.discard(lane.name)).handled).toBe(true);
		await h.settle();
		expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("discarded");
		expect(archives()).toEqual([]);
	});
});

describe("a lane started without laneForumId", () => {
	test("keeps the 🔄 root in the channel with a thread opened from it", async () => {
		h = harness();
		const lane = await startLane("plain");
		await h.settle();
		expect(forumPosts()).toEqual([]);
		expect(roots().map((call) => call.content)).toEqual(["🔄 plain"]);
		expect(threadsOpened()).toHaveLength(1);
		expect(lane.threadRef).toBe(`${CHANNEL}:${roots()[0]?.id}`);
		expect(lane.meta.forumPost).toBeUndefined();
		expect(lane.meta.renderedRoot).toBe("🔄 plain");
	});
});
