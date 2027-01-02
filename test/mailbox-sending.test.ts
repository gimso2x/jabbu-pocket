import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OriginMailbox } from "../src/core/mailbox";
import { STEER_ANSWER_NOTE } from "../src/core/mailbox-notices";
import { UNCERTAIN_REASON_TEXT, uncertainNoticeText } from "../src/core/mailbox-uncertain";
import { proveIdle } from "../src/core/native-idle";
import { TOP_LEVEL_TS, threadRefOf } from "../src/core/normalize";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { MONITOR_ORIGIN_PREFIX, TASK_ORIGIN_PREFIX } from "../src/core/origin-prefixes";
import { proveToolFreeFailure } from "../src/core/tool-free-recovery";
import type { InboundRecord } from "../src/core/types";
import { recoverDispatched } from "../src/daemon/recovery";
import { buildSnapshot } from "../src/dashboard/snapshot";
import { createLogger, type Logger } from "../src/log";
import type { OmpEntry, OmpSessionDriver, OmpState } from "../src/omp/driver";
import { writeRestartCut } from "../src/ops/recovery-restart-cut";
import { redact } from "../src/redact";
import { injectTargetLine } from "../src/safety/inject-target";
import type { Store } from "../src/store/db";
import type { InboundRow } from "../src/store/db-rows";
import type { UncertainReason } from "../src/store/transitions";
import { OWNER_DM } from "./helpers/bot-home";
import { stubSnapshotDeps } from "./helpers/dashboard-snapshot";
import { FakeClock } from "./helpers/fake-clock";
import { type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { ListeningDriver } from "./helpers/listening-driver";
import { SendFaultDriver } from "./helpers/send-fault-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("mailbox-sending", () => {
	const tempDir = useTempDirs();

	const ORIGIN = "discord/ch/300000000000000001/t/100000000000000001";

	type Faults = Partial<
		Pick<SendFaultDriver, "timeoutAfterDelivery" | "notStartedNext" | "cutAfterDelivery" | "cutBeforeSend">
	>;

	let dir: string;
	let clock: { now(): number };
	let store: Store;
	let log: Logger;
	let logs: string[];
	let sessions: FakeSessionStore;
	let opened: SendFaultDriver[];
	/** Faults of the next drivers the factory builds, in order. */
	let faults: Faults[];
	/** Resolves when a driver's send is cut (the old process stops there for good). */
	let cut: PromiseWithResolvers<void>;
	let counter = 0;

	beforeEach(() => {
		dir = tempDir("jabbu-mailbox-sending-");
		clock = { now: () => 1_700_000_000_000 };
		store = openBotStore(join(dir, "jabbu.db"), clock);
		logs = [];
		log = createLogger({ sink: (line) => logs.push(line), clock, redact });
		sessions = new FakeSessionStore();
		opened = [];
		faults = [];
		cut = Promise.withResolvers<void>();
	});

	afterEach(() => {
		store.close();
	});

	function driverFactory(_origin: string, sessionDir: string): OmpSessionDriver {
		const driver = new SendFaultDriver({ holdTurns: true, sessionDir, store: sessions });
		Object.assign(driver, faults.shift() ?? {});
		driver.onCut = () => cut.resolve();
		opened.push(driver);
		return driver;
	}

	/** One daemon process's mailbox of {@link ORIGIN}; a new one over the same ledger is the next process. */
	function makeMailbox(): OriginMailbox {
		return new OriginMailbox({
			timezone: "Asia/Seoul",
			originKey: ORIGIN,
			store,
			clock,
			log,
			statusProvider: () => "status: ok",
			sessionDirFor: (key, epoch) => sessionDirFor(join(dir, "sessions"), key, epoch),
			driverFactory,
		});
	}

	function msg(text: string): InboundRecord {
		const id = `s${++counter}`;
		return {
			platformMessageId: id,
			originKey: ORIGIN,
			ownerVerified: true,
			text,
			threadRef: `300000000000000001:${id}`,
		};
	}

	/** Every prompt / steer any child got, across all drivers (the process restart's too). */
	const sent = (kind: "prompt" | "steer") => opened.flatMap((d) => d.calls.filter((c) => c.startsWith(`${kind}:`)));

	/** The next process: boot recovery (`recoverDispatched`) and the origin's `resumePending`, as the daemon runs them. */
	async function nextProcess(): Promise<OriginMailbox> {
		await recoverDispatched({ store, driverFactory, log, homeDir: dir, now: () => clock.now() });
		const mailbox = makeMailbox();
		await mailbox.resumePending();
		return mailbox;
	}

	describe("gap 2: request_timeout after the child got the prompt", () => {
		test("the prompt is not sent again: the row is uncertain (prompt_timeout) and the child is stopped", async () => {
			faults = [{ timeoutAfterDelivery: true }];
			const mailbox = makeMailbox();
			const row = msg("배포 커밋 만들어 줘");
			await mailbox.enqueue(row);
			expect(sent("prompt")).toHaveLength(1);
			expect(opened).toHaveLength(1);
			expect(store.getInbound(row.platformMessageId)).toMatchObject({
				state: "uncertain",
				uncertainReason: "prompt_timeout",
			});
			expect(mailbox.turnPending).toBe(false);
			expect(mailbox.state.driverRunning).toBe(false);
			// The next message starts its own turn; the parked one stays out of it.
			const next = msg("다음 일");
			await mailbox.enqueue(next);
			expect(sent("prompt")).toHaveLength(2);
			expect(sent("prompt")[1]).toContain("다음 일");
			expect(sent("prompt")[1]).not.toContain("배포 커밋");
			expect(store.getInbound(row.platformMessageId)?.state).toBe("uncertain");
		});

		test("not_started (the child never got it) is retried once on a new driver, with the write-ahead written again", async () => {
			faults = [{ notStartedNext: true }];
			const marks: string[] = [];
			const claimSending = store.claimSending.bind(store);
			store.claimSending = (id, cursor) => {
				marks.push(id);
				return claimSending(id, cursor);
			};
			const mailbox = makeMailbox();
			const row = msg("한 번만 실행할 일");
			await mailbox.enqueue(row);
			expect(opened).toHaveLength(2);
			expect(opened[0]?.calls.filter((c) => c.startsWith("prompt:"))).toEqual([]);
			expect(sent("prompt")).toHaveLength(1);
			expect(marks).toEqual([row.platformMessageId, row.platformMessageId]);
			expect(store.getInbound(row.platformMessageId)?.state).toBe("dispatched");
		});
	});

	describe("gap 1: the process is cut while a send is in flight", () => {
		for (const withCutRecord of [false, true]) {
			test(`cut during the prompt (sending${withCutRecord ? ", cut record on disk" : ", kill -9"}): the next process parks the row, never prompts it again`, async () => {
				faults = [{ cutAfterDelivery: true }];
				const row = msg("푸시까지 해 줘");
				void makeMailbox().enqueue(row);
				await cut.promise;
				expect(store.getInbound(row.platformMessageId)?.state).toBe("sending");
				if (withCutRecord) {
					writeRestartCut(dir, {
						at: clock.now(),
						applyStamp: "apply-1",
						opRefs: [{ originKey: ORIGIN, opRef: "fake_req_1" }],
					});
				}
				await nextProcess();
				expect(store.getInbound(row.platformMessageId)).toMatchObject({
					state: "uncertain",
					uncertainReason: "send_interrupted",
				});
				expect(sent("prompt")).toHaveLength(1);
				// The boot park posts exactly one notice in the row's thread (its only delivery: nothing was answered).
				const notices = store.listDeliveries({ originKey: ORIGIN });
				expect(notices).toHaveLength(1);
				expect(notices[0]).toMatchObject({ opRef: `uncertain:${row.platformMessageId}`, threadRef: row.threadRef });
				expect(notices[0]?.body).toContain("전달 불확실");
				expect(notices[0]?.body).toContain(row.text);
			});
		}

		test("cut during a steer (sending): parked on the next process, never steered or prompted again", async () => {
			const first = makeMailbox();
			const lead = msg("긴 작업");
			await first.enqueue(lead);
			const driver = opened[0] as SendFaultDriver;
			driver.cutAfterDelivery = true;
			const steered = msg("그리고 태그도 달아 줘");
			void first.enqueue(steered);
			await cut.promise;
			expect(store.getInbound(steered.platformMessageId)?.state).toBe("sending");
			await nextProcess();
			expect(store.getInbound(steered.platformMessageId)).toMatchObject({
				state: "uncertain",
				uncertainReason: "send_interrupted",
			});
			expect(sent("steer")).toEqual([
				`steer:${injectTargetLine(ORIGIN, "그리고 태그도 달아 줘")}\n\n${STEER_ANSWER_NOTE}\n\n[현재 요청]\n그리고 태그도 달아 줘`,
			]);
			expect(sent("prompt")).toHaveLength(1);
		});

		test("cut before the write-ahead (still pending): the next process prompts the row once", async () => {
			faults = [{ cutBeforeSend: true }];
			const row = msg("아직 안 보낸 일");
			void makeMailbox().enqueue(row);
			await cut.promise;
			expect(store.getInbound(row.platformMessageId)?.state).toBe("pending");
			expect(sent("prompt")).toEqual([]);
			await nextProcess();
			expect(sent("prompt")).toHaveLength(1);
			expect(sent("prompt")[0]).toContain("아직 안 보낸 일");
			expect(store.getInbound(row.platformMessageId)?.state).toBe("dispatched");
		});
	});

	describe("the owner sees a send-interrupted row where uncertain rows already show", () => {
		test("turn board 'attention' column and the /queue 전달 불확실 line", async () => {
			faults = [{ cutAfterDelivery: true }];
			const row = msg("두 번 돌면 안 되는 일");
			void makeMailbox().enqueue(row);
			await cut.promise;
			const mailbox = await nextProcess();
			expect(store.getInbound(row.platformMessageId)?.state).toBe("uncertain");

			const snapshot = await buildSnapshot(
				stubSnapshotDeps({
					homeDir: dir,
					repoDir: dir,
					now: () => clock.now(),
				}),
			);
			if (!snapshot.turns.ok) throw new Error(`turns section failed: ${snapshot.turns.error}`);
			expect(snapshot.turns.items.map((turn) => [turn.state, turn.preview])).toEqual([
				["uncertain", "두 번 돌면 안 되는 일"],
			]);
			expect(snapshot.turns.threads.find((thread) => thread.originKey === ORIGIN)?.column).toBe("attention");

			const queue = msg("!queue");
			await mailbox.enqueue(queue);
			const reply = store
				.listDeliveries({ originKey: ORIGIN })
				.filter((delivery) => delivery.threadRef === queue.threadRef)
				.map((delivery) => delivery.body)
				.join("\n");
			expect(reply).toContain("⚠ 전달 불확실");
			expect(reply).toContain("1. [전송 중 재시작·중단 · 불확실] 두 번 돌면 안 되는 일");
			expect(sent("prompt")).toHaveLength(1);
		});
	});

	describe("the crash between a park and its notice (boot reconciliation)", () => {
		/** A store-level row parked `uncertain` WITHOUT its notice: the state the park/notice crash window leaves. */
		function parkSilently(text: string, originKey = ORIGIN) {
			const id = `x${++counter}`;
			store.ensureOrigin(originKey, join(dir, "sessions", id));
			store.recordInbound({ originKey, platformMessageId: id, textRef: text, threadRef: `300000000000000001:${id}` });
			store.markUncertain(id, "steer_threw");
			return { id, threadRef: `300000000000000001:${id}` };
		}

		test("a silently parked row is told exactly once on boot, with its reason and retry/close path", async () => {
			const row = parkSilently("알림 못 받은 일");
			expect(store.listDeliveries({ originKey: ORIGIN })).toHaveLength(0);
			await recoverDispatched({ store, driverFactory, log, homeDir: dir, now: () => clock.now() });
			const notices = store.listDeliveries({ originKey: ORIGIN });
			expect(notices).toHaveLength(1);
			expect(notices[0]).toMatchObject({ opRef: `uncertain:${row.id}`, threadRef: row.threadRef });
			expect(notices[0]?.body).toContain("전달 불확실(끼워넣기 전송 오류)");
			expect(notices[0]?.body).toContain("알림 못 받은 일");
			expect(notices[0]?.body).toContain("retry");
			// A second boot posts nothing more: the op is idempotent, and the row is already noticed.
			await recoverDispatched({ store, driverFactory, log, homeDir: dir, now: () => clock.now() });
			expect(store.listDeliveries({ originKey: ORIGIN })).toHaveLength(1);
		});

		test("an already-noticed row gets no second notice on boot", async () => {
			faults = [{ cutAfterDelivery: true }];
			const row = msg("한 번만 알릴 일");
			void makeMailbox().enqueue(row);
			await cut.promise;
			await nextProcess();
			expect(store.listDeliveries({ originKey: ORIGIN })).toHaveLength(1);
			await recoverDispatched({ store, driverFactory, log, homeDir: dir, now: () => clock.now() });
			expect(store.listDeliveries({ originKey: ORIGIN })).toHaveLength(1);
		});

		test("a row parked past the ledger retention with no notice left is not re-told (gc may have taken it)", async () => {
			const realNow = 1_700_000_000_000;
			clock.now = () => realNow - 91 * 86_400_000;
			parkSilently("아주 오래 전 파킹된 일");
			clock.now = () => realNow;
			await recoverDispatched({ store, driverFactory, log, homeDir: dir, now: () => clock.now() });
			expect(store.listDeliveries({ originKey: ORIGIN })).toHaveLength(0);
		});

		test("rows the owner already retried or closed, and monitor or [TASK] rows, get no boot notice", async () => {
			const retried = parkSilently("다시 보낸 일");
			store.retryUncertain(retried.id);
			const closed = parkSilently("닫은 일");
			store.discard(closed.id);
			const monitorOrigin = `${MONITOR_ORIGIN_PREFIX}test/heartbeat`;
			const taskOrigin = `${TASK_ORIGIN_PREFIX}t-1`;
			parkSilently("모니터 행", monitorOrigin);
			parkSilently("태스크 행", taskOrigin);
			let recordCalls = 0;
			const origRecordAnswer = store.recordAnswer.bind(store);
			store.recordAnswer = (input) => {
				recordCalls += 1;
				return origRecordAnswer(input);
			};
			await recoverDispatched({ store, driverFactory, log, homeDir: dir, now: () => clock.now() });
			expect(recordCalls).toBe(0);
			expect(store.listDeliveries({ originKey: ORIGIN })).toHaveLength(0);
			expect(store.listDeliveries({ originKey: monitorOrigin })).toHaveLength(0);
			expect(store.listDeliveries({ originKey: taskOrigin })).toHaveLength(0);
			expect(logs.some((line) => line.includes("event=inbound_uncertain_notice_late"))).toBe(false);
		});

		test("recordAnswer failure during boot park is isolated across multiple sending rows", async () => {
			const id1 = `b${++counter}`;
			const id2 = `b${++counter}`;
			store.ensureOrigin(ORIGIN, join(dir, "sessions", "boot"));
			for (const id of [id1, id2]) {
				store.recordInbound({
					originKey: ORIGIN,
					platformMessageId: id,
					textRef: `보내던 일 ${id}`,
					threadRef: `300000000000000001:${id}`,
				});
				store.claimSending(id, null);
			}
			store.recordAnswer = () => {
				throw new Error("sqlite busy");
			};
			await recoverDispatched({ store, driverFactory, log, homeDir: dir, now: () => clock.now() });
			expect(store.getInbound(id1)).toMatchObject({ state: "uncertain", uncertainReason: "send_interrupted" });
			expect(store.getInbound(id2)).toMatchObject({ state: "uncertain", uncertainReason: "send_interrupted" });
			expect(logs.filter((line) => line.includes("event=uncertain_notice_failed"))).toHaveLength(4);
			expect(logs.filter((line) => line.includes("event=inbound_uncertain "))).toHaveLength(2);
			expect(logs.some((line) => line.includes("event=inbound_uncertain_notice_late"))).toBe(false);
		});
	});
});

