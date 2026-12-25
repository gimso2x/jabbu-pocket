import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Daemon } from "../src/daemon/daemon";
import { PROMISE_GRACE_MS } from "../src/daemon/daemon-promises";
import type { CreateMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import {
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

// Which injected `[자동 후속]` answers count as news for an open promise: a report of the bot's own job does; the turn
// the watch or a timer opened, and a peer's, do not.
describe("promise watch and injected reports", () => {
	const THREAD = "222222222222222222"; // gitleaks:allow (fake snowflake)
	const PEER = "900000000000000009"; // gitleaks:allow (fake snowflake)
	const THREAD_ORIGIN = `discord/ch/${CHANNEL}/t/${THREAD}`;
	const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
	const T0 = 1_800_000_000_000;
	const MIN = 60_000;
	const PROMISE_TEXT = "30분 뒤에 결과 알려드릴게요";
	const REPORT = "[자동 후속] 빌드 끝: 성공";
	const UNSENT = "보내지 못한 답";

	/** A Discord fake that refuses the post carrying {@link UNSENT}, so that answer is never confirmed. */
	class RefusingTransport extends WaitingDiscordTransport {
		override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
			if ((args.content ?? "").includes(UNSENT)) throw new Error("refused");
			return super.createMessage(args);
		}
	}

	let home: TestHome;
	let clock: { t: number; now(): number };
	let daemon: Daemon;
	let seq = 0;

	beforeEach(async () => {
		home = makeHome("jabbu-promise-inject-");
		clock = {
			t: T0,
			now() {
				return this.t;
			},
		};
		seq = 0;
		const transport = new RefusingTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD, name: "✅ 작업" });
		transport.setChannel({ id: OWNER_DM, type: 1 });
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: () => {}, clock, redact }),
			sweepMs: 3_600_000,
			driverFactory: (_origin, sessionDir) =>
				new FakeOmpDriver({ sessionDir, store: sessions, respond: () => "처리했습니다." }),
		});
		await daemon.start();
		daemon.store.ensureOrigin(THREAD_ORIGIN, join(home.dir, "sessions", "thread"));
		daemon.store.ensureOrigin(DM_ORIGIN, join(home.dir, "sessions", "dm"));
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	const nextId = (origin: string): string => {
		seq += 1;
		const channel = origin === DM_ORIGIN ? OWNER_DM : CHANNEL;
		return `${channel}:${(500_000_000_000_000_000n + BigInt(seq)).toString()}`;
	};
	const threadRefOf = (origin: string, id: string): string => (origin === DM_ORIGIN ? id : `${CHANNEL}:${THREAD}`);

	interface TurnOptions {
		text?: string;
		injected?: boolean;
		peer?: boolean;
		origin?: string;
	}

	/** Records an inbound row, dispatches and answers it, and runs the real pump. The answer's delivery id. */
	async function answer(id: string, origin: string, body: string): Promise<number> {
		const store = daemon.store;
		const opRef = `op-${id}`;
		const threadRef = threadRefOf(origin, id);
		store.markDispatched(id, { opRef, entryCursor: null });
		const rows = store.recordAnswer({ originKey: origin, opRef, threadRef, parts: [body] });
		await daemon.pump();
		return rows[0]?.deliveryId ?? -1;
	}

	async function turn(body: string, opts: TurnOptions = {}): Promise<number> {
		const origin = opts.origin ?? THREAD_ORIGIN;
		const id = nextId(origin);
		daemon.store.recordInbound({
			originKey: origin,
			platformMessageId: id,
			textRef: opts.text ?? "확인해줘",
			threadRef: threadRefOf(origin, id),
			...(opts.injected === true ? { injected: true } : {}),
			...(opts.peer === true ? { peerUserId: PEER } : {}),
		});
		return answer(id, origin, body);
	}

	/** A turn a restart cut and resumed, as recovery records it; the resume row is then answered. */
	async function resumedTurn(originalText: string | undefined): Promise<void> {
		const original = nextId(THREAD_ORIGIN);
		const threadRef = threadRefOf(THREAD_ORIGIN, original);
		const opRef = `op-${original}`;
		if (originalText !== undefined) {
			daemon.store.recordInbound({
				originKey: THREAD_ORIGIN,
				platformMessageId: original,
				textRef: originalText,
				threadRef,
				injected: true,
			});
			daemon.store.markDispatched(original, { opRef, entryCursor: null });
		}
		const id = `cut-${original}`;
		daemon.store.recordContinuation({
			originKey: THREAD_ORIGIN,
			opRef,
			threadRef,
			notice: "⏳ 재시작으로 끊긴 턴을 이어서 진행합니다.",
			platformMessageId: id,
			textRef: "[자동 후속] 끊긴 일을 이어서 해 줘",
			peerUserId: null,
			injected: true,
		});
		await answer(id, THREAD_ORIGIN, "이어서 끝냈습니다.");
	}

	function query<T>(sql: string): T[] {
		const db = new Database(join(home.dir, "jabbu.db"), { readonly: true });
		try {
			return db.query(sql).all() as T[];
		} finally {
			db.close();
		}
	}

	const promises = () =>
		query<{ state: string; close_reason: string | null }>("SELECT state, close_reason FROM promises ORDER BY id");

	const inboundTexts = (head: string): string[] =>
		daemon.store
			.listInbound({ limit: 1000 })
			.map((row) => row.textRef)
			.filter((text) => text.startsWith(head));
	const wakes = (): string[] => inboundTexts("[자동 후속] 약속 감시");

	/** Pumps until the answer of the turn whose text starts with `head` is confirmed; bounded. */
	async function untilAnswered(head: string): Promise<void> {
		const confirmed = (): boolean =>
			query<{ text_ref: string }>(
				"SELECT i.text_ref FROM inbound i JOIN deliveries d ON d.origin_key = i.origin_key AND d.op_ref = i.op_ref WHERE d.state = 'confirmed'",
			).some((row) => row.text_ref.startsWith(head));
		for (let i = 0; !confirmed() && i < 2000; i += 1) {
			await daemon.pump();
			await new Promise(setImmediate);
		}
		expect(confirmed()).toBeTrue();
	}

	async function sweepPastGrace(deadlineMs: number): Promise<void> {
		clock.t = deadlineMs + PROMISE_GRACE_MS;
		await daemon.sweep();
	}

	/** A promise at T0, one more turn ten minutes later, then the sweep past the deadline. */
	async function promiseThen(later: () => Promise<unknown>, origin = THREAD_ORIGIN): Promise<void> {
		await turn(PROMISE_TEXT, { origin });
		clock.t = T0 + 10 * MIN;
		await later();
		await sweepPastGrace(T0 + 30 * MIN);
	}

	function expectFollowed(): void {
		expect(wakes()).toEqual([]);
		expect(promises()[0]).toEqual({ state: "closed", close_reason: "followed" });
	}

	for (const [name, origin] of [
		["a DM", DM_ORIGIN],
		["a server thread", THREAD_ORIGIN],
	] as const) {
		test(`the answer of an injected report turn closes the promise in ${name}`, async () => {
			await promiseThen(() => turn("빌드가 끝났습니다.", { origin, text: REPORT, injected: true }), origin);
			expectFollowed();
		});
	}

	for (const [name, opts] of [
		["a promise watch turn", { text: "[자동 후속] 약속 감시 #1 — 기한", injected: true }],
		["a timer turn", { text: "[자동 후속] 타이머 점검 #1: 확인해", injected: true }],
		["a peer bot's message", { text: "확인 부탁해", peer: true }],
		["a peer row carrying the prefix", { text: REPORT, injected: true, peer: true }],
	] as const) {
		test(`the answer of ${name} does not close the promise`, async () => {
			let deliveryId = -1;
			await promiseThen(async () => {
				deliveryId = await turn("확인했습니다.", opts);
			});
			expect(daemon.store.getDelivery(deliveryId)?.state).toBe("confirmed");
			expect(promises()[0]?.state).toBe("woken");
		});
	}

	test("a report of a job whose own name starts with 타이머 is not a timer turn and closes the promise", async () => {
		await promiseThen(() => turn("끝났습니다.", { text: "[자동 후속] 타이머 시험 #12 끝(성공)", injected: true }));
		expectFollowed();
	});

	test("an injected report turn whose answer is not confirmed does not close the promise", async () => {
		let deliveryId = -1;
		await promiseThen(async () => {
			deliveryId = await turn(UNSENT, { text: REPORT, injected: true });
		});
		expect(daemon.store.getDelivery(deliveryId)?.state).not.toBe("confirmed");
		expect(promises()[0]?.state).toBe("woken");
	});

	test("an owner-typed message starting with [자동 후속] is an ordinary owner turn and closes the promise", async () => {
		await promiseThen(() => turn("확인했습니다.", { text: REPORT }));
		expectFollowed();
	});

	test("an injected text without the prefix is an owner turn as before: it closes, and its promise is stored", async () => {
		await promiseThen(() => turn("1시간 뒤에 다시 알려드릴게요", { text: "확인해줘", injected: true }));
		expect(promises()).toEqual([
			{ state: "closed", close_reason: "followed" },
			{ state: "open", close_reason: null },
		]);
		expect(wakes()).toEqual([]);
	});

	test("a promise inside a [자동 후속] answer is not stored", async () => {
		await turn("30분 뒤에 결과 알려드릴게요", { text: REPORT, injected: true });
		expect(promises()).toEqual([]);
	});

	test("a resumed report turn closes the promise", async () => {
		await promiseThen(() => resumedTurn(REPORT));
		expectFollowed();
	});

	test("a resumed timer turn does not close the promise", async () => {
		await promiseThen(() => resumedTurn("[자동 후속] 타이머 점검 #1: 확인해"));
		expect(promises()[0]?.state).toBe("woken");
	});

	test("a resumed turn whose original row is unknown does not close the promise", async () => {
		await promiseThen(() => resumedTurn(undefined));
		expect(promises()[0]?.state).toBe("woken");
	});

	test("the answer of the watch's own wake turn does not close the other promise", async () => {
		await turn("30분 뒤에 A 결과 알려드릴게요.\n1시간 뒤에 B 결과 알려드릴게요.");
		await sweepPastGrace(T0 + 30 * MIN);
		await untilAnswered("[자동 후속] 약속 감시");
		await sweepPastGrace(T0 + 60 * MIN);
		expect(wakes()).toHaveLength(2);
		expect(promises().map((row) => row.state)).toEqual(["woken", "woken"]);
	});

	test("the answer of a fired timer's turn does not close the promise", async () => {
		daemon.store.followups.timers.arm({
			origin: `discord/ch/${CHANNEL}`,
			threadRef: `${CHANNEL}:${THREAD}`,
			label: "점검",
			note: "확인해",
			cron: null,
			zone: null,
			dueAt: T0 + 10 * MIN,
			expiresAt: T0 + 24 * 60 * MIN,
			closeOnPeer: false,
			now: T0,
		});
		// Armed before the promising turn, so it does not cover the promise.
		clock.t = T0 + 1_000;
		await turn(PROMISE_TEXT);
		clock.t = T0 + 10 * MIN;
		await daemon.sweep();
		await untilAnswered("[자동 후속] 타이머");
		await sweepPastGrace(T0 + 31 * MIN);
		expect(wakes()).toHaveLength(1);
		expect(promises()[0]?.state).toBe("woken");
	});
});
