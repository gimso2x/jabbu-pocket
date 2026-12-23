import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { OriginRouter, type OriginRouterDeps, openBotStore } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { ColdResumeHarness, MIN, usageEvent } from "./helpers/cold-resume-harness";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

/** A slash skill call: omp only runs it when it is the whole start of the prompt, so no context block goes with it. */
const RAW = "/skill:note keep this";

describe("context a verbatim slash turn could not carry", () => {
	const tempDir = useTempDirs();
	const CHANNEL = "300000000000000001";
	const ORIGIN = `discord/ch/${CHANNEL}/t/400000000000000001`;
	const THREAD = `${CHANNEL}:400000000000000001`;
	const clock = new FakeClock();
	let store: Store;
	let router: OriginRouter | undefined;
	let drivers: FakeOmpDriver[];
	let seq = 0;

	beforeEach(() => {
		store = openBotStore(join(tempDir("jabbu-verbatim-"), "jabbu.db"), clock);
		drivers = [];
		router = undefined;
	});

	afterEach(async () => {
		await router?.close();
		store.close();
	});

	function start(deps: Partial<OriginRouterDeps> = {}, driverOptions: Partial<FakeOmpDriverOptions> = {}): void {
		const sessions = new FakeSessionStore();
		router = new OriginRouter({
			store,
			clock,
			timezone: "Asia/Seoul",
			log: createLogger({ sink: () => undefined, clock, redact }),
			sessionsRoot: tempDir("jabbu-verbatim-sessions-"),
			statusProvider: () => "ok",
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions, ...driverOptions });
				drivers.push(driver);
				return driver;
			},
			...deps,
		});
	}

	/** One whole owner turn; returns the last prompt omp received. */
	async function turn(text: string, threadRef = THREAD): Promise<string> {
		const id = `${CHANNEL}:${++seq}`;
		await router?.route({
			platformMessageId: id,
			originKey: ORIGIN,
			ownerVerified: true,
			text,
			threadRef,
		} satisfies InboundRecord);
		await router?.mailbox(ORIGIN).sweepIdle();
		const prompt = drivers
			.flatMap((driver) => driver.calls)
			.filter((call) => call.startsWith("prompt:"))
			.at(-1);
		return prompt?.slice("prompt:".length) ?? "";
	}

	/** An earlier message of the parent channel: the source of recall and of a thread's head. */
	function said(textRef: string, platformMessageId = `${CHANNEL}:9001`, threadRef = `${CHANNEL}:900`): void {
		const originKey = `discord/ch/${CHANNEL}`;
		store.ensureOrigin(originKey, tempDir("jabbu-verbatim-channel-"));
		store.recordInbound({ originKey, platformMessageId, textRef, threadRef });
	}

	test("sends the slash text as written", async () => {
		said("THREAD-HEAD request", THREAD, THREAD);
		start();
		expect(await turn(RAW)).toBe(RAW);
		expect(await turn("/skill:note again")).toBe("/skill:note again");
	});

	test("recall found for a slash turn is still sent with the next one, once", async () => {
		said("배포 스크립트 경로는 scripts/deploy.sh");
		start({ recallEnabled: () => true });
		await turn("안녕");
		await turn("/skill:note 아까 배포 스크립트 경로");
		expect(await turn("아까 배포 스크립트 경로 뭐였지")).toContain("scripts/deploy.sh");
		expect(await turn("아까 배포 스크립트 경로 뭐였지")).not.toContain("scripts/deploy.sh");
	});

	test("a new session's thread head waits past two slash turns, then goes once", async () => {
		said("THREAD-HEAD request", THREAD, THREAD);
		start();
		await turn(RAW);
		await turn(RAW);
		expect(await turn("next")).toContain("THREAD-HEAD");
		expect(await turn("more")).not.toContain("THREAD-HEAD");
	});

	test("a held-back thread head does not add a second one after !new", async () => {
		said("THREAD-HEAD request", THREAD, THREAD);
		start();
		await turn(RAW);
		await turn("!new");
		const next = await turn("next");
		expect(next.split("THREAD-HEAD request")).toHaveLength(2);
		expect(await turn("more")).not.toContain("THREAD-HEAD");
	});

	test("the context after a session rotation goes with the next turn, once", async () => {
		start(
			{},
			{
				turnUsage: (prompt) =>
					prompt.endsWith("FIRST-QUESTION")
						? { calls: 1, input: 1, cacheRead: 0, output: 1, rotated: true }
						: undefined,
			},
		);
		await turn("FIRST-QUESTION");
		expect(await turn(RAW)).toBe(RAW);
		expect(await turn("next")).toContain("[회전 맥락");
		expect(await turn("more")).not.toContain("[회전 맥락");
	});

	test("a board line is committed only by the turn that carried it", async () => {
		let pending = false;
		start({
			boardNotice: () =>
				pending
					? {
							block: "BOARD-LINE",
							commit: () => {
								pending = false;
							},
						}
					: undefined,
		});
		await turn("hello");
		pending = true;
		await turn(RAW);
		expect(await turn("next")).toContain("BOARD-LINE");
		expect(await turn("more")).not.toContain("BOARD-LINE");
	});

	test("the peer notice goes with the next turn, once", async () => {
		start();
		await turn("hello");
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: `${CHANNEL}:8001`,
			textRef: "peer words",
			threadRef: THREAD,
			peerUserId: "UPEER00001",
		});
		store.discard(`${CHANNEL}:8001`, "test");
		await turn(RAW);
		expect(await turn("next")).toContain("피어 봇 글이 들어왔다");
		expect(await turn("more")).not.toContain("피어 봇 글이 들어왔다");
	});

	test("a changed place goes with the next turn, once", async () => {
		let channelName = "first-room";
		start({ conversationContext: () => ({ channelName }) });
		await turn("hello");
		channelName = "moved-room";
		await turn(RAW);
		expect(await turn("next")).toContain("moved-room");
		expect(await turn("more")).not.toContain("moved-room");
	});

	test("the bot's own thread root goes with the next turn, once", async () => {
		// A thread id the root block can date (the platform client's epoch-seconds form).
		const rootThread = `${CHANNEL}:1000.000100`;
		const threadSource: NonNullable<OriginRouterDeps["threadSource"]> = new Map([
			[
				"discord",
				{
					botUserId: () => "BOT",
					mentionUser: (userId: string) => `<@${userId}>`,
					replies: async () => [{ ts: "1000.000100", user: "BOT", text: "ROOT-POST" }],
				},
			],
		]);
		start({ threadSource });
		await turn(RAW, rootThread);
		expect(await turn("next", rootThread)).toContain("ROOT-POST");
		expect(await turn("more", rootThread)).not.toContain("ROOT-POST");
	});

	test("the context of a cold-resume rotation goes with the next turn, once", async () => {
		const harness = new ColdResumeHarness({ tokens: 100_000 });
		try {
			harness.events = [usageEvent(100_000, 1_000)];
			await harness.turn("TOPIC-ALPHA question");
			harness.clock.advance(61 * MIN);
			harness.events = [];
			await harness.turn(RAW);
			await harness.turn("next question");
			await harness.turn("last question");
			const prompts = harness.drivers.flatMap((driver) => driver.calls).filter((call) => call.startsWith("prompt:"));
			expect(harness.rotated).toHaveLength(1);
			expect(prompts[1]).toBe(`prompt:${RAW}`);
			expect(prompts[2]).toContain("TOPIC-ALPHA");
			expect(prompts[3]).not.toContain("TOPIC-ALPHA");
		} finally {
			await harness.close();
		}
	});
});
