import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import type { Daemon } from "../src/daemon/daemon";
import { PROMISE_GRACE_MS, registerPromises, WAKE_RECONCILE_GRACE_MS } from "../src/daemon/daemon-promises";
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
		made.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD, name: "✅ 작업" });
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

	function addMonitor(name: string, extra: { channel?: string; enabled?: boolean }) {
		return daemon.store.monitors.addMonitor({
			name,
			trigger: { kind: "at", at: new Date(T0 + 25 * MIN).toISOString() },
			instruction: "결과를 알려라",
			overlap: "queue",
			enabled: extra.enabled ?? true,
			...(extra.channel === undefined ? {} : { channel: extra.channel }),
		});
	}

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

	describe("registering, review fixes", () => {
		test("an interim answer and the final answer of one turn saying the same promise are one promise, due at the later deadline", async () => {
			await turn(PROMISE_TEXT, { opRef: "op-same" });
			clock.t = T0 + 5 * MIN;
			daemon.store.recordInterim({
				originKey: ORIGIN,
				opRef: "op-same",
				threadRef: THREAD_REF,
				index: 2,
				body: PROMISE_TEXT,
			});
			await daemon.pump();
			const rows = promises();
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({ state: "open", due_at: T0 + 35 * MIN });
			await sweepPastGrace(T0 + 35 * MIN);
			expect(wakes()).toHaveLength(1);
		});

		test("a read that fails at confirm time is read again by the next sweep, with the deadline counted from the confirm", async () => {
			const ledger = daemon.store.promises;
			const real = ledger.insertAll.bind(ledger);
			let failing = true;
			ledger.insertAll = (inputs) => {
				if (failing) throw new Error("database is locked");
				return real(inputs);
			};
			await turn(PROMISE_TEXT);
			expect(promises()).toEqual([]);
			failing = false;
			clock.t = T0 + 2 * MIN;
			await daemon.sweep();
			expect(promises()).toHaveLength(1);
			expect(promises()[0]).toMatchObject({ state: "open", due_at: T0 + 30 * MIN });
			await daemon.sweep();
			expect(promises()).toHaveLength(1);
		});

		test("the promises of one answer are stored together or not at all", () => {
			const input = (sentence: number, said: string) => ({
				originKey: ORIGIN,
				deliveryId: 77,
				sentence,
				turnOp: "op-atomic",
				epoch: 1,
				said,
				dueAt: T0 + 30 * MIN,
				since: T0,
				now: T0,
			});
			expect(() =>
				daemon.store.promises.insertAll([input(0, "A 알려드릴게요"), input(1, null as unknown as string)]),
			).toThrow();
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

		test("a monitor of this conversation registered after the promise closes it", async () => {
			await turn(PROMISE_TEXT);
			clock.t = T0 + 5 * MIN;
			addMonitor("결과 확인", { channel: CHANNEL });
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toEqual([]);
			expect(promises()[0]).toMatchObject({ state: "closed", close_reason: "covered" });
		});

		test("a one-shot monitor of this conversation that already fired (and so is disabled) still closes it", async () => {
			await turn(PROMISE_TEXT);
			clock.t = T0 + 5 * MIN;
			const monitor = addMonitor("결과 확인", { channel: CHANNEL });
			expect(daemon.store.monitors.claimSlot({ monitorId: monitor.id, slotAt: T0 + 25 * MIN }).status).toBe("admitted");
			daemon.store.monitors.setEnabled(monitor.id, false);
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toEqual([]);
			expect(promises()[0]).toMatchObject({ state: "closed", close_reason: "covered" });
		});

		test("a monitor of another conversation, or one that is off and never ran, does not close it", async () => {
			await turn(PROMISE_TEXT);
			clock.t = T0 + 5 * MIN;
			addMonitor("다른 대화", { channel: "333333333333333333" }); // gitleaks:allow (fake snowflake)
			addMonitor("꺼진 것", { channel: CHANNEL, enabled: false });
			addMonitor("DM 기본", {});
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toHaveLength(1);
			expect(promises()[0]).toMatchObject({ state: "woken" });
		});

		test("a timer of another thread, or one of this thread that was disarmed or expired, does not close it", async () => {
			await turn(PROMISE_TEXT);
			clock.t = T0 + 5 * MIN;
			const arm = (threadRef: string, label: string): number =>
				daemon.store.followups.timers.arm({
					origin: `discord/ch/${CHANNEL}`,
					threadRef,
					label,
					note: "확인해",
					cron: null,
					zone: null,
					dueAt: T0 + 20 * MIN,
					expiresAt: T0 + 20 * MIN + 24 * 60 * MIN,
					closeOnPeer: false,
					now: clock.t,
				});
			arm(`${CHANNEL}:999999999999999999`, "다른 스레드");
			const disarmed = arm(THREAD_REF, "해제");
			const expired = arm(THREAD_REF, "만료");
			daemon.store.followups.close(disarmed, "disarmed", clock.t);
			daemon.store.followups.close(expired, "expired", clock.t);
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toHaveLength(1);
		});

		test("a timer of this thread that already fired (and so is closed) still closes it", async () => {
			await turn(PROMISE_TEXT);
			clock.t = T0 + 5 * MIN;
			const id = daemon.store.followups.timers.arm({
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
			daemon.store.followups.close(id, "fired", T0 + 20 * MIN);
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toEqual([]);
			expect(promises()[0]).toMatchObject({ state: "closed", close_reason: "covered" });
		});

		test("an answer of a timer-opened [자동 후속] turn is not a follow-up", async () => {
			await turn(PROMISE_TEXT);
			clock.t = T0 + 10 * MIN;
			await turn("타이머 점검 결과입니다.", { text: "[자동 후속] 타이머 점검 #1: 확인해", injected: true });
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toHaveLength(1);
		});

		test("a promise whose conversation no longer exists closes as origin_gone", async () => {
			daemon.store.promises.insertAll([
				{
					originKey: `discord/ch/${CHANNEL}/t/444444444444444444`, // gitleaks:allow (fake snowflake)
					deliveryId: 99_999,
					sentence: 0,
					turnOp: "op-gone",
					epoch: 1,
					said: PROMISE_TEXT,
					dueAt: T0 + 30 * MIN,
					since: T0,
					now: T0,
				},
			]);
			await sweepPastGrace(T0 + 30 * MIN);
			expect(wakes()).toEqual([]);
			expect(promises()[0]).toMatchObject({ state: "closed", close_reason: "origin_gone" });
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
			expect(daemon.store.promises.claim(row?.id ?? -1, clock.now())).toBe(true);
			expect(daemon.store.promises.claim(row?.id ?? -1, clock.now())).toBe(false);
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

		test("a wake that never gets posted is tried five times, then the promise closes as wake_failed", async () => {
			await turn(PROMISE_TEXT);
			transport.createMessage = async () => {
				throw new DiscordCallError("definitive", "discord_http_500", 500);
			};
			await sweepPastGrace(T0 + 30 * MIN);
			for (let i = 1; i < 5; i += 1) await daemon.sweep();
			expect(promises()[0]).toMatchObject({ state: "open", attempts: 5 });
			await daemon.sweep();
			expect(promises()[0]).toMatchObject({ state: "closed", close_reason: "wake_failed", attempts: 5 });
			expect(wakes()).toEqual([]);
		});

		test("a rate-limited wake waits out retryAfterMs without blocking another promise, then wakes once", async () => {
			const OTHER_THREAD = "333333333333333333"; // gitleaks:allow (fake snowflake)
			const OTHER_ORIGIN = `discord/ch/${CHANNEL}/t/${OTHER_THREAD}`;
			const OTHER_REF = `${CHANNEL}:${OTHER_THREAD}`;
			transport.setChannel({ id: OTHER_THREAD, type: 11, parentId: CHANNEL, guildId: GUILD, name: "✅ 작업2" });
			daemon.store.ensureOrigin(OTHER_ORIGIN, join(home.dir, "sessions", "thread2"));

			await turn(PROMISE_TEXT);
			seq += 1;
			const otherMsgId = `${CHANNEL}:${(500_000_000_000_000_000n + BigInt(seq)).toString()}`;
			daemon.store.recordInbound({
				originKey: OTHER_ORIGIN,
				platformMessageId: otherMsgId,
				textRef: "다른 확인",
				threadRef: OTHER_REF,
			});
			daemon.store.markDispatched(otherMsgId, { opRef: `op-${seq}`, entryCursor: null });
			daemon.store.recordAnswer({
				originKey: OTHER_ORIGIN,
				opRef: `op-${seq}`,
				threadRef: OTHER_REF,
				parts: [PROMISE_TEXT],
			});
			await daemon.pump();

			const original = transport.createMessage.bind(transport);
			let limited = true;
			transport.createMessage = async (args) => {
				if (limited && args.channelId === THREAD) throw new DiscordRateLimitedError(60_000);
				return original(args);
			};

			await sweepPastGrace(T0 + 30 * MIN);
			expect(promises()[0]).toMatchObject({ state: "open", attempts: 1 });
			expect(promises()[1]).toMatchObject({ state: "woken", attempts: 1 });
			expect(logs.filter((line) => line.includes("promise_wake_rate_limited"))).toHaveLength(1);
			expect(wakes()).toHaveLength(1);

			clock.t += 59_999;
			await daemon.sweep();
			expect(promises()[0]).toMatchObject({ state: "open", attempts: 1 });
			expect(logs.filter((line) => line.includes("promise_wake_rate_limited"))).toHaveLength(1);

			limited = false;
			clock.t += 1;
			await daemon.sweep();
			expect(promises()[0]).toMatchObject({ state: "woken", attempts: 2 });
			expect(wakes()).toHaveLength(2);
		});

		test("persistent 429s across five separate waits still close the promise as wake_failed", async () => {
			await turn(PROMISE_TEXT);
			transport.createMessage = async () => {
				throw new DiscordRateLimitedError(60_000);
			};
			await sweepPastGrace(T0 + 30 * MIN);
			for (let i = 1; i < 5; i += 1) {
				clock.t += 60_000;
				await daemon.sweep();
			}
			expect(promises()[0]).toMatchObject({ state: "open", attempts: 5 });
			clock.t += 60_000;
			await daemon.sweep();
			expect(promises()[0]).toMatchObject({ state: "closed", close_reason: "wake_failed", attempts: 5 });
			expect(wakes()).toEqual([]);
		});

		describe("a claimed wake that did not finish", () => {
			async function claimedWithMarker(): Promise<{ id: number; markerTs: string }> {
				await turn(PROMISE_TEXT);
				clock.t = T0 + 30 * MIN + PROMISE_GRACE_MS;
				const row = daemon.store.promises.due(clock.t, PROMISE_GRACE_MS)[0];
				if (row === undefined) throw new Error("no due promise");
				expect(daemon.store.promises.claim(row.id, clock.t)).toBe(true);
				const markerTs = `${CHANNEL}:600000000000000001`;
				daemon.store.promises.recordMarker(row.id, markerTs);
				return { id: row.id, markerTs };
			}

			test("one whose marker became an inbound row counts as woken and never wakes again", async () => {
				const { markerTs } = await claimedWithMarker();
				daemon.store.recordInbound({
					originKey: ORIGIN,
					platformMessageId: markerTs,
					textRef: "marker",
					threadRef: THREAD_REF,
				});
				await daemon.sweep();
				expect(promises()[0]).toMatchObject({ state: "woken" });
				clock.t += 60 * MIN;
				await daemon.sweep();
				expect(wakes()).toEqual([]);
			});

			test("one whose marker is up but not yet an inbound row is left alone for the grace, then woken once", async () => {
				const { markerTs } = await claimedWithMarker();
				clock.t += WAKE_RECONCILE_GRACE_MS - 1;
				await daemon.sweep();
				await daemon.sweep();
				expect(promises()[0]).toMatchObject({ state: "waking" });
				expect(wakes()).toEqual([]);
				// The late inbound row arrives inside the grace: delivered, not doubled.
				daemon.store.recordInbound({
					originKey: ORIGIN,
					platformMessageId: markerTs,
					textRef: "marker",
					threadRef: THREAD_REF,
				});
				await daemon.sweep();
				expect(promises()[0]).toMatchObject({ state: "woken" });
				expect(wakes()).toEqual([]);
			});

			test("one that stays without an inbound row past the grace goes back to waiting and wakes once", async () => {
				await claimedWithMarker();
				clock.t += WAKE_RECONCILE_GRACE_MS;
				await daemon.sweep();
				expect(wakes()).toHaveLength(1);
				expect(promises()[0]).toMatchObject({ state: "woken", attempts: 2 });
			});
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
