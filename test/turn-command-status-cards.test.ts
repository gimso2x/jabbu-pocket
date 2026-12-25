import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { OriginMailbox } from "../src/core/mailbox";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import { COMMAND_OP_REF, type InboundRecord } from "../src/core/types";
import { recoverDispatched } from "../src/daemon/recovery";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const ORIGIN = "discord/dm/200000000000000031";
const PEER = "100000000000000077";
const RECEIVED = "✅ 질문 카드의 답으로 받았습니다.";

describe("mailbox: which rows answer an owner's question card", () => {
	const tempDir = useTempDirs();

	let dir: string;
	let clock: FakeClock;
	let store: Store;
	let mailbox: OriginMailbox;
	let drivers: FakeOmpDriver[];
	let sessions: FakeSessionStore;
	let cards: number;
	let answers: string[];
	let guidance: number;
	let closedFirst: boolean;
	let draining: boolean;
	let counter = 0;

	const driverFactory = (_origin: string, sessionDir: string): FakeOmpDriver => {
		const driver = new FakeOmpDriver({ holdTurns: true, sessionDir, store: sessions });
		drivers.push(driver);
		return driver;
	};
	const log = () => createLogger({ sink: () => undefined, clock, redact });

	beforeEach(() => {
		dir = tempDir("jabbu-cards-");
		clock = new FakeClock();
		store = openBotStore(join(dir, "jabbu.db"), clock);
		drivers = [];
		sessions = new FakeSessionStore();
		cards = 0;
		answers = [];
		guidance = 0;
		closedFirst = false;
		draining = false;
		mailbox = new OriginMailbox({
			timezone: "Asia/Seoul",
			originKey: ORIGIN,
			store,
			clock,
			log: log(),
			statusProvider: () => "status: ok",
			sessionDirFor: (key, epoch) => sessionDirFor(join(dir, "sessions"), key, epoch),
			driverFactory,
			isDraining: () => draining,
			dialogs: {
				open: () => cards,
				answer: async (_origin, text) => {
					if (closedFirst) cards = 0;
					if (cards !== 1) return false;
					cards = 0;
					answers.push(text);
					return true;
				},
				ambiguous: () => {
					guidance += 1;
				},
			},
		});
	});

	afterEach(async () => {
		await mailbox.close();
		store.close();
	});

	const msg = (text: string, extra: Partial<InboundRecord> = {}): InboundRecord => {
		const id = extra.platformMessageId ?? `m${++counter}`;
		return { originKey: ORIGIN, ownerVerified: true, text, threadRef: id, ...extra, platformMessageId: id };
	};
	const stateOf = (record: InboundRecord) => store.getInbound(record.platformMessageId)?.state;
	const prompts = (): string[] => drivers.flatMap((d) => d.calls.filter((c) => c.startsWith("prompt:")));
	const sent = (): string[] => drivers.flatMap((d) => d.calls.filter((c) => /^(prompt|steer):/.test(c)));

	describe("no turn running", () => {
		test("the owner's message answers the one open card and ends answered with one delivery", async () => {
			cards = 1;
			const record = msg("yes");
			await mailbox.enqueue(record);

			expect(answers).toEqual(["yes"]);
			expect(drivers).toHaveLength(0);
			const row = store.getInbound(record.platformMessageId);
			expect(row).toMatchObject({ state: "answered", opRef: `card:${record.platformMessageId}` });
			expect(COMMAND_OP_REF.test(row?.opRef ?? "")).toBe(true);
			const deliveries = store.claimDue();
			expect(deliveries.map((d) => d.body)).toEqual([RECEIVED]);
			expect(store.threadsOfOp(ORIGIN, `card:${record.platformMessageId}`)).toEqual([record.threadRef]);
		});

		test("with two cards the owner is told once and the message starts a turn", async () => {
			cards = 2;
			await mailbox.enqueue(msg("yes"));

			expect(guidance).toBe(1);
			expect(answers).toEqual([]);
			expect(cards).toBe(2);
			expect(prompts()).toHaveLength(1);
		});

		test("with no card the message starts a turn", async () => {
			const record = msg("hello");
			await mailbox.enqueue(record);

			expect(guidance).toBe(0);
			expect(prompts()).toHaveLength(1);
			expect(stateOf(record)).toBe("dispatched");
		});

		test("a command stays a command while a card is open", async () => {
			cards = 1;
			const record = msg("!status");
			await mailbox.enqueue(record);

			expect(answers).toEqual([]);
			expect(cards).toBe(1);
			expect(store.getInbound(record.platformMessageId)?.opRef).toBe(`status:${record.platformMessageId}`);
		});

		test("a card closed just before sends the message the normal way", async () => {
			cards = 1;
			closedFirst = true;
			const record = msg("yes");
			await mailbox.enqueue(record);

			expect(answers).toEqual([]);
			expect(prompts()).toHaveLength(1);
			expect(stateOf(record)).toBe("dispatched");
		});

		test("a stop between answering and settling never sends the text to omp", async () => {
			cards = 1;
			const settle = store.recordAnswer.bind(store);
			store.recordAnswer = () => {
				throw new Error("cut");
			};
			const record = msg("yes");
			await expect(mailbox.enqueue(record)).rejects.toThrow("cut");
			store.recordAnswer = settle;

			const result = await recoverDispatched({ store, driverFactory, log: log() });
			await mailbox.resumePending();

			expect(result.continued).toBe(0);
			expect(stateOf(record)).not.toBe("pending");
			expect(sent()).toEqual([]);
		});
	});

	/** A row the core, a peer bot or `inject` put in, recorded as its own path records it. */
	const foreign: [kind: string, extra: { id: string; text: string; injected?: boolean; peer?: string }][] = [
		["a lane instruction", { id: "lane:work:idle:1", text: "추천안으로 진행" }],
		["an automatic follow-up", { id: "auto1", text: "[자동 후속] 타이머", injected: true }],
		["a peer bot's post", { id: "peer1", text: "yes", peer: PEER }],
		["an injected row", { id: "inj1", text: "yes", injected: true }],
		["a resume row", { id: "cut-owner1", text: "중단된 작업을 이어서 해" }],
	];
	const record = (extra: (typeof foreign)[number][1]): InboundRecord => {
		store.ensureOrigin(ORIGIN, sessionDirFor(join(dir, "sessions"), ORIGIN, 1));
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: extra.id,
			textRef: extra.text,
			threadRef: extra.id,
			injected: extra.injected === true,
			...(extra.peer === undefined ? {} : { peerUserId: extra.peer }),
		});
		return msg(extra.text, { platformMessageId: extra.id });
	};

	describe.each(foreign)("%s", (_kind, extra) => {
		test("does not answer the card of a running turn", async () => {
			await mailbox.enqueue(msg("lead"));
			cards = 1;
			record(extra);
			await mailbox.resumePending();

			expect(answers).toEqual([]);
			expect(cards).toBe(1);
		});

		test("does not answer a card with no turn running", async () => {
			cards = 1;
			record(extra);
			await mailbox.resumePending();

			expect(answers).toEqual([]);
			expect(cards).toBe(1);
			expect(prompts()).toHaveLength(1);
		});

		test("does not answer a card while a restart drain holds rows", async () => {
			await mailbox.enqueue(msg("lead"));
			cards = 1;
			draining = true;
			const row = record(extra);
			await mailbox.resumePending();

			expect(answers).toEqual([]);
			expect(cards).toBe(1);
			expect(stateOf(row)).toBe("pending");
		});
	});

	describe("the owner's own plain message", () => {
		test("answers the card of a running turn", async () => {
			await mailbox.enqueue(msg("lead"));
			cards = 1;
			await mailbox.enqueue(msg("yes"));

			expect(answers).toEqual(["yes"]);
			expect(sent()).toHaveLength(1);
		});

		test("answers the card while a restart drain holds rows, with a turn and without one", async () => {
			await mailbox.enqueue(msg("lead"));
			draining = true;
			cards = 1;
			await mailbox.enqueue(msg("yes"));
			expect(answers).toEqual(["yes"]);

			drivers[0]?.release();
			await mailbox.whenTurnEnds();
			cards = 1;
			const late = msg("no");
			await mailbox.enqueue(late);
			expect(answers).toEqual(["yes", "no"]);
			expect(stateOf(late)).toBe("answered");
		});

		test("held with no card, it does not answer a card that opens later", async () => {
			draining = true;
			const early = msg("early");
			await mailbox.enqueue(early);
			cards = 1;
			await mailbox.enqueue(msg("yes"));

			expect(answers).toEqual(["yes"]);
			expect(stateOf(early)).toBe("pending");
		});

		test("held with two cards, it is told once", async () => {
			draining = true;
			cards = 2;
			await mailbox.enqueue(msg("first"));
			await mailbox.resumePending();

			expect(guidance).toBe(1);
		});
	});
});