/** A parked inbound row; only the fields the notice reads are meaningful. */
function parkedRow(textRef: string): InboundRow {
	return {
		platformMessageId: "m1",
		originKey: "discord/dm/1",
		epoch: 1,
		textRef,
		state: "uncertain",
		createdAt: 0,
		dispatchedAt: null,
		opRef: null,
		entryCursor: null,
		threadRef: "1:2",
		peerUserId: null,
		uncertainReason: "prompt_timeout",
		uncertainAt: 0,
		injected: false,
	};
}

/** The quoted preview line of the notice. */
function previewOf(notice: string): string {
	return notice.split('"')[1] ?? "";
}

describe("the uncertain notice's preview line", () => {
	test("a secret in the held text never reaches the notice (it is posted to the thread and kept 90 days)", () => {
		const secret = "sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
		const notice = uncertainNoticeText(parkedRow(`배포해 줘 ${secret} 이 키로`), "prompt_timeout");
		expect(notice).not.toContain(secret);
		expect(notice).not.toContain("sk-ant-");
		expect(notice).toContain("전달 불확실");
	});

	test("newlines, tabs and runs of spaces collapse to one masked line", () => {
		const preview = previewOf(uncertainNoticeText(parkedRow("첫째\n둘째\t\t셋째   넷째"), "steer_threw"));
		expect(preview).not.toMatch(/[\n\t]/);
		expect(preview).toBe("첫째 둘째 셋째 넷째");
	});

	test("the preview is cut to 80 codepoints without breaking a surrogate pair", () => {
		const preview = previewOf(uncertainNoticeText(parkedRow(`${"가".repeat(78)}😀😀😀`), "send_interrupted"));
		expect([...preview].length).toBeLessThanOrEqual(80);
		for (const char of preview) {
			const codePoint = char.codePointAt(0) ?? 0;
			expect(codePoint >= 0xd800 && codePoint <= 0xdfff).toBe(false);
		}
	});

	test("every park reason has owner wording that shows in the notice", () => {
		const reasons: UncertainReason[] = [
			"steer_threw",
			"turn_ended_after_steer",
			"dispatch_record_failed",
			"prompt_timeout",
			"send_interrupted",
		];
		for (const reason of reasons) {
			expect(UNCERTAIN_REASON_TEXT[reason].length).toBeGreaterThan(0);
			expect(uncertainNoticeText(parkedRow("요청"), reason)).toContain(UNCERTAIN_REASON_TEXT[reason]);
		}
	});

	test("the notice carries the /queue retry/close path and the double-answer warning", () => {
		const notice = uncertainNoticeText(parkedRow("요청"), "prompt_timeout");
		expect(notice).toContain("retry <번호>");
		expect(notice).toContain("close <번호>");
		expect(notice).toContain("답이 두 번 나올 수 있습니다");
	});
});

