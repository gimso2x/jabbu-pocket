import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DiscordCallError } from "../src/channel/discord-errors";
import { withoutThreadWord } from "../src/channel/thread-word";
import type { JabbuConfig } from "../src/config";
import type { Daemon } from "../src/daemon/daemon";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import { threadPlace, titledThreadName } from "../src/discord/thread-status";
import {
	laneDiscardActionId,
	laneFixActionId,
	laneMergeActionId,
	lanePauseActionId,
	laneResumeActionId,
} from "../src/lanes/card";
import { PROGRESS_INTERVAL_MS } from "../src/lanes/manager-constants";
import { createLogger, type Logger } from "../src/log";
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
				name: "🔄 d-lane",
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
			await discord.waitForCall((call) => call.method === "patchChannel" && call.name === "⏳ t-lane");
			await ownerInThread(discord, thread, "계속");
			await discord.waitForPosts((text) => text.includes("재개했습니다"));
			expect(daemon.store.getLane("t-lane")?.status).toBe("working");
			await discord.waitForCall((call) => call.method === "patchChannel" && call.name === "🔄 t-lane");

			await ownerInThread(discord, thread, "지금 어디까지 했어?");
			await discord.waitForPosts((text) => text.includes("ECHO 지금 어디까지 했어?"));
			const asked = daemon.store.listInbound().find((row) => row.textRef === "지금 어디까지 했어?");
			expect(asked?.originKey).toBe(lane.originKey);
			expect(asked?.threadRef).toBe(lane.threadRef);

			await claim(daemon, discord, lane, "a.txt");
			expect(daemon.store.getLane("t-lane")?.status).toBe("closed");
			expect(renames(discord)).toContain("✅ t-lane");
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

	describe("고쳐서 다시 올리기 on a blocked landing's card", () => {
		const FIX_MARKER = "🔘 고쳐서 다시 올리기 (버튼)";

		/** A closed lane whose landing the dirty base checkout blocked; `card` is its `머지 막힘` card. */
		async function blockedLane(title: string) {
			const discord = discordTransport();
			const daemon = await boot(discord);
			const { lane, root } = await startLane(daemon, discord, title);
			const asked = await claim(daemon, discord, lane, "x.txt");
			const card = { id: asked.id, channelId: root.id };
			writeFileSync(join(lane.meta.repo ?? "", "README.md"), "owner's uncommitted edit\n");
			await click(discord, laneMergeActionId(title), card);
			const blocked = await discord.waitForCall(
				(call) =>
					call.method === "editMessage" && call.messageId === card.id && (call.content ?? "").includes("머지 막힘"),
			);
			return { discord, daemon, lane, root, card, blocked: blocked as Edit };
		}

		const marks = (discord: WaitingDiscordTransport) => creates(discord, (call) => call.content === FIX_MARKER);
		const requests = (daemon: Daemon) => daemon.store.listInbound().filter((row) => row.textRef.startsWith("!reopen"));

		test("reopens the lane with the block reason as quoted material; the next claim asks for the merge again", async () => {
			const { discord, daemon, lane, root, card, blocked } = await blockedLane("f-lane");
			expect(customIds(blocked.components)).toEqual([
				laneMergeActionId("f-lane"),
				laneFixActionId("f-lane"),
				laneDiscardActionId("f-lane"),
			]);
			const reason = daemon.store.getLane("f-lane")?.meta.land?.reason ?? "";
			expect(reason).toContain("README.md");

			daemon.store.patchLane("f-lane", undefined, { integrityApproval: { sha: "", fingerprint: "", at: 1 } });
			await click(discord, laneFixActionId("f-lane"), card);
			await discord.waitForPosts((text) => text.includes("ECHO !reopen"));
			expect(daemon.store.getLane("f-lane")?.meta.integrityApproval).toBeUndefined();
			expect(marks(discord).map((call) => call.channelId)).toEqual([root.id]);
			const reopened = daemon.store.getLane("f-lane");
			expect(reopened?.status).toBe("working");
			expect(reopened?.meta.land).toBeUndefined();
			expect(reopened?.history.at(-1)?.event).toBe("reopened");
			const [request, ...more] = requests(daemon);
			expect(more).toEqual([]);
			expect(request?.originKey).toBe(lane.originKey);
			// The reason sits inside the fence, never in the instruction above it.
			const [instruction, fence] = (request?.textRef ?? "").split(/<<<quoted-[^>\n]*>>>/);
			expect(instruction).not.toContain(reason);
			expect(fence).toContain(reason);
			const redrawn = await discord.waitForCall(
				(call) =>
					call.method === "editMessage" &&
					call.messageId === card.id &&
					(call.content ?? "").includes("다시 열었습니다"),
			);
			expect(customIds((redrawn as Edit).components)).toEqual([]);

			const next = await claim(daemon, discord, lane, "fixed.txt");
			expect(customIds(next.components)).toEqual([laneMergeActionId("f-lane"), laneDiscardActionId("f-lane")]);
			expect(daemon.store.getLane("f-lane")?.meta.land?.state).toBe("pending");
		});

		test("a double click asks once, and a later click on the old card asks nothing", async () => {
			const { discord, daemon, card } = await blockedLane("twice-lane");
			await Promise.all([
				click(discord, laneFixActionId("twice-lane"), card),
				click(discord, laneFixActionId("twice-lane"), card),
			]);
			await discord.waitForPosts((text) => text.includes("ECHO !reopen"));
			await click(discord, laneFixActionId("twice-lane"), card);
			await discord.waitForCall(
				(call) =>
					call.method === "editMessage" && call.messageId === card.id && (call.content ?? "").includes("이전 카드"),
			);
			expect(marks(discord)).toHaveLength(1);
			expect(requests(daemon)).toHaveLength(1);
		});

		test("a lane whose landing is not blocked is left closed", async () => {
			const discord = discordTransport();
			const daemon = await boot(discord);
			const { lane, root } = await startLane(daemon, discord, "ask-lane");
			const asked = await claim(daemon, discord, lane, "x.txt");
			await click(discord, laneFixActionId("ask-lane"), { id: asked.id, channelId: root.id });
			await discord.waitForPosts((text) => text.includes("머지가 막힌 레인이 아니라"));
			expect(daemon.store.getLane("ask-lane")?.status).toBe("closed");
			expect(requests(daemon)).toEqual([]);
		});

		test("a post Discord refuses leaves the lane blocked, says so, and the button works again", async () => {
			const { discord, daemon, card } = await blockedLane("retry-lane");
			discord.failNext.createMessage = [new DiscordCallError("definitive", "discord_http_403:50013", 403, 50013)];
			await click(discord, laneFixActionId("retry-lane"), card);
			await discord.waitForPosts((text) => text.includes("레인에 다시 맡기지 못했습니다"));
			expect(daemon.store.getLane("retry-lane")).toMatchObject({
				status: "closed",
				meta: { land: { state: "blocked" } },
			});
			await click(discord, laneFixActionId("retry-lane"), card);
			await discord.waitForPosts((text) => text.includes("ECHO !reopen"));
			expect(daemon.store.getLane("retry-lane")?.status).toBe("working");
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
		const ref = { platform: "discord" as const, conversationId: CH, messageId: ASK_THREAD, threadId: ASK_THREAD };
		/** A channel over a fake Discord that knows one thread, named `🔄 로그 회전`. */
		function namedThread() {
			const transport = new FakeDiscordTransport();
			transport.setChannel({ id: ASK_THREAD, type: 11, parentId: CH, guildId: GUILD, name: "🔄 로그 회전" });
			return { transport, channel: new DiscordChannel(transport, { ownerUserId: OWNER }) };
		}
		const patches = (transport: FakeDiscordTransport) =>
			transport.calls.filter((call) => call.method === "patchChannel");

		test("setThreadStatus changes only the thread's name, and the cached thread carries the new one", async () => {
			const { transport, channel } = namedThread();
			await channel.setThreadStatus(ref, "waiting");
			expect(patches(transport)).toEqual([{ method: "patchChannel", channelId: ASK_THREAD, name: "⏳ 로그 회전" }]);
			expect(await channel.channelInfo(ASK_THREAD)).toMatchObject({ name: "⏳ 로그 회전" });
			await channel.setThreadStatus(ref, "waiting");
			expect(patches(transport)).toHaveLength(1);
		});

		test("a refused rename is thrown, not retried, and the cached name stays", async () => {
			const { transport, channel } = namedThread();
			transport.failNext.patchChannel = [new DiscordCallError("ambiguous", "discord_http_503", 503)];
			await expect(channel.setThreadStatus(ref, "waiting")).rejects.toMatchObject({ status: 503 });
			expect(patches(transport)).toHaveLength(1);
			expect(await channel.channelInfo(ASK_THREAD)).toMatchObject({ name: "🔄 로그 회전" });
		});

		test("the word replaces whichever word was there and the rest of the name stays", () => {
			expect(titledThreadName("Fix login", "working")).toBe("🔄 Fix login");
			expect(titledThreadName("🔄 Fix login", "done")).toBe("✅ Fix login");
			expect(titledThreadName("✅ ⏳ x", "working")).toBe("🔄 x");
		});

		test.each(["[done] x", "[waiting] x", "[done] [waiting] x", "✅ [done] x"])(
			"%s moves to the icon without stacking marks",
			(name) => {
				expect(titledThreadName(name, "working")).toBe("🔄 x");
				expect(withoutThreadWord(name)).toBe("x");
				expect(threadPlace(name)).toBe("x");
			},
		);

		test("a name that would be empty is left alone, and a long one is cut after the word", () => {
			expect(titledThreadName("✅ ", "working")).toBeUndefined();
			const long = titledThreadName("x".repeat(99), "waiting") ?? "";
			expect(long).toStartWith("⏳ ");
			expect(long.length).toBe(100);
		});

		test("the state word is not part of the place a turn sees", () => {
			// The word changes every turn; the place must not, or the purpose memo is re-sent each time.
			expect(withoutThreadWord("🔄 배포 순서 정리해줘")).toBe("배포 순서 정리해줘");
			expect(withoutThreadWord("✅ ⏳ x")).toBe("x");
			expect(withoutThreadWord("Fix login")).toBe("Fix login");
			expect(withoutThreadWord("✅ ")).toBe("");
		});
	});
});
