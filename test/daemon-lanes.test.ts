import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelPort } from "../src/channel/port";
import { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { buildOpenThreadTool } from "../src/daemon/daemon-thread-handoff";
import type { DiscordMessageEvent } from "../src/discord/transport";
import { createLogger } from "../src/log";
import type { OmpSessionDriver } from "../src/omp/driver";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { buildFloorsPrompt } from "../src/safety/prompt";
import { openStore } from "../src/store/db";
import {
	BOT,
	CHANNEL as CH,
	OWNER_DM as DM,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { git, makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";
import { echoes } from "./helpers/turn-prompt";
import { within } from "./helpers/within";

// A lane that borrowed its conversation's Discord thread, through the daemon: who a message in that thread reaches
// (the lane while it is open, the conversation once it closed, a peer always the conversation), and the `작업:` trigger
// written at a channel root borrowing the reply thread the adapter opened.
describe("daemon-borrowed-lane", () => {
	const PEER = "200000000000000001";
	const LANE = "borrowed";
	const LANE_ORIGIN = `jabbu/work/${LANE}`;

	/** A snowflake-sized message id from a small number. */
	const sf = (n: number): string => String(700_000_000_000_000_000n + BigInt(n));
	const event = (author: DiscordMessageEvent["author"], n: number, text: string, inThread?: number) => ({
		id: sf(n),
		channel_id: inThread === undefined ? CH : sf(inThread),
		guild_id: GUILD,
		author,
		content: text,
		type: 0,
	});
	const owner = (n: number, text: string, inThread?: number) => event({ id: OWNER }, n, text, inThread);
	const peer = (n: number, text: string, inThread: number) =>
		event({ id: PEER, bot: true }, n, `<@${BOT}> ${text}`, inThread);

	let home: TestHome;
	let daemon: Daemon | undefined;
	let transport: WaitingDiscordTransport;
	let repos: string[];
	let drivers: FakeOmpDriver[];

	beforeEach(() => {
		home = makeHome("jabbu-borrowed-lane-");
		daemon = undefined;
		onDriver = undefined;
		repos = [];
		drivers = [];
	});

	afterEach(async () => {
		for (const driver of drivers) driver.release();
		await daemon?.stop();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	let onDriver: ((driver: FakeOmpDriver) => void) | undefined;

	async function boot(options: { inlineReplyChannels?: string[] } = {}): Promise<Daemon> {
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CH, type: 0, guildId: GUILD });
		const peerBots = [{ userId: PEER, name: "떡" }];
		const discord = home.config.channels.discord;
		if (discord === undefined) throw new Error("makeHome without channels.discord");
		const sessions = new FakeSessionStore();
		const clock = { now: () => Date.now() };
		daemon = new Daemon({
			config: {
				...home.config,
				channels: {
					...home.config.channels,
					discord: {
						...discord,
						mentionFreeChannels: [CH],
						peerBots,
						...(options.inlineReplyChannels === undefined ? {} : { inlineReplyChannels: options.inlineReplyChannels }),
					},
				},
				// The lane start must not depend on how many omp sessions this machine runs right now.
				hostSessionCeiling: 0,
			},
			channels: [discordBinding(transport, { peerBots })],
			clock,
			log: createLogger({ sink: () => undefined, clock, redact }),
			ompVersion: "omp-test 0",
			bootId: "boot-borrowed",
			stopDrainMs: 0,
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			taskSweepMs: 0,
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true });
				drivers.push(driver);
				onDriver?.(driver);
				return driver;
			},
		});
		await daemon.start();
		return daemon;
	}

	const row = (n: number) => daemon?.store.getInbound(`${CH}:${sf(n)}`);
	/** Thread renames the hub asked for, in order. */
	const renames = (): string[] =>
		transport.calls.flatMap((call) => (call.method === "patchChannel" && call.name !== undefined ? [call.name] : []));

	describe("AC-6: messages in a borrowed lane thread", () => {
		/** The conversation thread of message 9001 and the lane that borrowed it (no worktree: routing only). */
		async function borrowedLane(): Promise<Daemon> {
			const started = await boot();
			transport.setChannel({ id: sf(9001), type: 11, parentId: CH, guildId: GUILD });
			started.store.insertLane({
				name: LANE,
				title: "lane",
				threadRef: `${CH}:${sf(9001)}`,
				originKey: LANE_ORIGIN,
				cwd: home.dir,
				sessionDir: join(home.dir, "sessions", LANE),
				meta: { startedAt: 0, lastProgressAt: 0, steerSeq: 0, borrowedThread: true },
			});
			return started;
		}
		const conversation = `discord/ch/${CH}/t/${sf(9001)}`;

		test("open: the owner reaches the lane, a peer the conversation", async () => {
			await borrowedLane();
			await transport.emitMessage(owner(9002, "레인에게", 9001));
			await transport.emitMessage(peer(9003, "검토 의견", 9001));
			expect(row(9002)?.originKey).toBe(LANE_ORIGIN);
			expect(row(9003)).toMatchObject({ originKey: conversation, peerUserId: PEER });
		});

		test("closed: plain owner text and peers reach the conversation as typed; the lane's own commands reach the lane", async () => {
			const started = await borrowedLane();
			started.store.transitionLane(LANE, "done-claimed", { event: "claimed" });
			started.store.transitionLane(LANE, "closed", { event: "closed" }, { land: { state: "pending", attempts: 0 } });
			await transport.emitMessage(owner(9004, "다음 질문", 9001));
			await transport.emitMessage(peer(9005, "닫힌 뒤 의견", 9001));
			await transport.emitMessage(owner(9006, "머지해", 9001));
			await transport.emitMessage(owner(9007, "!pr", 9001));
			await transport.emitMessage(owner(9008, "!reopen 고쳐 줘", 9001));
			expect(row(9004)).toMatchObject({ originKey: conversation, textRef: "다음 질문" });
			expect(row(9005)?.originKey).toBe(conversation);
			expect(row(9006)?.originKey).toBe(LANE_ORIGIN);
			expect(row(9007)?.originKey).toBe(LANE_ORIGIN);
			expect(row(9008)?.originKey).toBe(LANE_ORIGIN);
		});

		test("closed and no longer waiting to land: 머지해 and !pr are the conversation's", async () => {
			const started = await borrowedLane();
			started.store.transitionLane(LANE, "done-claimed", { event: "claimed" });
			started.store.transitionLane(LANE, "closed", { event: "landed" }, { land: { state: "landed", attempts: 0 } });
			await transport.emitMessage(owner(9010, "머지해", 9001));
			await transport.emitMessage(owner(9011, "!pr", 9001));
			expect(row(9010)?.originKey).toBe(conversation);
			expect(row(9011)?.originKey).toBe(conversation);
		});

		test("replaying a message recorded while open after the lane lands records no identity conflict", async () => {
			const started = await borrowedLane();
			await transport.emitMessage(owner(9012, "진행", 9001));
			expect(row(9012)?.originKey).toBe(LANE_ORIGIN);
			started.store.transitionLane(LANE, "done-claimed", { event: "claimed" });
			started.store.transitionLane(LANE, "closed", { event: "landed" }, { land: { state: "landed", attempts: 0 } });
			const conflicts = () => {
				const raw = new Database(join(home.dir, "jabbu.db"), { readonly: true });
				try {
					return (raw.query("SELECT COUNT(*) AS n FROM inbound_conflicts").get() as { n: number }).n;
				} finally {
					raw.close();
				}
			};
			await transport.emitMessage(owner(9012, "진행", 9001));
			expect(conflicts()).toBe(0);
			// A tampered replay with different text still triggers a conflict.
			await transport.emitMessage(owner(9012, "변조", 9001));
			expect(conflicts()).toBe(1);
		});
	});

	describe("AC-4: 작업: written at a channel root", () => {
		test("the lane borrows the reply thread the adapter opened: no 🔄 root, the answer names this thread", async () => {
			await boot();
			const repo = makeRepo(repos);
			await transport.emitMessage(owner(9101, `작업: 루트에서 @${repo}`));
			await transport.waitForPosts((text) => text.includes("이 스레드에서 레인"));
			const lane = daemon?.store.listLanes()[0];
			expect(lane?.threadRef).toBe(`${CH}:${sf(9101)}`);
			expect(lane?.meta.borrowedThread).toBe(true);
			expect(transport.posts((text) => text.startsWith("🔄 루트에서"))).toEqual([]);
			// The thread opened `[working]` and the lane's own sync did not need a rename: same word, no patch.
			expect(renames()).toEqual([]);
			expect(transport.calls.filter((call) => call.method === "startThread")).toHaveLength(1);
			const answer = transport.posts((text) => text.includes("이 스레드에서 레인"))[0];
			expect(answer?.channelId).toBe(sf(9101));
			expect(answer?.content).not.toContain("https://");
		});
	});

	describe("inlineReplyChannels: lane opens and borrows a thread on the owner message", () => {
		test("jabbu_work_start during an inline turn opens a thread on the message and routes the turn answer inside it", async () => {
			let resolveDriver!: (driver: FakeOmpDriver) => void;
			const firstDriver = new Promise<FakeOmpDriver>((resolve) => {
				resolveDriver = resolve;
			});
			onDriver = (driver) => {
				if (drivers.length === 1) resolveDriver(driver);
			};
			await boot({ inlineReplyChannels: [CH] });
			const repo = makeRepo(repos);
			await transport.emitMessage(owner(9201, "레인 만들어줘"));
			await transport.waitForPosts((text) => text.startsWith("⏳ 작업 중"));
			const channelDriver = await firstDriver;
			expect(transport.calls.filter((call) => call.method === "startThread")).toEqual([]);
			expect(row(9201)).toMatchObject({ originKey: `discord/ch/${CH}`, threadRef: `${CH}:${sf(9201)}` });
			const statusPost = transport.posts((text) => text.startsWith("⏳ 작업 중"))[0];
			expect(statusPost?.channelId).toBe(CH);
			expect(statusPost?.messageReference).toEqual({ messageId: sf(9201) });

			const tool = daemon?.hostToolsFor(`discord/ch/${CH}`).find((candidate) => candidate.name === "jabbu_work_start");
			if (!tool) throw new Error("jabbu_work_start missing");
			const reply = String(
				await tool.execute({ title: "인라인 레인", cwd: repo }, { signal: new AbortController().signal }),
			);
			expect(transport.posts((text) => text.startsWith("🔄 인라인 레인"))).toEqual([]);
			expect(transport.calls.filter((call) => call.method === "startThread")).toEqual([
				{ method: "startThread", channelId: CH, messageId: sf(9201), name: "[working] 인라인 레인", id: sf(9201) },
			]);
			const lane = daemon?.store.listLanes()[0];
			expect(lane?.threadRef).toBe(`${CH}:${sf(9201)}`);
			expect(lane?.meta.borrowedThread).toBe(true);
			const laneStatus = transport.posts((text) => text.startsWith("⏳ 인라인 레인"))[0];
			expect(laneStatus?.channelId).toBe(sf(9201));
			expect(reply).toContain(`이 스레드에서 레인 \`${lane?.name}\`을 시작했습니다`);
			expect(reply).not.toContain("https://");

			let resolveDelete!: () => void;
			const statusDeleted = new Promise<void>((resolve) => {
				resolveDelete = resolve;
			});
			const origDelete = transport.deleteMessage.bind(transport);
			transport.deleteMessage = async (args) => {
				await origDelete(args);
				if (args.messageId === statusPost?.id) resolveDelete();
			};
			channelDriver.release();
			await transport.waitForPosts((text) => echoes("레인 만들어줘")(text));
			await statusDeleted;
			const answer = transport.posts((text) => echoes("레인 만들어줘")(text))[0];
			expect(answer?.channelId).toBe(sf(9201));
			expect(answer?.messageReference).toBeUndefined();
			expect(
				transport.calls.some(
					(call) => call.method === "deleteMessage" && call.channelId === CH && call.messageId === statusPost?.id,
				),
			).toBe(true);
		});

		test("작업: trigger in inlineReplyChannels opens and borrows the owner message's thread", async () => {
			await boot({ inlineReplyChannels: [CH] });
			const repo = makeRepo(repos);
			await transport.emitMessage(owner(9211, `작업: 인라인 @${repo}`));
			await transport.waitForPosts((text) => text.includes("이 스레드에서 레인"));
			const lane = daemon?.store.listLanes()[0];
			expect(lane?.threadRef).toBe(`${CH}:${sf(9211)}`);
			expect(lane?.meta.borrowedThread).toBe(true);
			expect(transport.posts((text) => text.startsWith("🔄 인라인"))).toEqual([]);
			expect(transport.calls.filter((call) => call.method === "startThread")).toEqual([
				{ method: "startThread", channelId: CH, messageId: sf(9211), name: "[working] 인라인", id: sf(9211) },
			]);
			const laneStatus = transport.posts((text) => text.startsWith("⏳ 인라인"))[0];
			expect(laneStatus?.channelId).toBe(sf(9211));
			const answer = transport.posts((text) => text.includes("이 스레드에서 레인"))[0];
			expect(answer?.channelId).toBe(sf(9211));
			expect(answer?.content).not.toContain("https://");

			await transport.emitMessage(owner(9212, "추가 지시", 9211));
			expect(row(9212)?.originKey).toBe(lane?.originKey);
		});

		test("borrowed thread: [working] at lane start, the parent turn's end keeps it, the lane's close writes [done]", async () => {
			let resolveDriver!: (driver: FakeOmpDriver) => void;
			const firstDriver = new Promise<FakeOmpDriver>((resolve) => {
				resolveDriver = resolve;
			});
			onDriver = (driver) => {
				if (drivers.length === 1) resolveDriver(driver);
			};
			const started = await boot({ inlineReplyChannels: [CH] });
			const repo = makeRepo(repos);
			await transport.emitMessage(owner(9221, "레인 만들어줘"));
			await transport.waitForPosts((text) => text.startsWith("⏳ 작업 중"));
			const channelDriver = await firstDriver;
			const tool = started.hostToolsFor(`discord/ch/${CH}`).find((candidate) => candidate.name === "jabbu_work_start");
			if (!tool) throw new Error("jabbu_work_start missing");
			await tool.execute({ title: "인라인 상태", cwd: repo }, { signal: new AbortController().signal });
			const lane = started.store.listLanes()[0];
			if (lane === undefined) throw new Error("no lane row");
			expect(lane.meta.borrowedThread).toBe(true);
			// 1. The lane start opened the borrowed thread with the state word and no rename was needed for it.
			expect(transport.calls.filter((call) => call.method === "startThread")).toEqual([
				{ method: "startThread", channelId: CH, messageId: sf(9221), name: "[working] 인라인 상태", id: sf(9221) },
			]);
			expect(renames()).toEqual([]);

			// 2. The parent turn ends: the thread belongs to the lane now, so the conversation's [done] is not written.
			channelDriver.release();
			await transport.waitForPosts((text) => echoes("레인 만들어줘")(text));
			expect(renames()).toEqual([]);

			// 3. The lane closes: the word finally turns [done].
			writeFileSync(join(lane.cwd, "state.txt"), "state\n");
			git(lane.cwd, "add", "--", "state.txt");
			git(lane.cwd, "commit", "-q", "-m", "add state.txt");
			const claim = started.hostToolsFor(lane.originKey).find((candidate) => candidate.name === "jabbu_claim_done");
			if (!claim) throw new Error("jabbu_claim_done missing");
			await claim.execute(
				{ repo: lane.cwd, commit: "HEAD", summary: "state.txt 추가" },
				{ signal: new AbortController().signal },
			);
			await transport.waitForPosts((text) => text.includes("머지 대기"));
			await transport.emitMessage(owner(9222, "머지해", 9221));
			await transport.waitForCall((call) => call.method === "patchChannel" && call.name === "[done] 인라인 상태");
			expect(started.store.getLane(lane.name)?.status).toBe("closed");
			// The close wrote [done] first. The 머지해 message that asked for it is then a plain conversation turn of the
			// now-unowned thread, which legitimately sets [working] again — the lane word is gone with the lane.
			expect(renames()[0]).toBe("[done] 인라인 상태");
		});
	});
});