// 스톨·정지로 보류된 대화에 늦게 도착한 OMP 활동이 idle 스냅샷을 낡게 만드는지, 그 뒤 분리된 잡이 정산될 때
// 큐가 깨어나고 불확실 행은 네이티브 증거(idle 두 번 읽기 + 마지막 런 저널 증명)로만 닫히는지 확인한다.
describe("mailbox-hold-fence", () => {
	const tempDir = useTempDirs();

	/** The fake child, with a native activity version and a switch for frames arriving while `get_state` is being read. */
	class FenceDriver extends ListeningDriver {
		idleVersion = 0;
		/** Test control: a goal/dialog arrives during every read, so the version sampled at entry moves by the next read. */
		bumpDuringRead = false;
		/** Test control: report the child as not settled (a detached job it still runs). */
		settledOverride?: boolean;
		stopped = false;

		override async state(): Promise<OmpState> {
			const idleVersion = this.idleVersion;
			if (this.bumpDuringRead) this.idleVersion += 1;
			const base = await super.state();
			return { ...base, settled: this.settledOverride ?? base.settled, idleVersion };
		}

		override async stop(): Promise<void> {
			this.stopped = true;
			await super.stop();
		}
	}

	function writeJsonl(path: string, lines: readonly object[]): void {
		writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
	}

	describe("native idle proof unit", () => {
		test("a native activity bump between the two reads rejects the snapshot; stable idle passes", async () => {
			const versions = [3, 4];
			const driver = {
				state: async (): Promise<OmpState> => ({
					sessionId: "s",
					idle: true,
					settled: true,
					queuedMessageCount: 0,
					messageCount: 1,
					idleVersion: versions.shift() ?? 4,
				}),
			};
			expect(await proveIdle(driver)).toMatchObject({ settled: false, reason: "late_activity" });

			const stable = {
				state: async (): Promise<OmpState> => ({
					sessionId: "s",
					idle: true,
					settled: true,
					queuedMessageCount: 0,
					messageCount: 1,
					idleVersion: 7,
				}),
			};
			expect(await proveIdle(stable)).toMatchObject({ settled: true });
		});

		test("a different prompt's failed run is not proof for this row", () => {
			const user = (id: string, text: string): OmpEntry => ({
				id,
				type: "message",
				message: { role: "user", content: [{ type: "text", text }] },
			});
			const failed = (id: string): OmpEntry => ({
				id,
				type: "message",
				message: { role: "assistant", content: [], stopReason: "error" },
			});
			expect(proveToolFreeFailure([user("u1", "다른 요청"), failed("a1")], "run")).toBeUndefined();
			expect(proveToolFreeFailure([user("u1", "run"), failed("a1")], "run")).toBeDefined();
		});
	});

	describe("stall hold fence and detached settlement", () => {
		const ORIGIN = "discord/dm/200000000000000109";
		const SESSIONS = "sessions";
		let dir: string;
		let clock: FakeClock;
		let store: Store;
		let router: OriginRouter;
		let drivers: FenceDriver[];
		let lines: string[];
		let held: boolean;
		let driverOptions: FakeOmpDriverOptions;
		let msgSeq = 0;
		const waiters = new Set<() => void>();

		const notify = (): void => {
			for (const wake of waiters) wake();
		};

		function until(predicate: () => boolean): Promise<void> {
			if (predicate()) return Promise.resolve();
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const check = (): void => {
				if (!predicate()) return;
				clearTimeout(timer);
				waiters.delete(check);
				resolve();
			};
			// sleep-ok: bounded 2s failure timeout for the event-driven waiter
			const timer = setTimeout(() => {
				waiters.delete(check);
				reject(new Error(`timed out waiting for condition; last log: ${lines.slice(-6).join(" | ")}`));
			}, 2_000);
			waiters.add(check);
			return promise;
		}

		function msg(text: string): InboundRecord {
			const id = `g${++msgSeq}`;
			return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id };
		}

		beforeEach(() => {
			dir = tempDir("jabbu-hold-fence-");
			clock = new FakeClock();
			store = openBotStore(join(dir, "jabbu.db"), clock);
			drivers = [];
			lines = [];
			held = false;
			driverOptions = {};
			const sessions = new FakeSessionStore();
			router = new OriginRouter({
				timezone: "Asia/Seoul",
				store,
				clock,
				sessionsRoot: join(dir, SESSIONS),
				log: createLogger({
					sink: (line) => {
						lines.push(line);
						notify();
					},
					clock,
					redact,
				}),
				statusProvider: () => "status",
				isHeld: () => held,
				driverFactory: (_origin, sessionDir) => {
					const driver = new FenceDriver({ ...driverOptions, sessionDir, store: sessions, holdTurns: true });
					drivers.push(driver);
					return driver;
				},
			});
		});

		afterEach(async () => {
			await router.close();
			store.close();
		});

		test("pauseTurn stops a child that a goal keeps busy, so the hold is settled", async () => {
			await router.route(msg("긴 작업"));
			await until(() => lines.some((line) => line.includes("event=turn_start")));
			const driver = drivers[0];
			if (!driver) throw new Error("no driver");

			driver.bumpDuringRead = true;
			await expect(router.mailbox(ORIGIN).pauseTurn()).resolves.toEqual({ busy: false, settled: true });
			expect(driver.stopped).toBe(true);
		});

		test("owner stop stops the child whose driver has no queue-clearing abort", async () => {
			await router.route(msg("긴 작업"));
			await until(() => lines.some((line) => line.includes("event=turn_start")));
			const driver = drivers[0];
			if (!driver) throw new Error("no driver");
			Object.defineProperty(driver, "abortAndClearQueue", { value: undefined });

			await router.route(msg("!stop"));
			expect(driver.calls).toContain("abort");
			expect(driver.stopped).toBe(true);
		});

		/** An `uncertain` row whose session journal proves it failed before any tool ran. */
		function seedProvenUncertain(): void {
			store.ensureOrigin(ORIGIN, sessionDirFor(join(dir, SESSIONS), ORIGIN, 1));
			const origin = store.getOrigin(ORIGIN);
			if (!origin) throw new Error("no origin");
			mkdirSync(origin.sessionDir, { recursive: true });
			const thread = threadRefOf(OWNER_DM, TOP_LEVEL_TS);
			writeJsonl(join(origin.sessionDir, "session.jsonl"), [
				{ id: "s1", type: "session" },
				{ id: "e2", type: "model_change" },
				{ id: "u1", type: "message", message: { role: "user", content: [{ type: "text", text: "배포 상태 확인" }] } },
				{
					id: "a1",
					type: "message",
					message: { role: "assistant", content: [], stopReason: "error", errorMessage: "429 usage limit exhausted" },
				},
			]);
			store.recordInbound({
				originKey: ORIGIN,
				platformMessageId: "unc-1",
				textRef: "배포 상태 확인",
				threadRef: thread,
			});
			store.markUncertain("unc-1", "send_interrupted");
		}

		/** A turn ended in a held conversation while the child still runs a detached job: the journal proof is not enough yet. */
		async function endTurnWithWorkLeft(): Promise<FenceDriver> {
			seedProvenUncertain();
			await router.route(msg("긴 작업"));
			await until(() => lines.some((line) => line.includes("event=turn_start")));
			const driver = drivers[0];
			if (!driver) throw new Error("no driver");
			held = true;
			driver.settledOverride = false;
			driver.release();
			await until(() => lines.some((line) => line.includes("event=tool_free_sweep_fenced")));
			expect(store.getInbound("unc-1")?.state).toBe("uncertain");
			return driver;
		}

		for (const [what, stop] of [
			["!stop", () => router.route(msg("!stop"))],
			["a pause", () => router.mailbox(ORIGIN).pauseTurn()],
		] as const) {
			test(`${what} with no turn closes the uncertain row the stopped child was holding open`, async () => {
				const driver = await endTurnWithWorkLeft();
				await stop();
				expect(driver.stopped).toBe(true);
				expect(store.getInbound("unc-1")?.state).toBe("discarded");
			});
		}

		test("a late session_settled wakes the queue and closes an uncertain row only with stable idle", async () => {
			const driver = await endTurnWithWorkLeft();

			// A message recorded while held waits; the detached job's settlement is the native evidence that wakes it.
			await router.route(msg("다음 일"));
			expect(driver.calls.some((call) => call === "prompt:다음 일")).toBe(false);
			driver.settledOverride = undefined;
			held = false;
			driver.emitEvent({ type: "session_settled" });

			await until(() => store.getInbound("unc-1")?.state === "discarded");
			await until(() => driver.calls.some((call) => call.startsWith("prompt:") && call.includes("다음 일")));
			expect(lines.some((line) => line.includes("event=tool_free_failure_closed"))).toBe(true);
			expect(driver.calls.some((call) => call.includes("배포 상태 확인"))).toBe(false);
		});
	});
});
