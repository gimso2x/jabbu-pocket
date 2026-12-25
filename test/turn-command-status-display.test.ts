import { afterEach, describe, expect, test } from "bun:test";
import type { Daemon } from "../src/daemon/daemon";
import { DRAIN_DEFERRED_COMMAND_TEXT } from "../src/daemon/daemon-constants";
import { callDaemon } from "../src/daemon/ipc";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import {
	BOT,
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

// A whole daemon over a fake Discord: what the owner sees on the messages of one thread while its turn runs.
describe("the ⏳ status and the 👀 of a thread end with the work they stand for", () => {
	const ROOT = "700000000000000001";
	const SECOND = "700000000000000002";
	const THIRD = "700000000000000003";

	let home: TestHome;
	let daemon: Daemon;
	let transport: WaitingDiscordTransport;
	let drivers: FakeOmpDriver[];

	afterEach(async () => {
		for (const driver of drivers) driver.release();
		await daemon.stop();
		home.remove();
	});

	const post = (id: string, content: string, channel = ROOT) =>
		transport.emitMessage({
			id,
			channel_id: channel,
			guild_id: GUILD,
			author: { id: OWNER },
			content,
			mentions: [{ id: BOT }],
			type: 0,
		});

	/** A daemon whose first turn (`ROOT`) runs until `endTurn`. */
	async function boot(options: { steerThrows?: boolean } = {}): Promise<void> {
		home = makeHome("jabbu-turn-status-");
		home.config.presets = { quick: { model: "fake/beta" } };
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		drivers = [];
		const sessions = new FakeSessionStore();
		const prompted = Promise.withResolvers<void>();
		daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			log: createLogger({ sink: () => {}, clock: { now: () => Date.now() }, redact }),
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true });
				if (options.steerThrows === true) driver.steer = () => Promise.reject(new Error("steer transport error"));
				const prompt = driver.prompt.bind(driver);
				driver.prompt = (text) => {
					const started = prompt(text);
					prompted.resolve();
					return started;
				};
				drivers.push(driver);
				return driver;
			},
		});
		await daemon.start();
		await post(ROOT, `<@${BOT}> 긴 작업 해 줘`, CHANNEL);
		await Promise.all([statusShown(1), prompted.promise]);
	}

	const isStatus = (text: string) => text.startsWith("⏳ 작업 중 ·");
	const isAnswer = (text: string) => !isStatus(text);
	const statuses = () => transport.posts(isStatus);
	const statusShown = (count: number) => transport.waitForPosts(isStatus, count);

	/** Runs `act` until it posted something other than a status, and the post's bookkeeping is done. */
	async function answered(act: () => unknown): Promise<string> {
		const before = transport.posts(isAnswer).length;
		await act();
		await transport.waitForPosts(isAnswer, before + 1);
		await daemon.pump();
		return transport.posts(isAnswer).at(before)?.content ?? "";
	}

	const endTurn = () =>
		answered(() => {
			for (const driver of drivers) driver.release();
		});

	/** The reactions on a message now. */
	function marks(messageId: string): string[] {
		const now = new Set<string>();
		for (const call of transport.calls) {
			if (call.method === "addReaction" && call.messageId === messageId) now.add(call.emoji);
			if (call.method === "removeReaction" && call.messageId === messageId) now.delete(call.emoji);
		}
		return [...now];
	}

	/** Per ⏳ message, in order: whether it still stands. */
	const standing = (): boolean[] =>
		statuses().map(
			({ id }) =>
				!transport.calls.some(
					(call) =>
						(call.method === "deleteMessage" && call.messageId === id) ||
						(call.method === "editMessage" && call.messageId === id && !(call.content ?? "").startsWith("⏳")),
				),
		);

	const COMMANDS = ["!model", "!model beta", "!queue", "!preset", "!preset quick", "!resume", "!compact"];

	test.each(COMMANDS)("%s beside a running turn ends only its own 👀", async (command) => {
		await boot();
		await answered(() => post(SECOND, command));
		expect(daemon.drainCounts().turns).toBe(1);
		expect(standing()).toEqual([true]);
		expect(marks(ROOT)).toEqual(["👀"]);
		expect(marks(SECOND)).toEqual(["✅"]);

		expect(await endTurn()).toContain("긴 작업 해 줘");
		expect(standing()).toEqual([false]);
		expect(marks(ROOT)).toEqual(["✅"]);
	});

	test("!status beside a running turn ends nothing; its 👀 ends with the turn", async () => {
		await boot();
		await answered(() => post(SECOND, "!status"));
		expect(standing()).toEqual([true]);
		expect([marks(ROOT), marks(SECOND)]).toEqual([["👀"], ["👀"]]);
		await endTurn();
		expect(standing()).toEqual([false]);
		expect([marks(ROOT), marks(SECOND)]).toEqual([["✅"], ["✅"]]);
	});

	test.each([...COMMANDS, "!status"])("%s with no turn is marked done and opens no status", async (command) => {
		await boot();
		await endTurn();
		await answered(() => post(SECOND, command));
		expect(standing()).toEqual([false]);
		expect([marks(ROOT), marks(SECOND)]).toEqual([["✅"], ["✅"]]);
	});

	test("a notice about a message of unknown delivery ends that message, not the turn it was steered into", async () => {
		await boot({ steerThrows: true });
		expect(await answered(() => post(SECOND, "이것도 같이"))).toContain("전달 불확실");
		expect(standing()).toEqual([true]);
		expect(marks(ROOT)).toEqual(["👀"]);
		expect(marks(SECOND)).not.toContain("👀");
		await endTurn();
		expect(standing()).toEqual([false]);
		expect(marks(ROOT)).toEqual(["✅"]);
	});

	test("!stop ends the running turn's status as cancelled", async () => {
		await boot();
		await answered(() => post(SECOND, "!stop"));
		expect(daemon.drainCounts().turns).toBe(0);
		expect(standing()).toEqual([false]);
		expect([marks(ROOT), marks(SECOND)]).toEqual([["❌"], ["❌"]]);
	});

	test("!stop with nothing to stop is marked done, not cancelled", async () => {
		await boot();
		await endTurn();
		expect(await answered(() => post(SECOND, "!stop"))).toContain("멈출 작업이 없습니다");
		expect([marks(ROOT), marks(SECOND)]).toEqual([["✅"], ["✅"]]);
	});

	test("a card answered with no turn during a restart drain is not told to wait for the restart", async () => {
		await boot();
		await endTurn();
		const ask = daemon.answerDialogsFor(`discord/ch/${CHANNEL}/t/${ROOT}`);
		const response = ask?.(
			{
				method: "ask",
				id: "side",
				questions: [{ id: "pick", question: "어느 쪽?", options: [{ label: "왼쪽" }, { label: "오른쪽" }] }],
			},
			new AbortController().signal,
		);
		await transport.waitForPosts((text) => text.includes("어느 쪽?"));
		await callDaemon(daemon.socketPath, { op: "drain" });

		await answered(() => post(SECOND, "가운데로"));
		expect(JSON.stringify(await response)).toContain("가운데로");
		const row = daemon.store.listInbound({}).find((candidate) => candidate.textRef === "가운데로");
		expect(row?.state).toBe("answered");
		expect(transport.posts((text) => text === DRAIN_DEFERRED_COMMAND_TEXT)).toEqual([]);
	});

	test("!new ends the running turn's status", async () => {
		await boot();
		await answered(() => post(SECOND, "!new"));
		expect(standing()).toEqual([false]);
		expect(marks(ROOT)).not.toContain("👀");
		expect(marks(SECOND)).toEqual(["✅"]);
	});

	test("a queued message gets its own status when its turn starts, and ends with it", async () => {
		await boot();
		await post(SECOND, "!followup 다음에 할 일");
		expect(statuses()).toHaveLength(1);
		await endTurn();
		await statusShown(2);
		expect(standing()).toEqual([false, true]);
		expect([marks(ROOT), marks(SECOND)]).toEqual([["✅"], ["👀"]]);
		expect(await endTurn()).toContain("다음에 할 일");
		expect(standing()).toEqual([false, false]);
		expect(marks(SECOND)).toEqual(["✅"]);
	});

	test("a steered message ends with the turn it joined, with no status of its own", async () => {
		await boot();
		await post(SECOND, "이것도 같이");
		await endTurn();
		expect(statuses()).toHaveLength(1);
		expect(standing()).toEqual([false]);
		expect([marks(ROOT), marks(SECOND)]).toEqual([["✅"], ["✅"]]);
	});

	test("!queue drop marks the dropped message cancelled and leaves the running turn alone", async () => {
		await boot();
		await post(SECOND, "!followup 다음에 할 일");
		expect(await answered(() => post(THIRD, "!queue drop 1"))).toContain("취소했습니다");
		expect(standing()).toEqual([true]);
		expect([marks(ROOT), marks(SECOND), marks(THIRD)]).toEqual([["👀"], ["❌"], ["✅"]]);
		await endTurn();
		expect([marks(ROOT), marks(SECOND)]).toEqual([["✅"], ["❌"]]);
		expect(statuses()).toHaveLength(1);
	});
});
