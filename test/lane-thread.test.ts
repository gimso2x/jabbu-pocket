import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChannelPort, MessageRef } from "../src/channel/port";
import type { DiscordChannelConfig } from "../src/config";
import type { Daemon } from "../src/daemon/daemon";
import { WEB_LANE_REFUSED } from "../src/daemon/thread-target";
import { PROGRESS_INTERVAL_MS } from "../src/lanes/manager-constants";
import { buildWorkStartTool } from "../src/lanes/tools";
import { isClosedLaneQuestion } from "../src/lanes/trigger";
import { laneTriggerRefusal } from "../src/lanes/trigger-format";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import type { LaneRow } from "../src/store/lane-rows";
import {
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import type { FakeDiscordCall } from "./helpers/discord-fake-transport";
import { testDaemon } from "./helpers/disk";
import { git, makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

describe("lane-borrow-thread", () => {
	// The first lane started from a conversation thread runs in that thread (no root, no new thread); every other start
	// opens a sibling thread from a root in the channel as before.

	const signal = new AbortController().signal;
	/** The conversation thread: on Discord a thread started from the owner's channel message (same id). */
	const THREAD = "300000000000000777";
	const THREAD_ORIGIN = `discord/ch/${CHANNEL}/t/${THREAD}`;
	const THREAD_REF = `${CHANNEL}:${THREAD}`;

	type Create = Extract<FakeDiscordCall, { method: "createMessage" }>;
	type Edit = Extract<FakeDiscordCall, { method: "editMessage" }>;

	let home: TestHome;
	let repos: string[];
	let h: LaneHarness;
	let repo: string;

	beforeEach(() => {
		home = makeHome("jabbu-lane-borrow-home-");
		repos = [];
		repo = makeRepo(repos);
	});

	afterEach(() => {
		h?.close();
		home.remove();
		for (const dir of repos) removeRepoAndWorktrees(dir);
	});

	/** A harness whose fake Discord knows the parent channel and the conversation thread in it. */
	function harness(extra: Parameters<typeof laneHarness>[1] = {}): LaneHarness {
		const made = laneHarness(home.dir, extra);
		made.transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		made.transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD });
		return made;
	}

	const creates = (match: (call: Create) => boolean = () => true): Create[] =>
		h.transport.calls.filter((call): call is Create => call.method === "createMessage" && match(call));
	const edits = (match: (call: Edit) => boolean = () => true): Edit[] =>
		h.transport.calls.filter((call): call is Edit => call.method === "editMessage" && match(call));
	const roots = () => creates((call) => call.channelId === CHANNEL && (call.content ?? "").startsWith("🔄 "));
	const threadsOpened = () => h.transport.calls.filter((call) => call.method === "startThread");
	const archives = () => h.transport.calls.filter((call) => call.method === "patchChannel" && call.archived === true);

	const borrowStart = (title: string, extra: { workflow?: unknown } = {}) =>
		h.manager.start({
			title,
			cwd: repo,
			channel: CHANNEL,
			parentOrigin: THREAD_ORIGIN,
			borrowThread: { threadId: THREAD },
			...extra,
		});

	describe("AC-1: the first lane of a conversation thread borrows it", () => {
		test("no channel root, no openThread; the status is posted in the thread and threadRef is <channel>:<thread>", async () => {
			h = harness();
			const lane = await borrowStart("borrowed");
			await h.settle();
			expect(roots()).toEqual([]);
			expect(threadsOpened()).toEqual([]);
			const status = creates((call) => (call.content ?? "").startsWith("⏳ borrowed"));
			expect(status).toHaveLength(1);
			expect(status[0]?.channelId).toBe(THREAD);
			expect(lane.threadRef).toBe(THREAD_REF);
			expect(lane.meta.borrowedThread).toBe(true);
			expect(lane.meta.renderedRoot).toBeUndefined();
			expect(lane.meta.statusTs).toBe(status[0]?.id);
			expect(h.prompts(lane.originKey)).toHaveLength(1);
		});

		test("the work_start tool borrows its conversation's thread and answers without a link", async () => {
			h = harness();
			const tool = buildWorkStartTool(h.manager, CHANNEL, THREAD_ORIGIN);
			const reply = String(await tool.execute({ title: "tooled", cwd: repo }, { signal }));
			await h.settle();
			const lane = h.store.getLaneByThread(THREAD_REF);
			expect(lane?.meta.borrowedThread).toBe(true);
			expect(reply).toContain(`이 스레드에서 레인 \`${lane?.name}\`을 시작했습니다`);
			expect(reply).not.toContain("https://");
			expect(roots()).toEqual([]);
			const again = String(await tool.execute({ title: "tooled", cwd: repo }, { signal }));
			expect(again).toContain("이미 열려 있어");
			expect(h.store.listLanes()).toHaveLength(1);
		});
	});

	describe("AC-2: a second lane of the same thread opens a sibling", () => {
		test("another title: root in the channel and a new thread, as before", async () => {
			h = harness();
			const first = await borrowStart("first");
			const second = await borrowStart("second");
			await h.settle();
			expect(first.threadRef).toBe(THREAD_REF);
			expect(second.meta.borrowedThread).toBeUndefined();
			expect(roots().map((call) => call.content)).toEqual(["🔄 second"]);
			expect(threadsOpened()).toHaveLength(1);
			expect(second.threadRef).toBe(`${CHANNEL}:${roots()[0]?.id}`);
			expect(second.meta.renderedRoot).toBe("🔄 second");
		});

		test("a closed lane that borrowed the thread still holds it: the next start opens a sibling", async () => {
			h = harness();
			const first = await borrowStart("first");
			await h.settle();
			h.store.transitionLane(first.name, "done-claimed", { event: "claimed" });
			h.store.transitionLane(first.name, "closed", { event: "landed" }, { land: { state: "landed", attempts: 0 } });
			const next = await borrowStart("next");
			await h.settle();
			expect(next.meta.borrowedThread).toBeUndefined();
			expect(roots()).toHaveLength(1);
		});
	});

	describe("AC-3: two concurrent starts borrowing one thread", () => {
		test("one borrows the thread, the other opens a sibling", async () => {
			h = harness();
			const [a, b] = await Promise.all([borrowStart("alpha"), borrowStart("beta")]);
			await h.settle();
			const borrowed = [a, b].filter((lane) => lane.meta.borrowedThread === true);
			expect(borrowed).toHaveLength(1);
			expect(borrowed[0]?.threadRef).toBe(THREAD_REF);
			const sibling = [a, b].find((lane) => lane.meta.borrowedThread !== true);
			expect(sibling?.threadRef).not.toBe(THREAD_REF);
			expect(roots()).toHaveLength(1);
			expect(threadsOpened()).toHaveLength(1);
			expect(h.store.listLanes()).toHaveLength(2);
		});
	});

	describe("AC-4: which origins borrow", () => {
		test("a channel message's reply thread (discord/ch/<C>/t/<message id>) is borrowed", async () => {
			h = harness();
			const message = "300000000000000888";
			h.transport.setChannel({ id: message, type: 11, parentId: CHANNEL, guildId: GUILD });
			const lane = await h.manager.start({
				title: "from the channel",
				cwd: repo,
				channel: CHANNEL,
				parentOrigin: `discord/ch/${CHANNEL}/t/${message}`,
				borrowThread: { threadId: message },
			});
			await h.settle();
			expect(lane.threadRef).toBe(`${CHANNEL}:${message}`);
			expect(roots()).toEqual([]);
		});

		test("a command origin (discord/ch/<C>), a DM and a thread of another channel open their own thread", async () => {
			h = harness();
			const tool = buildWorkStartTool(h.manager, CHANNEL, `discord/ch/${CHANNEL}`);
			await tool.execute({ title: "command", cwd: repo }, { signal });
			await h.manager.start({ title: "dm", cwd: repo, channel: CHANNEL, parentOrigin: "discord/dm/1" });
			await h.manager.start({
				title: "elsewhere",
				cwd: repo,
				channel: CHANNEL,
				parentOrigin: `discord/ch/300000000000000999/t/${THREAD}`,
				borrowThread: { threadId: THREAD },
			});
			await h.settle();
			expect(roots().map((call) => call.content)).toEqual(["🔄 command", "🔄 dm", "🔄 elsewhere"]);
			expect(h.store.listLanes().every((lane) => lane.meta.borrowedThread === undefined)).toBe(true);
		});

		test("a reservation asked for from a conversation thread starts in a sibling thread", async () => {
			h = harness();
			const prereq = await h.manager.start({
				title: "prereq",
				cwd: repo,
				channel: CHANNEL,
				parentOrigin: "discord/dm/1",
			});
			await h.settle();
			const reservation = await h.manager.reserve({
				args: { title: "later", cwd: repo, channel: CHANNEL },
				after: [prereq.name],
				originKey: THREAD_ORIGIN,
				threadRef: THREAD_REF,
			});
			h.store.transitionLane(prereq.name, "done-claimed", { event: "claimed" });
			h.store.transitionLane(prereq.name, "closed", { event: "landed" }, { land: { state: "landed", attempts: 0 } });
			await h.manager.tick();
			await h.settle();
			const outcome = await h.manager.startReservation(reservation.id);
			await h.settle();
			expect(outcome.handled).toBe(true);
			const started = h.store.getLane(h.store.getLaneReservation(reservation.id)?.laneName ?? "");
			expect(started?.meta.borrowedThread).toBeUndefined();
			expect(started?.threadRef).not.toBe(THREAD_REF);
			expect(roots().map((call) => call.content)).toEqual(["🔄 prereq", "🔄 later"]);
		});
	});

	describe("AC-4b: inline-reply channel roots open and borrow a thread on the owner message", () => {
		test("opens a thread on the owner message, skips 🔄 root, reuses with link from another message, and siblings later", async () => {
			h = harness();
			const MSG = "300000000000000889";
			const MSG2 = "300000000000000890";
			let currentRef: string | undefined = `${CHANNEL}:${MSG}`;
			const tool = buildWorkStartTool(h.manager, CHANNEL, `discord/ch/${CHANNEL}`, () => currentRef);
			const reply = String(await tool.execute({ title: "inline-lane", cwd: repo }, { signal }));
			await h.settle();
			expect(roots()).toEqual([]);
			expect(threadsOpened()).toEqual([
				{ method: "startThread", channelId: CHANNEL, messageId: MSG, name: "[working] inline-lane", id: MSG },
			]);
			const lane = h.store.getLaneByThread(`${CHANNEL}:${MSG}`);
			expect(lane?.meta.borrowedThread).toBe(true);
			expect(lane?.meta.renderedRoot).toBeUndefined();
			const status = creates((call) => (call.content ?? "").startsWith("⏳ inline-lane"));
			expect(status.map((call) => call.channelId)).toEqual([MSG]);
			expect(reply).toContain(`이 스레드에서 레인 \`${lane?.name}\`을 시작했습니다`);
			expect(reply).not.toContain("https://");

			// Reusing the same lane from another inline message must include its link, not claim "this thread".
			currentRef = `${CHANNEL}:${MSG2}`;
			const reusedReply = String(await tool.execute({ title: "inline-lane", cwd: repo }, { signal }));
			expect(h.store.listLanes()).toHaveLength(1);
			expect(threadsOpened()).toHaveLength(1);
			expect(reusedReply).toContain("already open for this request");
			expect(reusedReply).toContain(`https://discord.com/channels/${GUILD}/${MSG}/${MSG}`);

			// Starting a second distinct lane from MSG opens a sibling 🔄 thread.
			currentRef = `${CHANNEL}:${MSG}`;
			const siblingReply = String(await tool.execute({ title: "second-inline", cwd: repo }, { signal }));
			await h.settle();
			expect(roots().map((call) => call.content)).toEqual(["🔄 second-inline"]);
			expect(threadsOpened()).toHaveLength(2);
			const second = h.store.listLanes().find((candidate) => candidate.title === "second-inline");
			expect(second?.meta.borrowedThread).toBeUndefined();
			expect(siblingReply).toContain("https://");
		});

		test("a top-level threadRef (<channel>:-) opens a 🔄 thread instead of borrowing", async () => {
			h = harness();
			const tool = buildWorkStartTool(h.manager, CHANNEL, `discord/ch/${CHANNEL}`, () => `${CHANNEL}:-`);
			await tool.execute({ title: "top-level", cwd: repo }, { signal });
			await h.settle();
			expect(roots().map((call) => call.content)).toEqual(["🔄 top-level"]);
			expect(h.store.listLanes()[0]?.meta.borrowedThread).toBeUndefined();
		});
	});

	describe("AC-5: drawing and failing a borrowed lane", () => {
		test("#sync edits only the status, never the thread's first message", async () => {
			h = harness();
			const lane = await borrowStart("synced");
			await h.settle();
			h.advance(PROGRESS_INTERVAL_MS);
			await h.manager.tick();
			h.store.transitionLane(lane.name, "done-claimed", { event: "claimed" });
			h.store.transitionLane(lane.name, "closed", { event: "landed" }, { land: { state: "landed", attempts: 0 } });
			await h.manager.tick();
			await h.settle();
			expect(edits().length).toBeGreaterThan(0);
			expect(edits((call) => call.messageId !== lane.meta.statusTs)).toEqual([]);
			expect(h.store.getLane(lane.name)?.meta.renderedRoot).toBeUndefined();
		});

		test("failLaunch archives nothing and posts its ❌ notice in the thread", async () => {
			const sessions = new FakeSessionStore();
			h = harness({
				driver: (_origin, sessionDir) =>
					new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true, commands: [] }),
			});
			const lane = await borrowStart("refused", { workflow: { name: "ulw-plan", reason: "plan" } });
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("closed");
			expect(archives()).toEqual([]);
			const notice = creates((call) => (call.content ?? "").startsWith("❌ 레인을 시작하지 못했습니다"));
			expect(notice).toHaveLength(1);
			expect(notice[0]?.channelId).toBe(THREAD);
			expect(edits((call) => call.messageId !== lane.meta.statusTs)).toEqual([]);
		});

		test("a start failing after its status was posted turns that status ❌ (no button) and posts no new ❌", async () => {
			h = harness();
			const insert = h.store.insertLane.bind(h.store);
			h.store.insertLane = () => {
				throw new Error("UNIQUE constraint failed: lanes.thread_ref");
			};
			await expect(borrowStart("raced")).rejects.toThrow("UNIQUE");
			h.store.insertLane = insert;
			const status = creates((call) => (call.content ?? "").startsWith("⏳ raced"))[0];
			expect(edits()).toEqual([
				expect.objectContaining({ channelId: THREAD, messageId: status?.id, content: "❌ raced", components: [] }),
			]);
			expect(creates((call) => (call.content ?? "").startsWith("❌"))).toEqual([]);
			expect(archives()).toEqual([]);
			expect(h.store.listLanes()).toEqual([]);
		});

		test("when that ❌ edit fails, one ❌ message is posted in the thread instead", async () => {
			h = harness();
			h.store.insertLane = () => {
				throw new Error("UNIQUE constraint failed: lanes.thread_ref");
			};
			h.transport.failNext.editMessage = [new Error("edit down")];
			await expect(borrowStart("raced")).rejects.toThrow("UNIQUE");
			expect(creates((call) => call.content === "❌ raced").map((call) => call.channelId)).toEqual([THREAD]);
		});

		test("a start failing before its status was posted posts nothing in the thread", async () => {
			h = harness();
			h.transport.failNext.createMessage = [new Error("status post down")];
			await expect(borrowStart("early")).rejects.toThrow("status post down");
			// The one attempt is the refused status post; nothing follows it.
			expect(creates()).toHaveLength(1);
			expect(edits()).toEqual([]);
			expect(archives()).toEqual([]);
			// The thread is free again: the next start borrows it.
			const retry = await borrowStart("early");
			await h.settle();
			expect(retry.threadRef).toBe(THREAD_REF);
		});
	});
});

