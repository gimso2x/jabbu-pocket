import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { writeQueuedModel } from "../src/core/mailbox-model-hold";
import { openBotStore } from "../src/core/origin";
import type { Daemon } from "../src/daemon/daemon";
import { createLogger } from "../src/log";
import { writeQuotaLift } from "../src/ops/quota-gate";
import { QUOTA_RECOVERY_CURSOR, QuotaRecoveryTracker } from "../src/ops/quota-recovery";
import { redact } from "../src/redact";
import {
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

const ORIGIN = `discord/dm/${OWNER_DM}`;
const HELD_MODEL = "anthropic/claude-opus-5-5";
const FREE_MODEL = "zai/glm-5.4";
const LIMIT_ERROR = "429 Usage limit reached. resets in 15m";
const sf = (n: number): string => String(700_000_000_000_000_000n + BigInt(n));
const isRunning = (text: string): boolean => text.startsWith("⏳");
const isHoldNotice = (text: string): boolean => text.startsWith("⏸");
const isAnswerTo = (text: string) => (post: string) => post.startsWith("답: ") && post.includes(text);

/** Says when a prompt with `text` reached omp: only then does `release()` end its turn. */
class PromptedDriver extends FakeOmpDriver {
	static readonly #waiters = new Map<string, (driver: PromptedDriver) => void>();

	static turnOf(text: string): Promise<PromptedDriver> {
		const { promise, resolve } = Promise.withResolvers<PromptedDriver>();
		PromptedDriver.#waiters.set(text, resolve);
		return promise;
	}

	override async prompt(text: string): Promise<string> {
		const opRef = await super.prompt(text);
		for (const [wanted, resolve] of PromptedDriver.#waiters) if (text.includes(wanted)) resolve(this);
		return opRef;
	}
}

describe("AC-2 a message in a conversation its provider's limit holds", () => {
	let home: TestHome;
	let transport: WaitingDiscordTransport;
	let daemon: Daemon | undefined;
	let now: number;
	const clock = { now: () => now };

	beforeEach(() => {
		home = makeHome("jabbu-quota-held-");
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		now = Date.now();
	});

	afterEach(async () => {
		await daemon?.stop();
		daemon = undefined;
		home.remove();
	});

	/** `heldFor`: the conversation whose limit error opened the hold before this boot. */
	async function boot(options: { heldFor?: string; queuedModel?: string; holdTurns?: boolean } = {}): Promise<Daemon> {
		const store = openBotStore(join(home.dir, "jabbu.db"), clock);
		if (options.heldFor !== undefined) {
			const tracker = new QuotaRecoveryTracker();
			tracker.recordQuotaError({ provider: "anthropic", originKey: options.heldFor, reason: LIMIT_ERROR, now });
			store.setCursor(QUOTA_RECOVERY_CURSOR, tracker.serialize());
		}
		if (options.queuedModel !== undefined)
			writeQueuedModel(store, ORIGIN, { model: options.queuedModel, threadRef: `${OWNER_DM}:${sf(1)}` });
		store.close();
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: { ...home.config, model: HELD_MODEL },
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: () => undefined, clock, redact }),
			stopDrainMs: 0,
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			pendingRetryMs: 1,
			driverFactory: (_origin, sessionDir) =>
				new PromptedDriver({
					sessionDir,
					store: sessions,
					models: [HELD_MODEL, FREE_MODEL],
					holdTurns: options.holdTurns === true,
					respond: (prompt, steers) => {
						if (prompt.includes("한도 오류")) throw new Error(LIMIT_ERROR);
						return `답: ${[prompt, ...steers].join("\n")}`;
					},
				}),
		});
		await daemon.start();
		return daemon;
	}

	const say = (n: number, text: string) => transport.emitMessage(ownerMessage(sf(n), text));

	async function lift(): Promise<void> {
		writeQuotaLift(home.dir, { provider: "anthropic", untilMs: now + 600_000, now });
		now += 3_000;
		await daemon?.sweep();
		await daemon?.quotaIdle();
	}

	test("two messages: 👀 but no ⏳, one ⏸ across a sweep, `!status` answers; the lift starts the turn with its ⏳", async () => {
		// Another conversation's error holds the provider: this one is held without an error of its own.
		const started = await boot({ heldFor: `discord/ch/${CHANNEL}` });
		await say(1, "첫째 글");
		await transport.waitForPosts(isHoldNotice, 1, 3_000);
		await started.sweep();
		await say(2, "둘째 글");
		await say(3, "!status");
		await transport.waitForPosts((text) => text.includes("이 대화 컨텍스트"), 1, 3_000);
		expect(transport.posts(isRunning)).toEqual([]);
		expect(transport.posts(isHoldNotice)).toHaveLength(1);
		const notice = transport.posts(isHoldNotice)[0]?.content ?? "";
		for (const part of ["보관", "자동", "`!model`"]) expect(notice).toContain(part);
		const seen = transport.calls.flatMap((call) => (call.method === "addReaction" ? [call.messageId] : []));
		expect(seen).toEqual(expect.arrayContaining([sf(1), sf(2)]));
		expect(started.store.listInbound({ originKey: ORIGIN, state: "pending" })).toHaveLength(2);

		await lift();
		await transport.waitForPosts(isRunning, 1, 3_000);
		await transport.waitForPosts(isAnswerTo("첫째 글"), 1, 3_000);
		// Steered into the first one's turn, or answered by its own.
		await transport.waitForPosts((text) => text.startsWith("↪") || isAnswerTo("둘째 글")(text), 1, 3_000);
		expect(started.store.listInbound({ originKey: ORIGIN, state: "pending" })).toEqual([]);
		expect(transport.typing.length).toBeGreaterThan(0);
	});

	test("two messages at once share one ⏸", async () => {
		await boot({ heldFor: ORIGIN });
		await Promise.all([say(1, "첫째 글"), say(2, "둘째 글")]);
		await transport.waitForPosts(isHoldNotice, 1, 3_000);
		await say(3, "!status");
		await transport.waitForPosts((text) => text.includes("이 대화 컨텍스트"), 1, 3_000);
		expect(transport.posts(isHoldNotice)).toHaveLength(1);
		expect(transport.posts(isRunning)).toEqual([]);
	});

	test("`!followup <내용>` is held too, and its ⏳ comes with its turn", async () => {
		await boot({ heldFor: ORIGIN });
		await say(1, "!followup 이어서 할 일");
		await transport.waitForPosts(isHoldNotice, 1, 3_000);
		expect(transport.posts(isRunning)).toEqual([]);
		await lift();
		await transport.waitForPosts(isRunning, 1, 3_000);
		await transport.waitForPosts(isAnswerTo("이어서 할 일"), 1, 3_000);
	});

	test("a held message `!stop` drops loses its 👀, and the lift starts nothing for it", async () => {
		const started = await boot({ heldFor: ORIGIN });
		await say(1, "거둘 글");
		await transport.waitForPosts(isHoldNotice, 1, 3_000);
		await say(2, "!stop");
		await transport.waitForPosts((text) => !isHoldNotice(text), 1, 3_000);
		await lift();
		await say(3, "!status");
		await transport.waitForPosts((text) => text.includes("이 대화 컨텍스트"), 1, 3_000);
		expect(started.store.getInbound(`${OWNER_DM}:${sf(1)}`)?.state).toBe("discarded");
		const dropped = transport.calls.some((call) => call.method === "removeReaction" && call.messageId === sf(1));
		expect(dropped).toBe(true);
		expect(transport.posts(isRunning)).toEqual([]);
	});

	test("a message for a running turn waits without a second status and says so", async () => {
		const started = await boot({ holdTurns: true });
		await say(1, "도는 글");
		await transport.waitForPosts(isRunning, 1, 3_000);
		const failing = PromptedDriver.turnOf("한도 오류");
		await started.inject({ origin: `discord/ch/${CHANNEL}`, asOwner: true, text: "한도 오류" });
		(await failing).release();
		// Not a bare "429": the inject post before it carries a random hex id, which can spell it.
		await transport.waitForPosts((text) => text.startsWith("[turn failed]"), 1, 3_000);
		const before = transport.posts(isRunning).length;
		await say(2, "끼워 넣는 글");
		await transport.waitForPosts(isHoldNotice, 1, 3_000);
		expect(transport.posts(isRunning)).toHaveLength(before);
		expect(started.store.getInbound(`${OWNER_DM}:${sf(2)}`)?.state).toBe("pending");
	});

	test("the notice the limit error itself posted is the hold's one notice", async () => {
		const started = await boot({ holdTurns: true });
		const failing = PromptedDriver.turnOf("한도 오류");
		await say(1, "한도 오류");
		await say(2, "!followup 기다리는 글");
		(await failing).release();
		await transport.waitForPosts(isHoldNotice, 1, 3_000);
		await started.sweep();
		const before = transport.posts(isRunning).length;
		await say(3, "새 글");
		await say(4, "!status");
		await transport.waitForPosts((text) => text.includes("이 대화 컨텍스트"), 1, 3_000);
		expect(transport.posts(isHoldNotice)).toHaveLength(1);
		expect(transport.posts(isRunning)).toHaveLength(before);
	});

	test("the answer to an open question is taken at once: no ⏸", async () => {
		const started = await boot({ heldFor: ORIGIN });
		const ask = started.answerDialogsFor(ORIGIN);
		if (ask === undefined) throw new Error("no dialog answerer");
		const answer = ask(
			{ method: "select", id: "q1", title: "어디에?", options: ["개발", "운영"] },
			AbortSignal.timeout(5_000),
		);
		await transport.waitForPosts((text) => text.includes("어디에?"), 1, 3_000);
		await say(1, "개발");
		expect(await answer).toEqual({ value: "개발" });
		expect(transport.posts(isHoldNotice)).toEqual([]);
		expect(started.store.listInbound({ originKey: ORIGIN, state: "pending" })).toEqual([]);
	});

	test("a queued `!model` lifts the hold for the next turn: ⏳ at once, no ⏸", async () => {
		await boot({ heldFor: ORIGIN, queuedModel: FREE_MODEL });
		await say(1, "바꾼 모델로");
		await transport.waitForPosts(isRunning, 1, 3_000);
		await transport.waitForPosts(isAnswerTo("바꾼 모델로"), 1, 3_000);
		expect(transport.posts(isHoldNotice)).toEqual([]);
	});
});