// A lane turn still starting (child spawning, prompt not yet through) must hold off
// a landing: `laneBusy` used to read only `mailbox.state.busy`, which is false until
// the prompt resolves, so the tick landed the lane and removed its worktree under
// the spawning child (round-15 F1). The daemon now wires `laneBusy` to `turnPending`.
//
// The fake driver's `prompt()` resolves at once (only its final is held), so the
// "starting" window is faked by gating `leafId()`, which `#openTurn` awaits right
// before the prompt: while the gate holds, the turn is `turnPending` with
// `state.busy` still false. The gate is released only after the background tick
// has had time to reach the landing decision, so the two cases differ: with the
// fix the tick defers at once; without it the tick enters `#runLanding`, waits
// behind the starting turn in `stopWhenIdle`, and lands once the gate opens.
describe("daemon-lane-busy-starting", () => {
	const LANE = "busy-start";
	const LANE_ORIGIN = `jabbu/work/${LANE}`;
	const BRANCH = "lane/L-20261128-01";

	/** A snowflake-sized message id from a small number. */
	const sf = (n: number): string => String(700_000_000_000_000_000n + BigInt(n));
	const owner = (n: number, text: string, inThread?: number): DiscordMessageEvent => ({
		id: sf(n),
		channel_id: inThread === undefined ? CH : sf(inThread),
		guild_id: GUILD,
		author: { id: OWNER },
		content: text,
		type: 0,
	});

	let home: TestHome;
	let daemon: Daemon | undefined;
	let transport: WaitingDiscordTransport;
	let repos: string[];
	let drivers: FakeOmpDriver[];
	/** The spawn gate of the current test; resolved in `afterEach` so a failing test never hangs the stop. */
	let spawnGate: PromiseWithResolvers<void> | undefined;
	/** Settles when the turn's dispatch reaches the gated `leafId`. */
	let leafIdCalled: PromiseWithResolvers<void>;

	beforeEach(() => {
		home = makeHome("jabbu-lane-busy-starting-");
		daemon = undefined;
		repos = [];
		drivers = [];
		spawnGate = Promise.withResolvers<void>();
		leafIdCalled = Promise.withResolvers<void>();
	});

	afterEach(async () => {
		spawnGate?.resolve();
		for (const driver of drivers) driver.release();
		await daemon?.stop();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	test("a turn still starting holds off the tick's landing", async () => {
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CH, type: 0, guildId: GUILD });
		transport.setChannel({ id: sf(9001), type: 11, parentId: CH, guildId: GUILD });
		const discord = home.config.channels.discord;
		if (discord === undefined) throw new Error("makeHome without channels.discord");
		const sessions = new FakeSessionStore();
		const clock = { now: () => Date.now() };
		daemon = new Daemon({
			config: {
				...home.config,
				channels: {
					...home.config.channels,
					discord: { ...discord, mentionFreeChannels: [CH] },
				},
				hostSessionCeiling: 0,
			},
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: () => undefined, clock, redact }),
			ompVersion: "omp-test 0",
			bootId: "boot-busy-start",
			stopDrainMs: 0,
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			taskSweepMs: 0,
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true });
				drivers.push(driver);
				const gate = spawnGate;
				if (gate === undefined) return driver;
				let gated = false;
				return new Proxy(driver, {
					get(target, prop, receiver) {
						if (prop === "leafId" && !gated) {
							gated = true;
							return async (...args: []) => {
								leafIdCalled.resolve();
								await gate.promise;
								return (target.leafId as (...a: []) => Promise<string | null>)(...args);
							};
						}
						const value = Reflect.get(target, prop, receiver);
						return typeof value === "function" ? value.bind(target) : value;
					},
				}) as unknown as OmpSessionDriver;
			},
		});
		await daemon.start();

		// A closed lane whose claim is one commit ahead of main, with its worktree.
		const repo = makeRepo(repos);
		const baseSha = git(repo, "rev-parse", "HEAD");
		git(repo, "checkout", "-q", "-b", BRANCH);
		git(repo, "commit", "-q", "--allow-empty", "-m", "lane work");
		const sha = git(repo, "rev-parse", "HEAD");
		git(repo, "checkout", "-q", "main");
		const worktree = `${repo}-l-20261128-01`;
		git(repo, "worktree", "add", "-q", worktree, BRANCH);
		daemon.store.insertLane({
			name: LANE,
			title: "busy start lane",
			threadRef: `${CH}:${sf(9001)}`,
			originKey: LANE_ORIGIN,
			cwd: worktree,
			sessionDir: join(home.dir, "sessions", LANE),
			meta: {
				startedAt: 0,
				lastProgressAt: 0,
				steerSeq: 0,
				repo,
				worktree,
				branch: BRANCH,
				baseBranch: "main",
				baseSha,
				sha,
				land: { state: "pending", requestedBy: "owner", attempts: 0 },
			},
		});
		daemon.store.transitionLane(LANE, "done-claimed", { event: "claimed" });
		daemon.store.transitionLane(LANE, "closed", { event: "closed" });

		// A question in the lane's thread starts a turn, which now waits at `leafId`:
		// `turnPending` with `state.busy` still false.
		await transport.emitMessage(owner(9002, "이 부분 설명해줘", 9001));
		await within(leafIdCalled.promise, 5_000, "the dispatch to reach the gated leafId");
		expect(daemon.store.getInbound(`${CH}:${sf(9002)}`)?.originKey).toBe(LANE_ORIGIN);

		// The tick runs while the turn is still starting. Its last step is the reservation pass, whose first ledger
		// read (`started` reservations) marks the end of the per-lane loop: with the fix the tick deferred the landing
		// and gets there at once; without it the tick is still waiting in `#runLanding`'s `stopWhenIdle` (it would
		// land once the turn starts), so the wait below fails before the spawn gate opens.
		const store = daemon.store;
		const listReservations = store.listLaneReservations.bind(store);
		const tickEnded = Promise.withResolvers<void>();
		store.listLaneReservations = (states) => {
			if (states.includes("started")) tickEnded.resolve();
			return listReservations(states);
		};
		await daemon.sweep();
		await within(tickEnded.promise, 5_000, "the lane tick to end while the turn is still starting");
		spawnGate?.resolve();
		expect(daemon.store.getLane(LANE)?.meta.land?.state).toBe("pending");
		expect(existsSync(worktree)).toBe(true);
	}, 30_000);
});

