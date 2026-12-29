import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Daemon } from "../src/daemon/daemon";
import type { DiscordMessageEvent } from "../src/discord/transport";
import { OWNER_PAUSE_HELD } from "../src/lanes/status";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { LaneLand } from "../src/store/lane-meta";
import {
	CHANNEL as CH,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";
import { within } from "./helpers/within";

// `멈춰` in a conversation thread a closed lane borrowed: while a merge of that lane is requested it holds the merge
// (and stops the conversation's running turn); otherwise the message is the conversation's, as before.

const LANE = "borrowed";
const LANE_ORIGIN = `jabbu/work/${LANE}`;

/** A snowflake-sized message id from a small number. */
const sf = (n: number): string => String(700_000_000_000_000_000n + BigInt(n));
const THREAD = 9001;
const CONVERSATION = `discord/ch/${CH}/t/${sf(THREAD)}`;

/** A fake omp whose held turns report when they start and abort. */
class WatchedDriver extends FakeOmpDriver {
	readonly prompted = Promise.withResolvers<void>();
	readonly aborted = Promise.withResolvers<void>();
	override async prompt(text: string): Promise<string> {
		const op = await super.prompt(text);
		this.prompted.resolve();
		return op;
	}
	override async abort(): Promise<void> {
		await super.abort();
		this.aborted.resolve();
	}
	override async abortAndClearQueue(): Promise<void> {
		await super.abortAndClearQueue();
		this.aborted.resolve();
	}
}

describe("`멈춰` in a borrowed conversation thread", () => {
	let home: TestHome;
	let daemon: Daemon | undefined;
	let transport: WaitingDiscordTransport;
	let drivers: Map<string, WatchedDriver>;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-borrow-pause-");
		daemon = undefined;
		drivers = new Map();
		repos = [];
	});

	afterEach(async () => {
		for (const driver of drivers.values()) driver.release();
		await daemon?.stop();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	async function boot(): Promise<Daemon> {
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CH, type: 0, guildId: GUILD });
		const discord = home.config.channels.discord;
		if (discord === undefined) throw new Error("makeHome without channels.discord");
		const sessions = new FakeSessionStore();
		const clock = { now: () => Date.now() };
		daemon = new Daemon({
			config: {
				...home.config,
				channels: {
					...home.config.channels,
					discord: { ...discord, mentionFreeChannels: [CH], inlineReplyChannels: [CH] },
				},
				// The lane start must not depend on how many omp sessions this machine runs right now.
				hostSessionCeiling: 0,
			},
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: () => undefined, clock, redact }),
			ompVersion: "omp-test 0",
			bootId: "boot-borrow-pause",
			stopDrainMs: 0,
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			driverFactory: (origin, sessionDir) => {
				const driver = new WatchedDriver({ sessionDir, store: sessions, holdTurns: true });
				drivers.set(origin, driver);
				return driver;
			},
		});
		await daemon.start();
		return daemon;
	}

	const owner = (n: number, text: string, inThread?: number) =>
		transport.emitMessage({
			id: sf(n),
			channel_id: inThread === undefined ? CH : sf(inThread),
			guild_id: GUILD,
			author: { id: OWNER } satisfies DiscordMessageEvent["author"],
			content: text,
			type: 0,
		});
	const say = (n: number, text: string) => owner(n, text, THREAD);
	const row = (n: number) => daemon?.store.getInbound(`${CH}:${sf(n)}`);
	const threadPosts = (part: string) =>
		transport.posts((text) => text.includes(part)).filter((post) => post.channelId === sf(THREAD));

	/** The conversation thread and the closed lane that borrowed it, its landing as given (no worktree). */
	async function withLanding(land: LaneLand): Promise<Daemon> {
		const started = await boot();
		transport.setChannel({ id: sf(THREAD), type: 11, parentId: CH, guildId: GUILD });
		started.store.insertLane({
			name: LANE,
			title: "lane",
			threadRef: `${CH}:${sf(THREAD)}`,
			originKey: LANE_ORIGIN,
			cwd: home.dir,
			sessionDir: join(home.dir, "sessions", LANE),
			meta: { startedAt: 0, lastProgressAt: 0, steerSeq: 0, borrowedThread: true },
		});
		started.store.transitionLane(LANE, "done-claimed", { event: "claimed" });
		started.store.transitionLane(LANE, "closed", { event: "closed" }, { land });
		return started;
	}

	/** The conversation of the thread with a turn running. */
	async function conversationRunning(n: number): Promise<WatchedDriver> {
		await say(n, "이건 어떻게 돼?");
		const driver = () => drivers.get(CONVERSATION);
		const made = driver();
		if (made === undefined) throw new Error("no conversation driver");
		await within(made.prompted.promise, 10_000, "the conversation turn");
		return made;
	}

	const landOf = () => daemon?.store.getLane(LANE)?.meta.land;
	const reserved: LaneLand = { state: "pending", attempts: 0, requestedBy: "owner" };
	const aborts = (driver: WatchedDriver) => driver.calls.filter((call) => call.startsWith("abort")).length;

	test("a merge reserved by `머지해` is withdrawn before it starts, and `머지해` lands it", async () => {
		await boot();
		const repo = makeRepo(repos);
		const base = git(repo, "symbolic-ref", "--short", "HEAD");
		const before = git(repo, "rev-parse", base);
		await owner(THREAD, `작업: 인라인 @${repo}`);
		await transport.waitForPosts((text) => text.includes("이 스레드에서 레인"));
		const lane = daemon?.store.listLanes()[0];
		if (lane === undefined) throw new Error("no lane");
		const laneDriver = drivers.get(lane.originKey);
		if (laneDriver === undefined) throw new Error("no lane driver");
		await within(laneDriver.prompted.promise, 10_000, "the lane turn");
		const sha = commitIn(lane.cwd, "a.txt");
		const claim = daemon?.hostToolsFor(lane.originKey).find((tool) => tool.name === "jabbu_claim_done");
		await claim?.execute({ repo: lane.cwd, commit: sha, summary: "a.txt" }, { signal: new AbortController().signal });
		await transport.waitForPosts((text) => text.includes("머지 대기"));
		const merge = () => daemon?.store.getLane(lane.name)?.meta.land;

		// The lane's turn still runs, so the merge is only reserved.
		await say(9002, "머지해");
		await transport.waitForPosts((text) => text.includes("끝나는 대로 머지합니다"));
		expect(merge()?.requestedBy).toBe("owner");

		await say(9003, "멈춰");
		await transport.waitForPosts((text) => text.includes("머지 예약을 거뒀습니다"));
		expect(merge()).toMatchObject({ state: "pending", autoLandHeld: OWNER_PAUSE_HELD });
		expect(merge()?.requestedBy).toBeUndefined();
		expect(row(9003)).toMatchObject({ originKey: lane.originKey, textRef: "멈춰", state: "answered" });

		laneDriver.release();
		await daemon?.sweep();
		expect(git(repo, "rev-parse", base)).toBe(before);
		expect(merge()?.state).toBe("pending");

		await say(9004, "머지해");
		await transport.waitForPosts((text) => text.includes("머지했습니다"));
		expect(merge()?.state).toBe("landed");
		expect(git(repo, "rev-parse", base)).toBe(sha);
	}, 30_000);

	test("with the conversation's turn running: the merge is held, the turn stops, the hold is told in the thread", async () => {
		await withLanding(reserved);
		const driver = await conversationRunning(9002);
		await say(9003, "멈춰");
		await within(driver.aborted.promise, 10_000, "the abort");
		expect(row(9003)).toMatchObject({ originKey: CONVERSATION, textRef: "!stop" });
		expect(landOf()).toMatchObject({ state: "pending", autoLandHeld: OWNER_PAUSE_HELD });
		expect(landOf()?.requestedBy).toBeUndefined();
		await transport.waitForPosts((text) => text.includes("머지 예약을 거뒀습니다"));
		expect(threadPosts("머지 예약을 거뒀습니다")).toHaveLength(1);
	});

	test("`잠깐` with the conversation's turn running holds the merge only: turn, waiting message and follow-up go on", async () => {
		const started = await withLanding(reserved);
		const driver = await conversationRunning(9002);
		await say(9004, "!followup 다음 것");
		const threadRef = `${CH}:${sf(THREAD)}`;
		const armed = { origin: CONVERSATION, threadRef, label: "확인", now: Date.now(), ttlMs: 3_600_000 };
		started.store.followups.arm(armed);
		await say(9005, "잠깐");
		await transport.waitForPosts((text) => text.includes("머지 예약을 거뒀습니다"));
		expect(threadPosts("머지 예약을 거뒀습니다")).toHaveLength(1);
		expect(row(9005)).toMatchObject({ originKey: LANE_ORIGIN, textRef: "잠깐" });
		expect(landOf()).toMatchObject({ state: "pending", autoLandHeld: OWNER_PAUSE_HELD });
		expect(aborts(driver)).toBe(0);
		expect(row(9002)?.state).toBe("dispatched");
		expect(row(9004)?.state).toBe("pending");
		expect(started.store.followups.openCount(threadRef)).toBe(1);
	});

	test("a pull request waiting for its CI is held the same way", async () => {
		await withLanding({
			state: "pr-open",
			attempts: 0,
			mode: "pr",
			prLand: { step: "pr-created", number: 1, branch: "lane/x" },
		});
		await say(9002, "멈춰");
		await transport.waitForPosts((text) => text.includes("PR은 닫지 않고"));
		expect(landOf()).toMatchObject({ state: "pending", autoLandHeld: OWNER_PAUSE_HELD, prLand: { number: 1 } });
		// Nothing left to withdraw: the next one is the conversation's.
		await say(9003, "멈춰");
		expect(row(9003)).toMatchObject({ originKey: CONVERSATION, textRef: "멈춰" });
	});

	test("a merge already under way: said so, and the turn still stops", async () => {
		await withLanding({ ...reserved, preSha: "a".repeat(40) });
		const driver = await conversationRunning(9002);
		await say(9003, "멈춰");
		await within(driver.aborted.promise, 10_000, "the abort");
		await transport.waitForPosts((text) => text.includes("보류하지 못했습니다"));
		expect(threadPosts("보류하지 못했습니다")).toHaveLength(1);
		expect(landOf()?.requestedBy).toBe("owner");
	});

	test("a hold that fails still stops the turn and says why", async () => {
		const started = await withLanding(reserved);
		const driver = await conversationRunning(9002);
		started.store.patchLane = () => {
			throw new Error("disk full");
		};
		await say(9003, "멈춰");
		await within(driver.aborted.promise, 10_000, "the abort");
		await transport.waitForPosts((text) => text.includes("disk full"));
		expect(threadPosts("머지를 보류하지 못했습니다")).toHaveLength(1);
	});

	test("no merge requested: `잠깐` and `멈춰` stay the conversation's, the lane is untouched", async () => {
		await withLanding({ state: "pending", attempts: 0 });
		const driver = await conversationRunning(9002);
		await say(9003, "잠깐");
		expect(row(9003)).toMatchObject({ originKey: CONVERSATION, textRef: "잠깐" });
		expect(aborts(driver)).toBe(0);
		await say(9004, "멈춰");
		await within(driver.aborted.promise, 10_000, "the abort");
		expect(row(9004)).toMatchObject({ originKey: CONVERSATION, textRef: "!stop" });
		expect(landOf()).toEqual({ state: "pending", attempts: 0 });
		expect(threadPosts("머지")).toHaveLength(0);
	});

	test("during a restart drain the hold is refused like any lane control", async () => {
		const started = await withLanding(reserved);
		const driver = await conversationRunning(9002);
		started.setDraining(true);
		await say(9003, "멈춰");
		await transport.waitForPosts((text) => text.includes("재시작"));
		expect(row(9003)?.state).toBe("discarded");
		expect(landOf()?.requestedBy).toBe("owner");
		expect(aborts(driver)).toBe(0);
	});
});