describe("lane-forum-thread", () => {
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
			driver: (_origin, sessionDir) =>
				new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true, commands: [] }),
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
});

// `작업: <제목> @<절대경로>` the owner writes in a lane's thread: a sibling lane of its own (own thread, own worktree)
// opens and the core answers there; the line is never a turn of that lane's session, open or closed.
describe("lane-sibling", () => {
	const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
	const SIBLING = "형제";
	const clock = { now: () => Date.now() };

	let home: TestHome;
	let repos: string[];
	let daemons: Daemon[];
	let drivers: Map<string, FakeOmpDriver>;
	let transport: WaitingDiscordTransport;

	beforeEach(() => {
		home = makeHome("jabbu-lane-sibling-");
		repos = [];
		daemons = [];
		drivers = new Map();
		// A Discord transport that knows the server channel the lanes open in.
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
	});

	afterEach(async () => {
		for (const daemon of daemons) await daemon.stop();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	/** Lanes open in the server channel; a DM conversation asks for them there. */
	async function startDaemon(): Promise<Daemon> {
		const daemon = testDaemon({
			config: {
				...home.config,
				channels: { discord: { ...(home.config.channels.discord as DiscordChannelConfig), laneChannelId: CHANNEL } },
				// A lane start must not depend on how many omp sessions this machine runs right now.
				hostSessionCeiling: 0,
			},
			channels: [discordBinding(transport)],
			log: createLogger({ sink: () => undefined, clock, redact }),
			driverFactory: (origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: new FakeSessionStore() });
				drivers.set(origin, driver);
				return driver;
			},
		});
		daemons.push(daemon);
		await daemon.start();
		return daemon;
	}

	/** A snowflake-sized message id from a small number. */
	const messageId = (n: number): string => String(710_000_000_000_000_000n + BigInt(n));
	const inboundId = (n: number): string => `${CHANNEL}:${messageId(n)}`;

	/** The owner writes in a Discord thread (a thread is a channel of its own, named by its root message). */
	const ownerMessage = (content: string, n: number, thread: string) =>
		transport.emitMessage({
			id: messageId(n),
			channel_id: thread,
			guild_id: GUILD,
			author: { id: OWNER },
			content,
			type: 0,
		});

	/** `prompt:` and `steer:` calls the omp child of `originKey` received: the turns of that conversation. */
	const turnsOf = (originKey: string): string[] =>
		(drivers.get(originKey)?.calls ?? []).filter((call) => call.startsWith("prompt:") || call.startsWith("steer:"));

	/** Adds one more commit, as a lane doing real work would. */
	function commitMore(repo: string): void {
		writeFileSync(join(repo, `work-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`), "work\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "work");
	}

	/** A working lane `title` on a new repository, started from the DM: its first turn answered, its thread rooted at `🔄 <title>`. */
	async function openLane(daemon: Daemon, title: string): Promise<{ lane: LaneRow; repo: string; rootId: string }> {
		const repo = makeRepo(repos);
		await daemon.inject({ origin: DM_ORIGIN, asOwner: true, text: `작업: ${title} @${repo}` });
		await transport.waitForPosts((text) => text === `🔄 ${title}`);
		await transport.waitForPosts((text) => text.startsWith(`ECHO 작업: ${title}`));
		const lane = daemon.store.getLane(title);
		expect(lane?.status).toBe("working");
		return { lane: lane as LaneRow, repo, rootId: transport.posts((text) => text === `🔄 ${title}`)[0]?.id ?? "" };
	}

	/** The lane's own `jabbu_claim_done` on a new commit: verified by the core, the lane closes. */
	async function closeLane(daemon: Daemon, lane: LaneRow): Promise<void> {
		commitMore(lane.cwd);
		const claim = daemon.hostToolsFor(lane.originKey).find((tool) => tool.name === "jabbu_claim_done");
		const signal = new AbortController().signal;
		expect(await claim?.execute({ repo: lane.cwd, commit: "HEAD", summary: "done" }, { signal })).toContain(
			"검증 통과",
		);
		expect(daemon.store.getLane(lane.name)?.status).toBe("closed");
	}

	/** The first post the parent thread gets for the sibling line: the start's answer, or the lane session's own turn. */
	const siblingAnswer = (text: string): boolean =>
		text.includes(`작업 레인 \`${SIBLING}\``) || text.includes(`작업: ${SIBLING} @`);

	/** The sibling lane opened by the line, once its own first turn has answered. */
	async function openedSibling(daemon: Daemon, repo: string, n: number, thread: string): Promise<LaneRow> {
		ownerMessage(`작업: ${SIBLING} @${repo}`, n, thread);
		await transport.waitForPosts(siblingAnswer);
		const sibling = daemon.store.listLanes().find((lane) => lane.title === SIBLING);
		expect(sibling?.status).toBe("working");
		await transport.waitForPosts((text) => text.startsWith(`ECHO 작업: ${SIBLING}`));
		return sibling as LaneRow;
	}

	/** The core's own answer to owner message `n`: the delivery of the row's `lane:` op. */
	const settledAnswer = (daemon: Daemon, originKey: string, n: number): string | undefined =>
		daemon.store
			.listDeliveries({ originKey })
			.find((delivery) => delivery.opRef === daemon.store.getInbound(inboundId(n))?.opRef)?.body;

	describe("AC-1·AC-2: `작업:` in a lane's thread opens a sibling lane", () => {
		test("AC-1: working lane: the sibling opens, the row is settled in the thread and never routed to the lane session", async () => {
			const daemon = await startDaemon();
			const { lane: parent, repo, rootId } = await openLane(daemon, "parent");
			const turnsBefore = turnsOf(parent.originKey).length;

			const sibling = await openedSibling(daemon, repo, 100, rootId);

			const row = daemon.store.getInbound(inboundId(100));
			expect(row).toMatchObject({
				originKey: parent.originKey,
				state: "answered",
				textRef: `작업: ${SIBLING} @${repo}`,
			});
			expect(row?.opRef).toStartWith("lane:");
			expect(
				daemon.store.listDeliveries({ originKey: parent.originKey }).find((d) => d.opRef === row?.opRef),
			).toMatchObject({
				threadRef: parent.threadRef,
			});
			expect(settledAnswer(daemon, parent.originKey, 100)).toContain("작업 레인");
			// The sibling's first prompt is the only turn that carries the line: the lane session got neither prompt nor steer.
			expect(turnsOf(parent.originKey).slice(turnsBefore)).toEqual([]);
			expect(turnsOf(sibling.originKey)).toHaveLength(1);
			expect(daemon.store.getLane("parent")?.status).toBe("working");
			// A lane session still has no `jabbu_work_start`: the line is chat input to the core, not a tool.
			expect(daemon.hostToolsFor(parent.originKey).map((tool) => tool.name)).not.toContain("jabbu_work_start");
		});

		test("AC-2: closed lane: the sibling opens too and the row has no closed-lane question prefix", async () => {
			const daemon = await startDaemon();
			const { lane: parent, repo, rootId } = await openLane(daemon, "parent");
			await closeLane(daemon, parent);
			const turnsBefore = turnsOf(parent.originKey).length;

			await openedSibling(daemon, repo, 200, rootId);

			const row = daemon.store.getInbound(inboundId(200));
			expect(row).toMatchObject({
				originKey: parent.originKey,
				state: "answered",
				textRef: `작업: ${SIBLING} @${repo}`,
			});
			expect(row?.textRef !== undefined && isClosedLaneQuestion(row.textRef)).toBe(false);
			const after = daemon.store.getLane("parent");
			expect(after?.status).toBe("closed");
			expect(after?.history.at(-1)?.event).not.toBe("owner_question");
			expect(turnsOf(parent.originKey).slice(turnsBefore)).toEqual([]);
		});
	});

	describe("AC-3·AC-4: where the sibling opens, and a malformed line", () => {
		test("AC-3: the sibling has its own thread and worktree (the parent's thread is never borrowed); a web origin is refused", async () => {
			const daemon = await startDaemon();
			const { lane: parent, repo, rootId } = await openLane(daemon, "parent");

			const sibling = await openedSibling(daemon, repo, 300, rootId);

			const root = transport.posts((text) => text === `🔄 ${SIBLING}`)[0];
			expect(sibling.threadRef).toBe(`${CHANNEL}:${root?.id}`);
			expect(sibling.threadRef).not.toBe(parent.threadRef);
			expect(sibling.meta.borrowedThread).not.toBe(true);
			expect(sibling.cwd).toStartWith(`${repo}-l-`);
			expect(sibling.cwd).not.toBe(parent.cwd);
			expect(transport.calls.filter((call) => call.method === "startThread")).toHaveLength(2);

			// No lane can be started under a web conversation (the start refuses it before any row), so the row is written by
			// hand: a `작업:` line in its thread takes the sibling path and keeps that refusal.
			const webOrigin = "web/dm/w_abcdef1234567890";
			const webThread = messageId(900);
			transport.setChannel({ id: webThread, type: 11, parentId: CHANNEL, guildId: GUILD });
			daemon.store.insertLane({
				name: "weblane",
				title: "weblane",
				threadRef: `${CHANNEL}:${webThread}`,
				originKey: webOrigin,
				cwd: home.dir,
				sessionDir: join(home.dir, "sessions", "weblane"),
				meta: { startedAt: 0, lastProgressAt: 0, steerSeq: 0 },
			});
			const waiting = transport.waitForPosts((text) => text.includes(WEB_LANE_REFUSED));
			ownerMessage(`작업: ${SIBLING} @${repo}`, 301, webThread);
			await waiting;
			expect(
				daemon.store
					.listLanes()
					.map((lane) => lane.title)
					.sort(),
			).toEqual(["weblane", "parent", SIBLING].sort());
			expect(daemon.store.getInbound(inboundId(301))).toMatchObject({ originKey: webOrigin, state: "answered" });
			expect(turnsOf(webOrigin)).toEqual([]);
		});

		test("AC-4: `작업:` with `~` or a relative path is answered in the lane's thread with the format refusal", async () => {
			const daemon = await startDaemon();
			const { lane: parent, rootId } = await openLane(daemon, "parent");
			const turnsBefore = turnsOf(parent.originKey).length;

			const lines = [
				[400, "작업: 제목 @~/x"],
				[401, "작업: 제목 @./x"],
			] as const;
			for (const [index, [n, text]] of lines.entries()) {
				const refusal = `⚠️ ${laneTriggerRefusal(text) ?? ""}`;
				// Whatever the thread gets for the line ends the wait: the refusal (the same notice for both lines, so the
				// index-th one), or the lane session's turn on it.
				const waiting = transport.waitForPosts((post) => post.includes(text) || post.includes(refusal), index + 1);
				ownerMessage(text, n, rootId);
				await waiting;
				expect(daemon.store.getInbound(inboundId(n))).toMatchObject({
					originKey: parent.originKey,
					state: "answered",
					textRef: text,
				});
				expect(daemon.store.getInbound(inboundId(n))?.opRef).toStartWith("lane:");
				expect(settledAnswer(daemon, parent.originKey, n)).toBe(refusal);
			}

			expect(daemon.store.listLanes().map((lane) => lane.title)).toEqual(["parent"]);
			expect(turnsOf(parent.originKey).slice(turnsBefore)).toEqual([]);
		});
	});
});