describe("daemon-thread-handoff", () => {
	const OTHER_CH = "222222222222222222";
	const PEER = "900000000000000001";

	const sf = (n: number): string => String(800_000_000_000_000_000n + BigInt(n));
	const ownerMsg = (n: number, text: string, channelId = CH): DiscordMessageEvent => ({
		id: sf(n),
		channel_id: channelId,
		guild_id: GUILD,
		author: { id: OWNER },
		content: text,
		type: 0,
	});

	let home: TestHome;
	let daemon: Daemon | undefined;
	let transport: WaitingDiscordTransport;
	let drivers: Array<{ origin: string; driver: FakeOmpDriver }>;

	beforeEach(() => {
		home = makeHome("jabbu-thread-handoff-");
		daemon = undefined;
		onDriver = undefined;
		drivers = [];
	});

	afterEach(async () => {
		for (const { driver } of drivers) driver.release();
		await daemon?.stop();
		home.remove();
	});

	let onDriver: ((origin: string, driver: FakeOmpDriver) => void) | undefined;

	async function boot(inlineReplyChannels: string[] = [CH]): Promise<Daemon> {
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CH, type: 0, guildId: GUILD });
		transport.setChannel({ id: OTHER_CH, type: 0, guildId: GUILD });
		const peerBots = [{ userId: PEER, name: "봇" }];
		const discord = home.config.channels.discord;
		if (discord === undefined) throw new Error("makeHome without channels.discord");
		const sessions = new FakeSessionStore();
		const clock = { now: () => Date.now() };
		daemon = new Daemon({
			config: {
				...home.config,
				channels: {
					...home.config.channels,
					discord: {
						...discord,
						mentionFreeChannels: [CH, OTHER_CH],
						peerBots,
						inlineReplyChannels,
					},
				},
				hostSessionCeiling: 0,
			},
			channels: [discordBinding(transport, { peerBots })],
			clock,
			log: createLogger({ sink: () => undefined, clock, redact }),
			ompVersion: "omp-test 0",
			bootId: "boot-handoff",
			stopDrainMs: 0,
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			taskSweepMs: 0,
			driverFactory: (origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true });
				drivers.push({ origin, driver });
				onDriver?.(origin, driver);
				return driver;
			},
		});
		await daemon.start();
		return daemon;
	}

	describe("jabbu_open_thread availability & prompt surface", () => {
		test("registers jabbu_open_thread and sets inlineChannel surface only for untouched inline channel origins", async () => {
			const started = await boot([CH]);
			const inlineOrigin = `discord/ch/${CH}`;
			const otherOrigin = `discord/ch/${OTHER_CH}`;
			const threadOrigin = `discord/ch/${CH}/t/${sf(1)}`;
			const dmOrigin = `discord/dm/${DM}`;

			expect(started.hostToolsFor(inlineOrigin).map((t) => t.name)).toContain("jabbu_open_thread");
			expect(started.hostToolsFor(otherOrigin).map((t) => t.name)).not.toContain("jabbu_open_thread");
			expect(started.hostToolsFor(threadOrigin).map((t) => t.name)).not.toContain("jabbu_open_thread");
			expect(started.hostToolsFor(dmOrigin).map((t) => t.name)).not.toContain("jabbu_open_thread");

			const inlineSurface = started.floorsSurfaceFor(inlineOrigin);
			expect(inlineSurface.inlineChannel).toBe(true);
			expect(started.floorsSurfaceFor(otherOrigin).inlineChannel).toBeUndefined();
			expect(started.floorsSurfaceFor(threadOrigin).inlineChannel).toBeUndefined();
			expect(started.floorsSurfaceFor(dmOrigin).inlineChannel).toBeUndefined();

			const secrets = join(home.config.homeDir, "secrets");
			expect(buildFloorsPrompt(secrets, inlineOrigin, false, false, false, inlineSurface)).toContain(
				"jabbu_open_thread",
			);
			expect(buildFloorsPrompt(secrets, inlineOrigin, false, false, true, inlineSurface)).not.toContain(
				"jabbu_open_thread",
			);

			started.store.ensureOrigin(inlineOrigin, join(home.config.homeDir, "sessions", "ch"));
			started.store.recordInbound({
				originKey: inlineOrigin,
				platformMessageId: `${CH}:${sf(2)}`,
				textRef: "피어 글",
				threadRef: `${CH}:${sf(2)}`,
				peerUserId: PEER,
			});
			expect(started.hostToolsFor(inlineOrigin).map((t) => t.name)).not.toContain("jabbu_open_thread");
			expect(started.floorsSurfaceFor(inlineOrigin).inlineChannel).toBeUndefined();
		});
	});

	describe("jabbu_open_thread permalink failure", () => {
		test("a permalink failure still hands off, without a link, and logs permalink_failed", async () => {
			const dir = mkdtempSync(join(tmpdir(), "jabbu-handoff-permalink-"));
			try {
				const logs: string[] = [];
				const log = createLogger({ sink: (line) => logs.push(line), clock: { now: () => Date.now() }, redact });
				const store = openStore({
					timezone: "Asia/Seoul",
					path: join(dir, "jabbu.db"),
					clock: { now: () => Date.now() },
					redact,
				});
				try {
					const originKey = `discord/ch/${CH}`;
					const threadRef = `${CH}:${sf(7001)}`;
					const port: ChannelPort = {
						platform: "discord",
						post: async () => {
							throw new Error("unused");
						},
						edit: async () => undefined,
						react: async () => undefined,
						uploadFile: async () => {
							throw new Error("unused");
						},
						permalink: async () => {
							throw new Error("discord read failed");
						},
						mentionUser: (userId) => `<@${userId}>`,
						openThread: async () => undefined,
					};
					const ctx = {
						options: { config: { homeDir: dir, channels: { discord: { inlineReplyChannels: [CH] } } } },
						channels: registryOf(port),
						log,
						store,
						router: undefined,
					} as unknown as DaemonContext;
					store.ensureOrigin(originKey, join(dir, "sessions", "ch"));
					store.recordInbound({
						originKey,
						platformMessageId: `${CH}:${sf(7001)}`,
						textRef: "원본 요청",
						threadRef,
					});
					const [tool] = buildOpenThreadTool(ctx, originKey);
					if (tool === undefined) throw new Error("jabbu_open_thread missing");
					const reply = await tool.execute({ title: "분석" }, { signal: new AbortController().signal });
					expect(reply).toContain("handed off");
					expect(reply).not.toContain("https://");
					expect(logs.some((line) => line.includes("permalink_failed"))).toBe(true);
				} finally {
					store.close();
				}
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});

	describe("jabbu_open_thread daemon handoff", () => {
		test("opens thread on owner's inline message, dispatches isolated thread session idempotently, and isolates replies", async () => {
			const seenChannel = Promise.withResolvers<FakeOmpDriver>();
			const seenThread = Promise.withResolvers<FakeOmpDriver>();
			onDriver = (origin, driver) => {
				if (origin === `discord/ch/${CH}`) seenChannel.resolve(driver);
				if (origin === `discord/ch/${CH}/t/${sf(9001)}`) seenThread.resolve(driver);
			};
			const started = await boot([CH]);

			await transport.emitMessage(ownerMsg(9001, "구조 분석해서 개선해줘"));
			await transport.waitForPosts((text) => text.startsWith("⏳ 작업 중"));
			const channelDriver = await seenChannel.promise;

			expect(transport.calls.filter((c) => c.method === "startThread")).toHaveLength(0);
			const statusPost = transport.posts((text) => text.startsWith("⏳ 작업 중"))[0];
			expect(statusPost?.channelId).toBe(CH);
			expect(statusPost?.messageReference).toEqual({ messageId: sf(9001) });

			const tool = started.hostToolsFor(`discord/ch/${CH}`).find((candidate) => candidate.name === "jabbu_open_thread");
			if (!tool) throw new Error("jabbu_open_thread missing");

			const firstReply = await tool.execute(
				{ title: "구조 개선 분석", handoff: "코드 확인 후 스펙 작성" },
				{ signal: new AbortController().signal },
			);
			expect(firstReply).toContain(`discord/ch/${CH}/t/${sf(9001)}`);
			expect(firstReply).toContain("handed off");
			expect(transport.calls.filter((c) => c.method === "startThread")).toEqual([
				{ method: "startThread", channelId: CH, messageId: sf(9001), name: "구조 개선 분석", id: sf(9001) },
			]);

			const threadDriver = await seenThread.promise;
			const threadInbound = started.store.getInbound(`${CH}:${sf(9001)}#handoff`);
			expect(threadInbound?.originKey).toBe(`discord/ch/${CH}/t/${sf(9001)}`);
			expect(threadInbound?.textRef).toContain("구조 분석해서 개선해줘");
			expect(threadInbound?.textRef).toContain("[메인 채널에서 스레드로 넘긴 작업 메모]\n코드 확인 후 스펙 작성");

			// Idempotent on repeat calls for the same inline message.
			const secondReply = await tool.execute({ title: "구조 개선 분석" }, { signal: new AbortController().signal });
			expect(secondReply).toContain("already handed off");

			let resolveDelete!: () => void;
			const statusDeleted = new Promise<void>((resolve) => {
				resolveDelete = resolve;
			});
			const origDelete = transport.deleteMessage.bind(transport);
			transport.deleteMessage = async (args) => {
				await origDelete(args);
				if (args.messageId === statusPost?.id) resolveDelete();
			};

			channelDriver.release();
			await transport.waitForPosts((text) => echoes("구조 분석해서 개선해줘")(text));
			await statusDeleted;

			threadDriver.release();
			await transport.waitForPosts((text) => text.includes("코드 확인 후 스펙 작성"));

			const answers = transport.posts((text) => text.includes("ECHO "));
			expect(answers.length).toBeGreaterThanOrEqual(2);
			expect(answers.every((p) => p.channelId === sf(9001))).toBe(true);

			await transport.emitMessage(ownerMsg(9002, "추가 지시", sf(9001)));
			expect(started.store.getInbound(`${CH}:${sf(9002)}`)?.originKey).toBe(`discord/ch/${CH}/t/${sf(9001)}`);
			expect(started.store.getInbound(`${CH}:${sf(9002)}`)?.originKey).not.toBe(`discord/ch/${CH}`);
		});
	});
});
