import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Daemon } from "../src/daemon/daemon";
import { DRAIN_CONTROL_REFUSED_TEXT, DRAIN_DEFERRED_COMMAND_TEXT } from "../src/daemon/daemon-constants";
import { callDaemon } from "../src/daemon/ipc";
import { createLogger } from "../src/log";
import type { OmpDialogResponse } from "../src/omp/driver";
import { redact } from "../src/redact";
import {
	BOT,
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER_DM,
	ownerMessage,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { echoes } from "./helpers/turn-prompt";
import { within } from "./helpers/within";

const ORIGIN = `discord/dm/${OWNER_DM}`;
const PEER = "200000000000000077";

describe("a restart drain and the owner's messages", () => {
	const clock = { now: () => Date.now() };
	const sessions = new FakeSessionStore();
	let home: TestHome;
	let transport: WaitingDiscordTransport;
	let daemon: Daemon;
	let drivers: FakeOmpDriver[];
	let logs: string[];
	let waiters: Array<() => void>;
	let nextId: number;
	/** Server threads the last process opened: Discord still has them after a restart. */
	let threads: string[];

	/** Resolves once `count` log lines carry `event=<event>`. */
	function untilLog(event: string, count = 1): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const check = () => {
			if (logs.filter((line) => line.includes(`event=${event}`)).length < count) return;
			waiters = waiters.filter((waiter) => waiter !== check);
			resolve();
		};
		waiters.push(check);
		check();
		return within(promise, 5_000, `${count} x ${event}`);
	}

	async function boot(holdTurns: boolean): Promise<void> {
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		for (const id of threads) transport.setChannel({ id, type: 11, parentId: CHANNEL, guildId: GUILD });
		daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport, { peerBots: [{ userId: PEER, name: "peer" }] })],
			clock,
			log: createLogger({
				sink: (line) => {
					logs.push(line);
					for (const waiter of [...waiters]) waiter();
				},
				clock,
				redact,
			}),
			bootId: `boot-${drivers.length}`,
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			stopDrainMs: 250,
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns });
				drivers.push(driver);
				return driver;
			},
		});
		await daemon.start();
	}

	/** An owner DM; resolves with its id once the adapter took it. */
	async function say(text: string): Promise<string> {
		nextId += 1;
		const id = String(1_700_000_000_000_000_000n + BigInt(nextId));
		await transport.emitMessage(ownerMessage(id, text));
		return id;
	}

	/** An owner message that opens its own server thread. */
	async function sayInServer(text: string): Promise<string> {
		nextId += 1;
		const id = String(1_700_000_000_000_000_000n + BigInt(nextId));
		threads.push(id);
		await transport.emitMessage(ownerMessage(id, `<@${BOT}> ${text}`, { channel_id: CHANNEL, guild_id: GUILD }));
		return id;
	}

	async function bootBusy(): Promise<void> {
		await boot(true);
		const started = untilLog("turn_start");
		await say("first");
		await started;
	}

	/** A question card of the running turn, waiting for the owner; the first option is `왼쪽`. */
	async function openCard(question: string): Promise<{ response: Promise<OmpDialogResponse | undefined> }> {
		const answer = daemon.answerDialogsFor(ORIGIN);
		if (answer === undefined) throw new Error("no dialog answerer");
		const response = answer(
			{
				method: "ask",
				id: question,
				questions: [{ id: "pick", question, options: [{ label: "왼쪽" }, { label: "오른쪽" }] }],
			},
			new AbortController().signal,
		);
		await transport.waitForPosts((text) => text.includes(question));
		return { response };
	}

	const typed = async (card: { response: Promise<OmpDialogResponse | undefined> }): Promise<string> =>
		JSON.stringify(await within(card.response, 5_000, "the card's answer"));

	const drain = () => callDaemon(daemon.socketPath, { op: "drain" });
	const state = (id: string) => daemon.store.getInbound(`${OWNER_DM}:${id}`)?.state;
	const notices = (text: string) => transport.posts((post) => post === text).length;
	const statuses = () => transport.posts((post) => post.startsWith("⏳ 작업 중")).length;
	const eyes = (id: string) =>
		transport.calls.filter((call) => call.method === "addReaction" && call.messageId === id && call.emoji === "👀")
			.length;

	beforeEach(() => {
		home = makeHome("jabbu-drain-dialog-");
		const { discord } = home.config.channels;
		if (discord !== undefined) discord.peerBots = [{ userId: PEER, name: "peer" }];
		drivers = [];
		logs = [];
		waiters = [];
		nextId = 0;
		threads = [];
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	describe("an open question card", () => {
		test("takes an owner message that arrives during the drain", async () => {
			await bootBusy();
			const card = await openCard("어느 쪽?");
			await drain();

			const id = await say("가운데로");

			expect(await typed(card)).toContain("가운데로");
			expect(state(id)).toBe("dispatched");
			expect(notices(DRAIN_DEFERRED_COMMAND_TEXT)).toBe(0);
		});

		test("takes an owner message recorded just before the drain", async () => {
			await bootBusy();
			const card = await openCard("어느 쪽?");
			// The sink writes the row first and hands it to the mailbox after: the drain starts in between.
			daemon.store.recordInbound({
				originKey: ORIGIN,
				platformMessageId: `${OWNER_DM}:1700000000000000900`,
				textRef: "가운데로",
				threadRef: `${OWNER_DM}:1700000000000000900`,
				injected: false,
			});
			await drain();

			expect(await typed(card)).toContain("가운데로");
			expect(state("1700000000000000900")).toBe("dispatched");
		});

		test("does not take a command, a new-lane line or an injected message", async () => {
			await bootBusy();
			const card = await openCard("어느 쪽?");
			await drain();

			const command = await say("!new");
			const lane = await say(`작업: 새 일 @${home.dir}`);
			await callDaemon(daemon.socketPath, { op: "inject", origin: ORIGIN, asOwner: true, text: "주입한 글" });
			const reply = await say("오른쪽");

			expect(await typed(card)).toContain("오른쪽");
			expect(state(command)).toBe("pending");
			expect(state(lane)).toBe("discarded");
			expect(notices(DRAIN_CONTROL_REFUSED_TEXT)).toBe(1);
			expect(state(reply)).toBe("dispatched");
			const injected = daemon.store.listInbound({ originKey: ORIGIN }).filter((row) => row.injected);
			expect(injected.map((row) => row.state)).toEqual(["pending"]);
		});

		test("two open cards take nothing: the message waits, and is not tried again on a later message", async () => {
			await bootBusy();
			await openCard("첫 질문?");
			await openCard("둘째 질문?");
			await drain();

			const first = await say("가운데로");
			const second = await say("왼쪽");

			expect([state(first), state(second)]).toEqual(["pending", "pending"]);
			expect(logs.filter((line) => line.includes("event=dialog_reply_ambiguous"))).toHaveLength(2);
			expect(notices(DRAIN_DEFERRED_COMMAND_TEXT)).toBeGreaterThan(0);
		});
	});

	test("a message that waited without a card never answers a card opened later, and is steered after a cancelled drain", async () => {
		await bootBusy();
		await drain();
		const waited = await say("기다리는 글");
		expect(state(waited)).toBe("pending");

		const card = await openCard("어느 쪽?");
		await say("오른쪽");
		expect(await typed(card)).toContain("오른쪽");
		expect(state(waited)).toBe("pending");

		const late = await openCard("또 어느 쪽?");
		const steered = untilLog("steer_delivered");
		await callDaemon(daemon.socketPath, { op: "drain_cancel" });
		await steered;
		expect(state(waited)).toBe("dispatched");
		expect(drivers[0]?.calls.some((call) => call.startsWith("steer:") && call.includes("기다리는 글"))).toBe(true);
		await say("왼쪽");
		expect(await typed(late)).toContain("왼쪽");
	});

	describe("the status message", () => {
		test("a message before the drain shows it; one held by the drain gets 👀 and the notice only", async () => {
			await boot(false);
			const before = await sayInServer("먼저");
			await transport.waitForPosts(echoes("먼저"));
			expect(statuses()).toBe(1);
			expect(eyes(before)).toBe(1);
			await drain();

			const held = await sayInServer("나중");
			await transport.waitForPosts((text) => text === DRAIN_DEFERRED_COMMAND_TEXT);

			expect(eyes(held)).toBe(1);
			expect(statuses()).toBe(1);
			expect(transport.calls.filter((call) => call.method === "patchChannel" && call.channelId === held)).toEqual([]);

			// The next process answers it.
			await daemon.stop();
			await boot(false);
			await transport.waitForPosts(echoes("나중"));
		});

		test("a refused control line gets 👀 and the refusal only", async () => {
			await boot(false);
			await drain();

			const id = await say(`작업: 새 일 @${home.dir}`);
			await transport.waitForPosts((text) => text === DRAIN_CONTROL_REFUSED_TEXT);

			expect(state(id)).toBe("discarded");
			expect(eyes(id)).toBe(1);
			expect(statuses()).toBe(0);
		});

		test("a held message while a card is open shows no second one", async () => {
			await bootBusy();
			await openCard("첫 질문?");
			await openCard("둘째 질문?");
			expect(statuses()).toBe(1);
			await drain();

			const id = await say("가운데로");

			expect(state(id)).toBe("pending");
			expect(eyes(id)).toBe(1);
			expect(statuses()).toBe(1);
		});

		test("a peer bot's message held by the drain shows none", async () => {
			await boot(false);
			await drain();
			const id = "1700000000000000500";
			const deferred = untilLog("drain_deferred");
			await transport.emitMessage(
				ownerMessage(id, `<@${BOT}> 검토해 주세요`, {
					channel_id: CHANNEL,
					guild_id: GUILD,
					author: { id: PEER, username: "peer", bot: true },
				}),
			);
			await deferred;

			expect(eyes(id)).toBe(1);
			expect(statuses()).toBe(0);
		});
	});
});
