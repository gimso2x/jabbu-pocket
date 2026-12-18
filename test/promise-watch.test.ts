import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DiscordCallError } from "../src/channel/discord-errors";
import type { Daemon } from "../src/daemon/daemon";
import { PROMISE_GRACE_MS, registerPromises } from "../src/daemon/daemon-promises";
import type { CreateMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { discordBinding, GUILD, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

// The promise watch on a real daemon with a fake Discord and a fake clock: an owner turn's confirmed answer that
// promised a time is stored once; a later answer, a timer or a reset of the conversation closes it quietly; one that
// is still open past deadline + grace wakes the conversation with exactly one `[자동 후속]` turn, restarts included.
describe("promise watch", () => {
	const CHANNEL = "111111111111111111"; // gitleaks:allow (fake snowflake)
	const THREAD = "222222222222222222"; // gitleaks:allow (fake snowflake)
	const ORIGIN = `discord/ch/${CHANNEL}/t/${THREAD}`;
	const THREAD_REF = `${CHANNEL}:${THREAD}`;
	const T0 = 1_800_000_000_000;
	const MIN = 60_000;
	const WAKE_PREFIX = "[자동 후속] 약속 감시";
	const PROMISE_TEXT = "30분 뒤에 결과 알려드릴게요";

	/** A Discord fake whose posts into the thread can be made to fail. */
	class FlakyTransport extends WaitingDiscordTransport {
		failPosts = false;
		override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
			if (this.failPosts && !(args.content ?? "").startsWith("🧪"))
				throw new DiscordCallError("definitive", "discord_http_500", 500);
			return super.createMessage(args);
		}
	}

	interface PromiseRowRaw {
		state: string;
		close_reason: string | null;
		due_at: number;
		said: string;
		attempts: number;
		delivery_id: number;
	}

	let home: TestHome;
	let clock: { t: number; now(): number };
	let transport: FlakyTransport;
	let daemon: Daemon;
	let logs: string[];
	let seq = 0;

	function newTransport(): FlakyTransport {
		const made = new FlakyTransport();
		made.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		made.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD, name: "[done] 작업" });
		return made;
	}

	async function boot(over: FlakyTransport): Promise<Daemon> {
		const sessions = new FakeSessionStore();
		const started = testDaemon({
			config: home.config,
			channels: [discordBinding(over)],
			clock,
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			sweepMs: 3_600_000,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await started.start();
		return started;
	}

	async function restart(): Promise<void> {
		await daemon.stop();
		transport = newTransport();
		daemon = await boot(transport);
	}

	beforeEach(async () => {
		home = makeHome("jabbu-promise-watch-");
		clock = {
			t: T0,
			now() {
				return this.t;
			},
		};
		logs = [];
		seq = 0;
		transport = newTransport();
		daemon = await boot(transport);
		daemon.store.ensureOrigin(ORIGIN, join(home.dir, "sessions", "thread"));
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	/**
	 * One owner turn of the thread: its inbound row, dispatch, answer and (through the real pump) the delivery. `body`
	 * is the answer. The delivery id of the answer.
	 */
	async function turn(body: string, opts: { opRef?: string; text?: string; injected?: boolean } = {}): Promise<number> {
		seq += 1;
		const store = daemon.store;
		const platformMessageId = `${CHANNEL}:${(500_000_000_000_000_000n + BigInt(seq)).toString()}`;
		const opRef = opts.opRef ?? `op-${seq}`;
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId,
			textRef: opts.text ?? "확인해줘",
			threadRef: THREAD_REF,
			...(opts.injected === true ? { injected: true } : {}),
		});
		store.markDispatched(platformMessageId, { opRef, entryCursor: null });
		const rows = store.recordAnswer({ originKey: ORIGIN, opRef, threadRef: THREAD_REF, parts: [body] });
		await daemon.pump();
		return rows[0]?.deliveryId ?? -1;
	}

	function promises(): PromiseRowRaw[] {
		const db = new Database(join(home.dir, "jabbu.db"), { readonly: true });
		try {
			return db
				.query("SELECT state, close_reason, due_at, said, attempts, delivery_id FROM promises ORDER BY id")
				.all() as PromiseRowRaw[];
		} finally {
			db.close();
		}
	}

	const wakes = (): string[] =>
		daemon.store
			.listInbound({ limit: 1000 })
			.map((row) => row.textRef)
			.filter((text) => text.startsWith(WAKE_PREFIX));

	/** Moves the fake clock to `deadlineMs + grace` and sweeps once. */
	async function sweepPastGrace(deadlineMs: number): Promise<void> {
		clock.t = deadlineMs + PROMISE_GRACE_MS;
		await daemon.sweep();
	}

	describe("registering", () => {
		test("a confirmed answer's promise is stored with deadline = confirmation + 30 minutes", async () => {
			clock.t = T0 + 7 * MIN;
			const deliveryId = await turn(PROMISE_TEXT);
			const rows = promises();
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({ state: "open", delivery_id: deliveryId, due_at: clock.t + 30 * MIN });
			expect(rows[0]?.said).toBe(PROMISE_TEXT);
		});

		test("an answer that is not confirmed stores nothing; the promise is read when it is", async () => {
			transport.failPosts = true;
			await turn(PROMISE_TEXT);
			expect(daemon.store.listDeliveries({ originKey: ORIGIN })[0]?.state).not.toBe("confirmed");
			expect(promises()).toEqual([]);
			transport.failPosts = false;
			clock.t += 15 * MIN; // past the failed send's backoff
			await daemon.pump();
			await daemon.pump();
			expect(daemon.store.listDeliveries({ originKey: ORIGIN })[0]?.state).toBe("confirmed");
			expect(promises()).toHaveLength(1);
			expect(promises()[0]?.due_at).toBe(clock.t + 30 * MIN);
		});

		test("the same answer read again (a confirm seen twice) stores one promise", async () => {
			const deliveryId = await turn(PROMISE_TEXT);
			expect(promises()).toHaveLength(1);
			const delivery = daemon.store.getDelivery(deliveryId);
			expect(delivery?.state).toBe("confirmed");
			if (delivery === undefined) throw new Error("delivery vanished");
			clock.t += 3 * MIN;
			const quiet = createLogger({ sink: () => {}, clock, redact });
			registerPromises(daemon.store, delivery, clock.now(), "Asia/Seoul", quiet);
			registerPromises(daemon.store, delivery, clock.now(), "Asia/Seoul", quiet);
			expect(promises()).toHaveLength(1);
			expect(promises()[0]?.due_at).toBe(T0 + 30 * MIN);
		});

		test("an answer without a promise, a chat command's answer and an answer of an autonomous turn store nothing", async () => {
			await turn("알겠습니다. 바로 처리했어요.");
			await turn(PROMISE_TEXT, { opRef: "status:cmd-1" });
			await turn(PROMISE_TEXT, { text: "[자동 후속] 타이머 점검 #1: 확인해", injected: true });
			expect(promises()).toEqual([]);
		});

		test("a turn that already armed a timer or a monitor kept its word another way: nothing is stored", async () => {
			const turnStart = clock.t;
			daemon.store.followups.timers.arm({
				origin: `discord/ch/${CHANNEL}`,
				threadRef: THREAD_REF,
				label: "점검",
				note: "확인해",
				cron: null,
				zone: null,
				dueAt: turnStart + 30 * MIN,
				expiresAt: turnStart + 30 * MIN + 24 * 60 * MIN,
				closeOnPeer: false,
				now: turnStart,
			});
			await turn(PROMISE_TEXT);
			expect(promises()).toEqual([]);
		});
	});

	describe("closing without a wake", () => {
		test("a later turn of the thread that answers closes it, and the deadline brings no wake", async () => {
			clock.t = T0;
			await turn(PROMISE_TEXT);
			clock.t = T0 + 10 * MIN;
			await turn("진행 상황입니다. 아직 돌고 있어요.");
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toEqual([]);
			expect(promises()[0]).toMatchObject({ state: "closed", close_reason: "followed" });
		});

		test("the promising turn's own interim and later answers are not a follow-up", async () => {
			const deliveryId = await turn(PROMISE_TEXT, { opRef: "op-same" });
			daemon.store.recordInterim({
				originKey: ORIGIN,
				opRef: "op-same",
				threadRef: THREAD_REF,
				index: 2,
				body: "중간 글",
			});
			await daemon.pump();
			expect(deliveryId).toBeGreaterThan(0);
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toHaveLength(1);
		});

		test("a notice or a command's answer in the thread is not a follow-up", async () => {
			await turn(PROMISE_TEXT);
			daemon.store.recordAnswer({ originKey: ORIGIN, opRef: "notify:abc", threadRef: THREAD_REF, parts: ["📣 알림"] });
			await turn("모델 상태입니다.", { opRef: "model:cmd-1" });
			await daemon.pump();
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toHaveLength(1);
		});

		test("a timer armed in the thread after the promise closes it", async () => {
			await turn(PROMISE_TEXT);
			clock.t = T0 + 5 * MIN;
			daemon.store.followups.timers.arm({
				origin: `discord/ch/${CHANNEL}`,
				threadRef: THREAD_REF,
				label: "결과",
				note: "결과 알려",
				cron: null,
				zone: null,
				dueAt: T0 + 20 * MIN,
				expiresAt: T0 + 20 * MIN + 24 * 60 * MIN,
				closeOnPeer: false,
				now: clock.t,
			});
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toEqual([]);
			expect(promises()[0]).toMatchObject({ state: "closed", close_reason: "covered" });
		});

		test("a monitor registered after the promise closes it, even one that already fired (a one-shot is disabled then)", async () => {
			await turn(PROMISE_TEXT);
			clock.t = T0 + 5 * MIN;
			daemon.store.monitors.addMonitor({
				name: "결과 확인",
				trigger: { kind: "at", at: new Date(T0 + 25 * MIN).toISOString() },
				instruction: "결과를 알려라",
				overlap: "queue",
				enabled: true,
			});
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toEqual([]);
			expect(promises()[0]).toMatchObject({ state: "closed", close_reason: "covered" });
		});

		test("a reset of the conversation (a new epoch) closes it", async () => {
			await turn(PROMISE_TEXT);
			daemon.store.newEpoch(ORIGIN, join(home.dir, "sessions", "thread-2"));
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toEqual([]);
			expect(promises()[0]).toMatchObject({ state: "closed", close_reason: "origin_reset" });
		});

		test("a thread Discord no longer has closes it on the first definitive failure", async () => {
			await turn(PROMISE_TEXT);
			transport.createMessage = async () => {
				throw new DiscordCallError("definitive", "discord_http_404:10003 Unknown Channel", 404, 10003);
			};
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toEqual([]);
			expect(promises()[0]).toMatchObject({ state: "closed", close_reason: "thread_gone" });
		});
	});

	describe("waking", () => {
		test("nothing wakes before deadline + grace; then exactly one [자동 후속] turn names the promise and the deadline", async () => {
			await turn(PROMISE_TEXT);
			clock.t = T0 + 30 * MIN + PROMISE_GRACE_MS - 1;
			await daemon.sweep();
			expect(wakes()).toEqual([]);
			clock.t += 1;
			await daemon.sweep();
			const [text] = wakes();
			expect(wakes()).toHaveLength(1);
			expect(text).toContain(PROMISE_TEXT);
			expect(text).toContain("이유를 오너에게 알리세요");
			expect(text).toContain(`#${1}`);
			expect(promises()[0]).toMatchObject({ state: "woken", attempts: 1 });
			await daemon.sweep();
			clock.t += 60 * MIN;
			await daemon.sweep();
			expect(wakes()).toHaveLength(1);
		});

		test("a restart after the wake does not wake again", async () => {
			await turn(PROMISE_TEXT);
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toHaveLength(1);
			await restart();
			clock.t += 5 * MIN;
			await daemon.sweep();
			expect(wakes()).toHaveLength(1);
			expect(promises()[0]?.state).toBe("woken");
		});

		test("a wake claimed but never posted (the daemon died mid-wake) is retried once, not lost and not doubled", async () => {
			await turn(PROMISE_TEXT);
			const row = daemon.store.promises.due(T0 + 30 * MIN + PROMISE_GRACE_MS, PROMISE_GRACE_MS)[0];
			expect(row).toBeDefined();
			expect(daemon.store.promises.claim(row?.id ?? -1)).toBe(true);
			expect(daemon.store.promises.claim(row?.id ?? -1)).toBe(false);
			await restart();
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toHaveLength(1);
			await restart();
			await daemon.sweep();
			expect(wakes()).toHaveLength(1);
		});

		test("promises that all fell due while the daemon was down each wake once", async () => {
			await turn("30분 뒤에 A 결과 알려드릴게요.\n1시간 뒤에 B 결과 알려드릴게요.");
			expect(promises()).toHaveLength(2);
			await daemon.stop();
			clock.t = T0 + 5 * 60 * MIN;
			transport = newTransport();
			daemon = await boot(transport);
			await daemon.sweep();
			await daemon.sweep();
			const texts = wakes();
			expect(texts).toHaveLength(2);
			expect(texts.some((t) => t.includes("A 결과"))).toBe(true);
			expect(texts.some((t) => t.includes("B 결과"))).toBe(true);
		});

		test("a wake whose post fails goes back to waiting and is tried again, a bounded number of times", async () => {
			await turn(PROMISE_TEXT);
			transport.failPosts = false;
			const original = transport.createMessage.bind(transport);
			let broken = true;
			transport.createMessage = async (args) => {
				if (broken) throw new DiscordCallError("definitive", "discord_http_500", 500);
				return original(args);
			};
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toEqual([]);
			expect(promises()[0]).toMatchObject({ state: "open", attempts: 1 });
			broken = false;
			await daemon.sweep();
			expect(wakes()).toHaveLength(1);
			expect(promises()[0]).toMatchObject({ state: "woken", attempts: 2 });
		});

		test("the log carries ids and times, never the promising text", async () => {
			await turn(PROMISE_TEXT);
			await sweepPastGrace(T0 + 30 * MIN);
			const lines = logs.filter((line) => line.includes("promise_"));
			expect(lines.length).toBeGreaterThanOrEqual(2);
			expect(lines.some((line) => line.includes("promise_registered"))).toBe(true);
			expect(lines.some((line) => line.includes("promise_woken"))).toBe(true);
			expect(lines.every((line) => !line.includes("결과 알려드릴게요"))).toBe(true);
		});
	});
});
