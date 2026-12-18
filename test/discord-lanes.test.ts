import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DiscordCallError } from "../src/channel/discord-errors";
import type { JabbuConfig } from "../src/config";
import type { Daemon } from "../src/daemon/daemon";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import { chooseTags, isForumChannel, requiresTag } from "../src/discord/forum-post";
import { DiscordRest } from "../src/discord/rest";
import { titledThreadName, withoutThreadWord } from "../src/discord/thread-status";
import { type DiscordChannelInfo, parseChannelInfo } from "../src/discord/transport";
import { laneDiscardActionId, laneMergeActionId, lanePauseActionId, laneResumeActionId } from "../src/lanes/card";
import { PROGRESS_INTERVAL_MS } from "../src/lanes/manager-constants";
import { createLogger, type LogFields, type Logger } from "../src/log";
import { redact } from "../src/redact";
import { spawnSystemPrompt } from "../src/safety/prompt";
import type { LaneRow } from "../src/store/lane-rows";
import { makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { git, makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";

// Work lanes on Discord: a lane lives in a Discord thread of a server text
// channel — root in the parent, a thread started from it, status and cards inside — and the owner drives it with the
// same words and buttons as everywhere else. Everything git-related stays on this machine; Discord is a fake transport.
describe("discord-lanes", () => {
	// gitleaks:allow (fake snowflakes below)
	const GUILD = "900000000000000000";
	const CH = "111111111111111111";
	const ASK_THREAD = "222222222222222222";
	const LANE_CH = "333333333333333333";
	const DM = "123456789012345678";
	const THREAD_ORIGIN = `discord/ch/${CH}/t/${ASK_THREAD}`;
	/** A channel command's origin (no thread of its own): its lanes open their own thread, never borrow one. */
	const CHANNEL_ORIGIN = `discord/ch/${CH}`;
	const DM_ORIGIN = `discord/dm/${DM}`;
	const signal = new AbortController().signal;
	const quietLog: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

	type Create = Extract<FakeDiscordCall, { method: "createMessage" }>;
	type Edit = Extract<FakeDiscordCall, { method: "editMessage" }>;

	let home: TestHome;
	let repos: string[];
	let daemons: Daemon[];
	let now: number;
	let seq: bigint;

	beforeEach(() => {
		home = makeHome("jabbu-discord-lanes-");
		repos = [];
		daemons = [];
		now = Date.now();
		seq = 0n;
	});

	afterEach(async () => {
		for (const daemon of daemons) await daemon.stop();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	/** A Discord transport that knows the server channels (and, after a restart, the lane threads) of the test. */
	function discordTransport(threads: Array<{ id: string; parentId: string }> = []): WaitingDiscordTransport {
		const transport = new WaitingDiscordTransport();
		for (const id of [CH, LANE_CH]) transport.setChannel({ id, type: 0, guildId: GUILD });
		transport.setChannel({ id: ASK_THREAD, type: 11, parentId: CH, guildId: GUILD });
		for (const thread of threads) transport.setChannel({ ...thread, type: 11, guildId: GUILD });
		return transport;
	}

	async function boot(discord: WaitingDiscordTransport, laneChannelId?: string): Promise<Daemon> {
		const config = home.config;
		const discordConfig = config.channels.discord as NonNullable<JabbuConfig["channels"]["discord"]>;
		const sessions = new FakeSessionStore();
		const daemon = testDaemon({
			config: {
				...config,
				channels: {
					...config.channels,
					discord: { ...discordConfig, ...(laneChannelId === undefined ? {} : { laneChannelId }) },
				},
			},
			channels: [new DiscordBinding(new DiscordChannel(discord, { ownerUserId: OWNER }))],
			log: createLogger({ sink: () => undefined, clock: { now: () => now }, redact }),
			clock: { now: () => now },
			stopDrainMs: 10,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		daemons.push(daemon);
		await daemon.start();
		return daemon;
	}

	const nextId = (): string => {
		seq += 1n;
		return String(710_000_000_000_000_000n + seq);
	};

	const creates = (discord: WaitingDiscordTransport, match: (call: Create) => boolean): Create[] =>
		discord.calls.filter((call): call is Create => call.method === "createMessage" && match(call));

	const edits = (discord: WaitingDiscordTransport, match: (call: Edit) => boolean): Edit[] =>
		discord.calls.filter((call): call is Edit => call.method === "editMessage" && match(call));

	const renames = (discord: WaitingDiscordTransport): string[] =>
		discord.calls.flatMap((call) => (call.method === "patchChannel" && call.name !== undefined ? [call.name] : []));

	const customIds = (components: unknown): string[] =>
		((components as Array<{ components: Array<{ custom_id: string }> }> | undefined) ?? []).flatMap((row) =>
			row.components.map((button) => button.custom_id),
		);

	async function workStart(daemon: Daemon, origin: string, title: string, repo: string): Promise<unknown> {
		const tool = daemon.hostToolsFor(origin).find((candidate) => candidate.name === "jabbu_work_start");
		if (!tool) throw new Error(`jabbu_work_start missing for ${origin}`);
		return tool.execute({ title, cwd: repo }, { signal });
	}

	/** Starts a lane from the owner's server channel (its own thread) and waits for its first turn's answer there. */
	async function startLane(
		daemon: Daemon,
		discord: WaitingDiscordTransport,
		title: string,
	): Promise<{ lane: LaneRow; root: Create; result: unknown }> {
		const repo = makeRepo(repos);
		const result = await workStart(daemon, CHANNEL_ORIGIN, title, repo);
		const root = creates(discord, (call) => call.content === `🔄 ${title}`)[0];
		if (root === undefined) throw new Error("no lane root posted");
		await discord.waitForPosts((text) => text.includes("ECHO 작업:"));
		const lane = daemon.store.getLane(title);
		if (lane === undefined) throw new Error("no lane row");
		return { lane, root, result };
	}

	function ownerInThread(discord: WaitingDiscordTransport, thread: string, content: string): Promise<void> {
		return discord.emitMessage({
			id: nextId(),
			channel_id: thread,
			guild_id: GUILD,
			author: { id: OWNER },
			content,
			type: 0,
		});
	}

	function click(discord: WaitingDiscordTransport, customId: string, message: { id: string; channelId: string }) {
		const id = nextId();
		return discord.emitInteraction({
			id,
			application_id: "600000000000000000",
			type: 3,
			token: `token-${id}`,
			channel_id: message.channelId,
			guild_id: GUILD,
			member: { user: { id: OWNER } },
			data: { custom_id: customId, component_type: 2 },
			message: { id: message.id, channel_id: message.channelId },
		});
	}

	/** Commits a file in the lane worktree and claims it done; resolves once the Outcome card is in the lane thread. */
	async function claim(daemon: Daemon, discord: WaitingDiscordTransport, lane: LaneRow, file: string): Promise<Create> {
		const cards = () => creates(discord, (call) => (call.content ?? "").includes("머지 대기"));
		const before = cards().length;
		writeFileSync(join(lane.cwd, file), `${file}\n`);
		git(lane.cwd, "add", "--", file);
		git(lane.cwd, "commit", "-q", "-m", `add ${file}`);
		const tool = daemon.hostToolsFor(lane.originKey).find((candidate) => candidate.name === "jabbu_claim_done");
		await tool?.execute({ repo: lane.cwd, commit: "HEAD", summary: `${file} 추가` }, { signal });
		await discord.waitForPosts((text) => text.includes("머지 대기"), before + 1);
		const card = cards()[before];
		if (card === undefined) throw new Error("no Outcome card");
		return card;
	}

	describe("a lane started from a Discord server channel", () => {
		test("root in the parent channel, a thread started from it, status with ⏸ inside; threadRef is <parent>:<root>", async () => {
			const discord = discordTransport();
			const daemon = await boot(discord);
			const { lane, root, result } = await startLane(daemon, discord, "d-lane");

			expect(root.channelId).toBe(CH);
			expect(root.messageReference).toBeUndefined();
			const started = discord.calls.findIndex((call) => call.method === "startThread");
			expect(discord.calls[started]).toMatchObject({
				method: "startThread",
				channelId: CH,
				messageId: root.id,
				name: "[working] d-lane",
			});
			const status = creates(discord, (call) => (call.content ?? "").startsWith("⏳ d-lane"))[0];
			expect(status?.channelId).toBe(root.id);
			expect(customIds(status?.components)).toEqual([lanePauseActionId("d-lane")]);
			expect(discord.calls.indexOf(root)).toBeLessThan(started);
			expect(started).toBeLessThan(discord.calls.indexOf(status as Create));
			expect(lane.threadRef).toBe(`${CH}:${root.id}`);
			expect(lane.meta.statusTs).toBe(status?.id);
			// The tool's answer carries the lane thread's link, which the session passes on to the owner.
			expect(String(result)).toContain(`https://discord.com/channels/${GUILD}/${root.id}`);
			// The first turn's answer is in the lane thread.
			expect(creates(discord, (call) => (call.content ?? "").includes("ECHO 작업:"))[0]?.channelId).toBe(root.id);
			// The lane session uploads and is told to upload with the Discord tool.
			const names = daemon.hostToolsFor(lane.originKey).map((tool) => tool.name);
			expect(names).toContain("discord_send_file");
			const prompt = spawnSystemPrompt({
				secretsDir: "/s",
				originKey: lane.originKey,
				sessionDir: join(home.dir, "prompt-session"),
				surface: daemon.floorsSurfaceFor(lane.originKey),
				now: Date.now(),
				log: quietLog,
			});
			expect(prompt).toContain("discord_send_file");
		});

		test("unmentioned owner messages in the lane thread reach the lane; 멈춰·계속·!reopen·폐기해 act on the lane", async () => {
			const discord = discordTransport();
			const daemon = await boot(discord);
			const { lane, root } = await startLane(daemon, discord, "t-lane");
			const thread = root.id;

			await ownerInThread(discord, thread, "멈춰");
			await discord.waitForPosts((text) => text.includes("멈췄습니다"));
			expect(daemon.store.getLane("t-lane")?.status).toBe("paused");
			expect(creates(discord, (call) => (call.content ?? "").includes("멈췄습니다"))[0]?.channelId).toBe(thread);
			// The thread name carries the state word: waiting while the owner holds it, working again after 계속.
			await discord.waitForCall((call) => call.method === "patchChannel" && call.name === "[waiting] t-lane");
			await ownerInThread(discord, thread, "계속");
			await discord.waitForPosts((text) => text.includes("재개했습니다"));
			expect(daemon.store.getLane("t-lane")?.status).toBe("working");
			await discord.waitForCall((call) => call.method === "patchChannel" && call.name === "[working] t-lane");

			await ownerInThread(discord, thread, "지금 어디까지 했어?");
			await discord.waitForPosts((text) => text.includes("ECHO 지금 어디까지 했어?"));
			const asked = daemon.store.listInbound().find((row) => row.textRef === "지금 어디까지 했어?");
			expect(asked?.originKey).toBe(lane.originKey);
			expect(asked?.threadRef).toBe(lane.threadRef);

			await claim(daemon, discord, lane, "a.txt");
			expect(daemon.store.getLane("t-lane")?.status).toBe("closed");
			expect(renames(discord)).toContain("[done] t-lane");
			await ownerInThread(discord, thread, "!reopen b.txt도 추가해");
			await discord.waitForPosts((text) => text.includes("b.txt도 추가해"));
			expect(daemon.store.getLane("t-lane")?.status).toBe("working");

			await claim(daemon, discord, lane, "b.txt");
			await ownerInThread(discord, thread, "폐기해");
			await discord.waitForPosts((text) => text.includes("폐기했습니다"));
			expect(daemon.store.getLane("t-lane")?.meta.land?.state).toBe("discarded");
		});

		test("머지해 lands the lane; #sync edits the root to ✅ in the parent channel", async () => {
			const discord = discordTransport();
			const daemon = await boot(discord);
			const { lane, root } = await startLane(daemon, discord, "m-lane");
			await claim(daemon, discord, lane, "m.txt");
			await ownerInThread(discord, root.id, "머지해");
			await discord.waitForCall((call) => call.method === "editMessage" && call.content === "✅ m-lane");
			expect(daemon.store.getLane("m-lane")?.meta.land?.state).toBe("landed");
			expect(
				edits(discord, (call) => call.content === "✅ m-lane").map((call) => [call.channelId, call.messageId]),
			).toEqual([[CH, root.id]]);
		});
	});

	describe("lane buttons clicked on Discord", () => {
		test("⏸ and ▶ on the status message inside the thread hold and release the lane; the status is redrawn there", async () => {
			const discord = discordTransport();
			const daemon = await boot(discord);
			const { lane, root } = await startLane(daemon, discord, "b-lane");
			const status = { id: lane.meta.statusTs ?? "", channelId: root.id };

			await click(discord, lanePauseActionId("b-lane"), status);
			await discord.waitForPosts((text) => text.includes("멈췄습니다"));
			expect(daemon.store.getLane("b-lane")?.status).toBe("paused");
			const paused = edits(discord, (call) => call.content === "⏸ b-lane · 멈춤")[0];
			expect(paused).toMatchObject({ channelId: root.id, messageId: status.id });
			expect(customIds(paused?.components)).toEqual([laneResumeActionId("b-lane")]);

			await click(discord, laneResumeActionId("b-lane"), status);
			await discord.waitForPosts((text) => text.includes("재개했습니다"));
			expect(daemon.store.getLane("b-lane")?.status).toBe("working");
		});

		test("머지 and 폐기 on the Outcome card in the thread land and discard", async () => {
			const discord = discordTransport();
			const daemon = await boot(discord);
			const merged = await startLane(daemon, discord, "merge-lane");
			const mergeCard = await claim(daemon, discord, merged.lane, "x.txt");
			expect(mergeCard.channelId).toBe(merged.root.id);
			expect(customIds(mergeCard.components)).toEqual([
				laneMergeActionId("merge-lane"),
				laneDiscardActionId("merge-lane"),
			]);
			await click(discord, laneMergeActionId("merge-lane"), { id: mergeCard.id, channelId: merged.root.id });
			await discord.waitForCall((call) => call.method === "editMessage" && call.content === "✅ merge-lane");
			expect(daemon.store.getLane("merge-lane")?.meta.land?.state).toBe("landed");

			const dropped = await startLane(daemon, discord, "drop-lane");
			const dropCard = await claim(daemon, discord, dropped.lane, "y.txt");
			await click(discord, laneDiscardActionId("drop-lane"), { id: dropCard.id, channelId: dropped.root.id });
			expect(daemon.store.getLane("drop-lane")?.meta.land?.state).toBe("discarded");
			// The card is redrawn in place inside the thread, without its buttons.
			const redrawn = edits(discord, (call) => call.messageId === dropCard.id).at(-1);
			expect(redrawn?.channelId).toBe(dropped.root.id);
			expect(redrawn?.components).toEqual([]);
		});
	});

	describe("#sync after a restart", () => {
		test("a fresh port with empty caches still edits the status message in the thread channel", async () => {
			const first = discordTransport();
			const daemon = await boot(first);
			const { lane, root } = await startLane(daemon, first, "r-lane");
			await daemon.stop();

			const discord = discordTransport([{ id: root.id, parentId: CH }]);
			const second = await boot(discord);
			now += PROGRESS_INTERVAL_MS + 60_000;
			await second.sweep();
			const edit = await discord.waitForCall(
				(call) => call.method === "editMessage" && call.messageId === lane.meta.statusTs,
			);
			expect(edit).toMatchObject({ channelId: root.id });
			expect((edit as Edit).content).toStartWith("⏳ r-lane");
		});
	});

	describe("lanes asked for from a Discord DM", () => {
		test("with laneChannelId: the lane opens in that channel and the DM gets the lane thread's link", async () => {
			const discord = discordTransport();
			const daemon = await boot(discord, LANE_CH);
			expect(daemon.hostToolsFor(DM_ORIGIN).map((tool) => tool.name)).toContain("jabbu_work_start");
			const repo = makeRepo(repos);
			const ask = nextId();
			await discord.emitMessage({
				id: ask,
				channel_id: DM,
				author: { id: OWNER },
				content: `작업: dm-lane @${repo}`,
				type: 0,
			});
			await discord.waitForPosts((text) => text.includes("작업 레인 `dm-lane`을 시작했습니다"));
			const root = creates(discord, (call) => call.content === "🔄 dm-lane")[0];
			expect(root?.channelId).toBe(LANE_CH);
			expect(discord.calls).toContainEqual(
				expect.objectContaining({ method: "startThread", channelId: LANE_CH, messageId: root?.id }),
			);
			const reply = creates(discord, (call) => (call.content ?? "").includes("작업 레인 `dm-lane`을 시작했습니다"))[0];
			expect(reply?.channelId).toBe(DM);
			expect(reply?.content).toContain(`https://discord.com/channels/${GUILD}/${root?.id}`);
			expect(daemon.store.getLane("dm-lane")?.threadRef).toBe(`${LANE_CH}:${root?.id}`);
		});

		test("작업: asked twice for the same title and path answers with the open lane, not a second start", async () => {
			const discord = discordTransport();
			const daemon = await boot(discord, LANE_CH);
			const repo = makeRepo(repos);
			const ask = (content: string) =>
				discord.emitMessage({ id: nextId(), channel_id: DM, author: { id: OWNER }, content, type: 0 });
			await ask(`작업: twice @${repo}`);
			await discord.waitForPosts((text) => text.includes("작업 레인 `twice`을 시작했습니다"));
			await ask(`작업: twice @${repo}`);
			await discord.waitForPosts((text) => text.includes("같은 작업 레인 `twice`이 이미 열려 있어"));
			expect(creates(discord, (call) => call.content === "🔄 twice")).toHaveLength(1);
			expect(creates(discord, (call) => (call.content ?? "").includes("시작했습니다"))).toHaveLength(1);
			expect(daemon.store.listLanes()).toHaveLength(1);
		});

		test("without laneChannelId: no jabbu_work_start, the prompt and the 작업: answer name the setting", async () => {
			const discord = discordTransport();
			const daemon = await boot(discord);
			const names = daemon.hostToolsFor(DM_ORIGIN).map((tool) => tool.name);
			expect(names).not.toContain("jabbu_work_start");
			expect(names).toContain("jabbu_monitor_add");
			// A server thread needs no setting: the lane opens in its own channel.
			expect(daemon.hostToolsFor(THREAD_ORIGIN).map((tool) => tool.name)).toContain("jabbu_work_start");
			const prompt = spawnSystemPrompt({
				secretsDir: "/s",
				originKey: DM_ORIGIN,
				sessionDir: join(home.dir, "prompt-session"),
				surface: daemon.floorsSurfaceFor(DM_ORIGIN),
				now: Date.now(),
				log: quietLog,
			});
			expect(prompt).toContain("channels.discord.laneChannelId");

			const repo = makeRepo(repos);
			await discord.emitMessage({
				id: nextId(),
				channel_id: DM,
				author: { id: OWNER },
				content: `작업: no-lane @${repo}`,
				type: 0,
			});
			await discord.waitForPosts((text) => text.includes("channels.discord.laneChannelId"));
			const reply = creates(discord, (call) => (call.content ?? "").includes("channels.discord.laneChannelId"))[0];
			expect(reply?.channelId).toBe(DM);
			expect(reply?.content).toContain("작업 레인을 시작하지 못했습니다");
			expect(daemon.store.getLane("no-lane")).toBeUndefined();
			expect(creates(discord, (call) => call.content === "🔄 no-lane")).toHaveLength(0);
		});

		test("작업: with ~ or a relative path replies with the format hint and starts no lane", async () => {
			const discord = discordTransport();
			const daemon = await boot(discord, LANE_CH);
			await discord.emitMessage({
				id: nextId(),
				channel_id: DM,
				author: { id: OWNER },
				content: "작업: 정리 @~/x",
				type: 0,
			});
			await discord.waitForPosts((text) => text.includes("형식은 `작업: <제목> @<절대경로>`"));
			const reply = creates(discord, (call) => (call.content ?? "").includes("형식은"))[0];
			expect(reply?.channelId).toBe(DM);
			expect(reply?.content).not.toContain("공백이 든 경로");
			expect(daemon.store.listLanes()).toHaveLength(0);
		});
	});

	describe("a path with a space", () => {
		test("a lane is not started in the prefix repository when the longer path is a directory", async () => {
			const discord = discordTransport();
			const daemon = await boot(discord, LANE_CH);
			const outer = makeRepo(repos, "jabbu-spc-");
			const spaced = `${outer} proj`;
			mkdirSync(spaced);
			await discord.emitMessage({
				id: nextId(),
				channel_id: DM,
				author: { id: OWNER },
				content: `작업: 고쳐줘 @${spaced}`,
				type: 0,
			});
			await discord.waitForPosts((text) => text.includes("공백이 있는 경로는 쓸 수 없으니"));
			expect(daemon.store.listLanes()).toHaveLength(0);
			// The same words after a path whose longer form is no directory still start the lane.
			await discord.emitMessage({
				id: nextId(),
				channel_id: DM,
				author: { id: OWNER },
				content: `작업: 고쳐줘 @${outer} proj2 부분만`,
				type: 0,
			});
			await discord.waitForPosts((text) => text.includes("작업 레인 `고쳐줘`을 시작했습니다"));
			expect(daemon.store.listLanes().map((lane) => lane.meta.requestedCwd)).toEqual([outer]);
		});
	});

	describe("a thread Discord refuses", () => {
		test("a failed openThread marks the root ❌ and leaves no lane, worktree or branch", async () => {
			const discord = discordTransport();
			const daemon = await boot(discord);
			const repo = makeRepo(repos);
			discord.failNext.startThread = [
				new DiscordCallError("definitive", "discord_http_403:50001 Missing Access", 403, 50001),
			];
			await expect(workStart(daemon, CHANNEL_ORIGIN, "f-lane", repo)).rejects.toThrow("Missing Access");
			const root = creates(discord, (call) => call.content === "🔄 f-lane")[0];
			expect(
				edits(discord, (call) => call.messageId === root?.id).map((call) => [call.channelId, call.content]),
			).toEqual([[CH, "❌ f-lane"]]);
			expect(daemon.store.getLane("f-lane")).toBeUndefined();
			expect(creates(discord, (call) => (call.content ?? "").startsWith("⏳ f-lane"))).toHaveLength(0);
			expect(readdirSync(dirname(repo)).filter((entry) => entry.startsWith(`${basename(repo)}-l-`))).toEqual([]);
			expect(git(repo, "branch", "--list", "lane/*")).toBe("");
		});
	});

	describe("thread state words", () => {
		test("the word replaces whichever word was there and the rest of the name stays", () => {
			expect(titledThreadName("Fix login", "working")).toBe("[working] Fix login");
			expect(titledThreadName("[working] Fix login", "done")).toBe("[done] Fix login");
			expect(titledThreadName("[done] [waiting] x", "working")).toBe("[working] x");
		});

		test("a name that would be empty is left alone, and a long one is cut after the word", () => {
			expect(titledThreadName("[done] ", "working")).toBeUndefined();
			const long = titledThreadName("x".repeat(95), "waiting") ?? "";
			expect(long).toStartWith("[waiting] ");
			expect(long.length).toBe(100);
		});

		test("the state word is not part of the place a turn sees", () => {
			// The word changes every turn; the place must not, or the purpose memo is re-sent each time.
			expect(withoutThreadWord("[working] 배포 순서 정리해줘")).toBe("배포 순서 정리해줘");
			expect(withoutThreadWord("[done] [waiting] x")).toBe("x");
			expect(withoutThreadWord("Fix login")).toBe("Fix login");
			expect(withoutThreadWord("[done] ")).toBe("");
		});
	});
});

// Lane threads as forum posts: channel parsing, tag choice, the one-shot post creation and its REST body.
describe("discord-forum-post", () => {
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
			expect(transport.calls.filter((call) => call.method === "getChannel" && call.channelId === FORUM)).toHaveLength(
				1,
			);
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

			const thread = await client.createForumPost({
				channelId: FORUM,
				name: "제목",
				content: "글",
				appliedTags: ["t1"],
			});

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
});
