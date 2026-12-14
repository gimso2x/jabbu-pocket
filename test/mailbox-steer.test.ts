import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runningStatusText } from "../src/channel/text";
import { OriginMailbox, type TurnProgress } from "../src/core/mailbox";
import { OWNER_STOPPED_TEXT } from "../src/core/mailbox-notices";
import { sentAfterOf } from "../src/core/mailbox-stop";
import { MAX_STEERS } from "../src/core/mailbox-types";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import type { OmpEvent, OmpFinal } from "../src/omp/driver";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { injectTargetLine } from "../src/safety/inject-target";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("mailbox-steer-cap", () => {
	const tempDir = useTempDirs();

	const ORIGIN = "discord/dm/200000000000000021";
	const PEER = "100000000000000077";

	let dir: string;
	let clock: FakeClock;
	let store: Store;
	let opened: FakeOmpDriver[];
	let logLines: string[];
	let progress: TurnProgress[];
	let open: number;
	let answers: string[];
	let counter = 0;

	function msg(text: string): InboundRecord {
		const id = `cap${++counter}`;
		return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id };
	}

	function makeMailbox(): OriginMailbox {
		return new OriginMailbox({
			timezone: "Asia/Seoul",
			originKey: ORIGIN,
			store,
			clock,
			log: createLogger({ sink: (line) => logLines.push(line), clock, redact }),
			statusProvider: () => "status: ok",
			sessionDirFor: (key, epoch) => sessionDirFor(join(dir, "sessions"), key, epoch),
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ holdTurns: true, sessionDir, store: new FakeSessionStore() });
				opened.push(driver);
				return driver;
			},
			onProgress: (info) => progress.push(info.progress),
			dialogs: {
				open: () => open,
				answer: async (_origin, text) => {
					if (open !== 1) return false;
					open = 0;
					answers.push(text);
					return true;
				},
				ambiguous: () => undefined,
			},
		});
	}

	/** A steer's driver call: the text under the Discord target line. */
	const steerCall = (text: string): string => `steer:${injectTargetLine(ORIGIN, text)}\n\n[현재 요청]\n${text}`;
	const steersOf = (driver: FakeOmpDriver): string[] => driver.calls.filter((c) => c.startsWith("steer:"));
	const promptsOf = (driver: FakeOmpDriver): string[] => driver.calls.filter((c) => c.startsWith("prompt:"));

	async function untilFinal(mailbox: OriginMailbox, driver: FakeOmpDriver): Promise<void> {
		const seen = new Promise<void>((resolve) => {
			const off = driver.onFinal(() => {
				off();
				resolve();
			});
		});
		driver.release();
		await seen;
		await mailbox.sweepIdle();
	}

	const toolStart = (id: string | undefined, command: string): OmpEvent => ({
		type: "tool_execution_start",
		...(id === undefined ? {} : { toolCallId: id }),
		toolName: "bash",
		args: { command },
	});
	const toolEnd = (id: string | undefined, command: string, isError = false): OmpEvent => ({
		type: "tool_execution_end",
		...(id === undefined ? {} : { toolCallId: id }),
		toolName: "bash",
		result: { content: [{ type: "text", text: `out ${command}` }] },
		isError,
	});

	beforeEach(() => {
		dir = tempDir("jabbu-steer-cap-");
		clock = new FakeClock();
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		opened = [];
		logLines = [];
		progress = [];
		open = 0;
		answers = [];
	});

	afterEach(() => {
		store.close();
	});

	describe("mailbox: steer cap", () => {
		test("six owner messages in a running turn: four are steered, the rest stay pending and run in the next turn", async () => {
			const mailbox = makeMailbox();
			try {
				await mailbox.enqueue(msg("lead"));
				const driver = opened[0] as FakeOmpDriver;
				const rows = Array.from({ length: 6 }, (_, i) => msg(`m${i + 1}`));
				for (const row of rows) await mailbox.enqueue(row);
				expect(steersOf(driver)).toEqual(["m1", "m2", "m3", "m4"].map(steerCall));
				expect(store.getInbound((rows[4] as InboundRecord).platformMessageId)?.state).toBe("pending");
				expect(store.getInbound((rows[5] as InboundRecord).platformMessageId)?.state).toBe("pending");
				expect(logLines.filter((line) => line.includes("steer_capped"))).not.toHaveLength(0);
				expect(progress.at(-1)).toMatchObject({ steers: MAX_STEERS, steerCapped: true });
				expect(runningStatusText(false, 0, progress.at(-1))).toContain("이후 메시지는 이 작업 뒤에 이어서 처리");

				// The turn ends: m5 opens the next turn and m6 is steered into it.
				await untilFinal(mailbox, driver);
				expect(promptsOf(driver).map((c) => c.includes("m5"))).toEqual([false, true]);
				expect(steersOf(driver).slice(4)).toEqual([steerCall("m6")]);
				const second = store.getInbound((rows[4] as InboundRecord).platformMessageId);
				expect(store.getInbound((rows[5] as InboundRecord).platformMessageId)).toMatchObject({
					state: "dispatched",
					opRef: second?.opRef ?? "missing",
				});
			} finally {
				await mailbox.close();
			}
		});

		test("loop-correction steers and peer rows do not use up the cap", async () => {
			const mailbox = makeMailbox();
			try {
				await mailbox.enqueue(msg("lead"));
				const driver = opened[0] as FakeOmpDriver;
				store.recordInbound({
					originKey: ORIGIN,
					platformMessageId: "peer-cap",
					textRef: "peer",
					threadRef: "peer-cap",
					peerUserId: PEER,
				});
				for (const command of ["a", "b", "c"]) {
					for (let i = 0; i < 3; i++) {
						driver.emitTestEvent(toolStart(`${command}${i}`, command));
						driver.emitTestEvent(toolEnd(`${command}${i}`, command, true));
					}
				}
				for (let i = 1; i <= 5; i++) await mailbox.enqueue(msg(`o${i}`));
				await mailbox.resumePending();
				const owner = steersOf(driver).filter((c) => /\[현재 요청\]\no\d$/.test(c));
				expect(owner).toEqual(["o1", "o2", "o3", "o4"].map(steerCall));
				expect(steersOf(driver).filter((c) => c.includes("jabbu"))).toHaveLength(3);
				expect(store.getInbound("peer-cap")?.state).toBe("pending");
			} finally {
				await mailbox.close();
			}
		});

		test("!stop runs at once while a capped row waits", async () => {
			const mailbox = makeMailbox();
			try {
				await mailbox.enqueue(msg("lead"));
				const driver = opened[0] as FakeOmpDriver;
				for (let i = 1; i <= 5; i++) await mailbox.enqueue(msg(`m${i}`));
				const waiting = store.listInbound({ originKey: ORIGIN, state: "pending" });
				expect(waiting).toHaveLength(1);
				// A command that reached the ledger but was left to the drain (attach in flight) still runs.
				store.recordInbound({
					originKey: ORIGIN,
					platformMessageId: "stop-cap",
					textRef: "!stop",
					threadRef: "stop-cap",
				});
				await mailbox.resumePending();
				expect(driver.calls.filter((c) => c.startsWith("abort"))).toEqual(["abortAndClearQueue"]);
				expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([
					`${OWNER_STOPPED_TEXT} 대기 1개를 취소했습니다.`,
				]);
			} finally {
				await mailbox.close();
			}
		});

		test("a held-back row never answers a card opened later; a message after the card does", async () => {
			const mailbox = makeMailbox();
			try {
				await mailbox.enqueue(msg("lead"));
				const driver = opened[0] as FakeOmpDriver;
				for (let i = 1; i <= 5; i++) await mailbox.enqueue(msg(`m${i}`));
				expect(steersOf(driver)).toHaveLength(4);
				open = 1;
				await mailbox.enqueue(msg("그걸로 해"));
				expect(answers).toEqual(["그걸로 해"]);
				expect(store.listInbound({ originKey: ORIGIN, state: "pending" }).map((row) => row.textRef)).toEqual(["m5"]);
			} finally {
				await mailbox.close();
			}
		});
	});

	describe("mailbox: tool states", () => {
		test("start is running, end settles ok or error with the time; end without id or for a pushed-out entry is ignored", async () => {
			const mailbox = makeMailbox();
			try {
				await mailbox.enqueue(msg("lead"));
				const driver = opened[0] as FakeOmpDriver;
				driver.emitTestEvent(toolStart("t1", "ls"));
				expect(progress.at(-1)?.recentTools.map((t) => t.state)).toEqual(["running"]);
				clock.advance(2000);
				driver.emitTestEvent(toolEnd("t1", "ls"));
				expect(progress.at(-1)?.recentTools[0]).toMatchObject({ state: "ok", callId: "t1" });
				expect(
					(progress.at(-1)?.recentTools[0]?.endedAt ?? 0) - (progress.at(-1)?.recentTools[0]?.startedAt ?? 0),
				).toBe(2000);
				driver.emitTestEvent(toolStart("t2", "false"));
				driver.emitTestEvent(toolEnd("t2", "false", true));
				expect(progress.at(-1)?.recentTools[1]?.state).toBe("error");

				const reports = progress.length;
				driver.emitTestEvent(toolEnd(undefined, "ls"));
				for (const id of ["t3", "t4", "t5"]) driver.emitTestEvent(toolStart(id, id));
				const afterStarts = progress.length;
				expect(afterStarts).toBe(reports + 3);
				driver.emitTestEvent(toolEnd("t1", "ls")); // t1 is out of the last three
				expect(progress.length).toBe(afterStarts);
				expect(progress.at(-1)?.recentTools.map((t) => t.callId)).toEqual(["t3", "t4", "t5"]);
			} finally {
				await mailbox.close();
			}
		});
	});
});

describe("mailbox-steer-note", () => {
	const tempDir = useTempDirs();

	const ORIGIN = "discord/dm/200000000000000031";

	/**
	 * The agy-print driver's abort shape: no `abortAndClearQueue`, one `aborted` final whose error names the steers
	 * still sitting in the driver's queue ("cancelled (steer N건 미전달)"), and the queue is gone right after.
	 */
	class QueuedAbortDriver extends FakeOmpDriver {
		steersQueued = 0;
		lastOpRef: string | undefined;
		readonly emitted: OmpFinal[] = [];
		readonly #finals = new Set<(final: OmpFinal) => void>();
		override onFinal(listener: (final: OmpFinal) => void): () => void {
			this.#finals.add(listener);
			const off = super.onFinal(listener);
			return () => {
				this.#finals.delete(listener);
				off();
			};
		}
		override async prompt(text: string): Promise<string> {
			this.lastOpRef = await super.prompt(text);
			this.steersQueued = 0;
			return this.lastOpRef;
		}
		override async steer(text: string): Promise<void> {
			await super.steer(text);
			this.steersQueued += 1;
		}
		override async state(): Promise<Awaited<ReturnType<FakeOmpDriver["state"]>>> {
			return { ...(await super.state()), queuedMessageCount: this.steersQueued };
		}
		#emit(final: OmpFinal): void {
			this.emitted.push(final);
			for (const listener of [...this.#finals]) listener(final);
		}
		override async abort(): Promise<void> {
			this.calls.push("abort");
			const queued = this.steersQueued;
			this.steersQueued = 0;
			const error = queued === 0 ? "cancelled" : `cancelled (steer ${queued}건 미전달)`;
			this.#emit({
				opRef: this.lastOpRef ?? "",
				status: "aborted",
				text: "",
				error,
				...(queued === 0 ? {} : { droppedSteers: queued }),
			});
		}
		/** A provider-side failure (a 429): the turn ends `error` with the undelivered-steer note appended. */
		failTurn(error: string): void {
			this.#emit({ opRef: this.lastOpRef ?? "", status: "error", text: "", error });
		}
	}

	let dir: string;
	let clock: FakeClock;
	let store: Store;
	let router: OriginRouter;
	let drivers: QueuedAbortDriver[];
	let logLines: string[];
	let counter = 0;

	function msg(text: string): InboundRecord {
		const id = `m${++counter}`;
		return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id };
	}

	beforeEach(() => {
		dir = tempDir("jabbu-steer-note-");
		clock = new FakeClock();
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		drivers = [];
		logLines = [];
		router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: (line) => logLines.push(line), clock, redact }),
			statusProvider: () => "status: ok",
			restartProvider: async () => "🔄 재시작을 접수했습니다(apply-x).",
			onEscalate: () => {},
			onCacheMiss: () => {},
			onColdCache: () => {},
			driverFactory: (_origin, sessionDir) => {
				const driver = new QueuedAbortDriver({ holdTurns: true, sessionDir, store: new FakeSessionStore() });
				// agy-print has no abort_and_restore_queue RPC: the mailbox falls back to abort() + state().
				(driver as unknown as { abortAndClearQueue?: unknown }).abortAndClearQueue = undefined;
				drivers.push(driver);
				return driver;
			},
		});
	});

	afterEach(async () => {
		await router.close();
		store.close();
	});

	describe("mailbox: owner visibility of the undelivered-steer note", () => {
		test("a 429 failure notice carries the note to the thread, exactly once", async () => {
			const mailbox = router.mailbox(ORIGIN);
			const lead = msg("긴 작업");
			const steer = msg("보충 지시");
			await router.route(lead);
			await router.route(steer);
			const driver = drivers[0] as QueuedAbortDriver;
			expect(driver.calls).toContain(`steer:${injectTargetLine(ORIGIN, "보충 지시")}\n\n[현재 요청]\n보충 지시`);
			expect(store.getInbound(steer.platformMessageId)?.state).toBe("dispatched");
			driver.failTurn("agy rate limited (429): 쿼터 초과 (steer 1건 미전달)");
			await mailbox.sweepIdle();
			const deliveries = store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body);
			// One failure notice on the turn's thread; the steered row gets only the merge pointer quoting it.
			expect(deliveries.filter((body) => body.startsWith("[turn failed]"))).toEqual([
				"[turn failed] agy rate limited (429): 쿼터 초과 (steer 1건 미전달) — 공급자 한도입니다. 여유가 회복된 뒤 다시 보내거나 `/model-jabbu`로 모델을 바꾸세요",
			]);
			expect(deliveries[1]).toStartWith("↪ 이 요청은 진행 중이던 작업에 합쳐져서");
			expect(deliveries[1]).toContain("(steer 1건 미전달)");
			expect(store.getInbound(lead.platformMessageId)?.state).toBe("failed_notified");
			expect(store.getInbound(steer.platformMessageId)?.state).toBe("failed_notified");
			await mailbox.sweepIdle();
			expect(store.listDeliveries({ originKey: ORIGIN })).toHaveLength(2); // no duplicate notice
		});

		test("owner !stop counts the still-queued steer in its answer, apart from the waiting rows, with no failure notice", async () => {
			const mailbox = router.mailbox(ORIGIN);
			const lead = msg("긴 작업");
			const steer = msg("보충 지시");
			const follow = msg("!followup 끝나고 할 일");
			await router.route(lead);
			await router.route(steer);
			await router.route(follow);
			const driver = drivers[0] as QueuedAbortDriver;
			expect(store.getInbound(steer.platformMessageId)?.state).toBe("dispatched"); // accepted as a steer
			expect(store.getInbound(follow.platformMessageId)?.state).toBe("pending"); // a followup is never steered
			await router.route(msg("!stop"));
			await mailbox.sweepIdle(); // runs the driver's abort final queued behind the stop
			// The driver did report the undelivered steer…
			expect(driver.emitted).toEqual([
				{
					opRef: driver.lastOpRef ?? "",
					status: "aborted",
					text: "",
					error: "cancelled (steer 1건 미전달)",
					droppedSteers: 1,
				},
			]);
			// …and the mailbox still settles the turn with its own owner-stop final (the driver's final is ignored)…
			expect(logLines.some((line) => line.includes("final_ignored"))).toBe(true);
			// …but its stop answer now counts the undelivered steer too, apart from the waiting rows.
			expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([
				`${OWNER_STOPPED_TEXT} 대기 1개를 취소했습니다. 아직 모델에 전달되지 않은 끼워넣기 1건도 취소했습니다.`,
			]);
			expect(store.getInbound(steer.platformMessageId)?.state).toBe("discarded");
		});

		test("a driver with abortAndClearQueue (real omp shape): the plain stop answer, no steer count", async () => {
			const mailbox = router.mailbox(ORIGIN);
			await router.route(msg("긴 작업"));
			await router.route(msg("보충 지시"));
			const driver = drivers[0] as QueuedAbortDriver;
			driver.abortAndClearQueue = FakeOmpDriver.prototype.abortAndClearQueue.bind(driver);
			await router.route(msg("!stop"));
			await mailbox.sweepIdle();
			expect(driver.calls).toContain("abortAndClearQueue");
			expect(driver.calls).not.toContain("abort");
			expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([OWNER_STOPPED_TEXT]);
		});

		test("owner !stop with nothing queued: a bare cancelled, no note anywhere", async () => {
			const mailbox = router.mailbox(ORIGIN);
			await router.route(msg("긴 작업"));
			const driver = drivers[0] as QueuedAbortDriver;
			await router.route(msg("!stop"));
			await mailbox.sweepIdle();
			expect(driver.emitted).toEqual([
				{ opRef: driver.lastOpRef ?? "", status: "aborted", text: "", error: "cancelled" },
			]);
			expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([OWNER_STOPPED_TEXT]);
		});
	});
});

describe("mailbox-stop", () => {
	// `sentAfterOf`의 단위 테스트(r68 F3): 같은 밀리초에 온 두 메시지는 잘린 ms로는
	// 동등해 보이지만 스노우플레이크 하위 비트가 순서를 가른다.

	/** `<channel>:<snowflake>` 형태의 id. 하위 22비트만 다른 두 스노우플레이크는 같은 ms다. */
	const id = (flake: bigint): string => `300000000000000001:${flake}`;
	const STOP_FLAKE = 1190000000000000000n;
	const STOP_MS = Number((STOP_FLAKE >> 22n) + 1_420_070_400_000n);

	describe("sentAfterOf", () => {
		test("같은 ms라도 스노우플레이크가 더 크면 stop 이후로 본다 (r68 F3)", () => {
			const sentAt = (): number | undefined => STOP_MS;
			const afterStop = sentAfterOf(sentAt, id(STOP_FLAKE));
			expect(afterStop(id(STOP_FLAKE + 1n))).toBe(true);
			expect(afterStop(id(STOP_FLAKE))).toBe(false);
			expect(afterStop(id(STOP_FLAKE - 1n))).toBe(false);
		});

		test("ms가 다르면 기존처럼 ms로 비교한다", () => {
			const sentAt = (pid: string): number | undefined =>
				pid === id(STOP_FLAKE) ? STOP_MS : pid === id(STOP_FLAKE + 1n) ? STOP_MS + 1 : STOP_MS - 1;
			const afterStop = sentAfterOf(sentAt, id(STOP_FLAKE));
			expect(afterStop(id(STOP_FLAKE + 1n))).toBe(true);
			expect(afterStop(id(STOP_FLAKE - 1n))).toBe(false);
		});

		test("편집된 행(#edit:)은 스노우플레이크가 아니라 편집 시각(ms)으로 비교한다", () => {
			const edited = `${id(STOP_FLAKE + 1n)}#edit:2026-12-08T00:00:00.000Z`;
			const sentAt = (pid: string): number | undefined =>
				pid === id(STOP_FLAKE) ? STOP_MS : pid === edited ? STOP_MS + 5000 : undefined;
			const afterStop = sentAfterOf(sentAt, id(STOP_FLAKE));
			expect(afterStop(edited)).toBe(true);
			const editedBefore = `${id(STOP_FLAKE + 1n)}#edit:2026-12-07T00:00:00.000Z`;
			const sentAtBefore = (pid: string): number | undefined =>
				pid === id(STOP_FLAKE) ? STOP_MS : pid === editedBefore ? STOP_MS - 5000 : undefined;
			expect(sentAfterOf(sentAtBefore, id(STOP_FLAKE))(editedBefore)).toBe(false);
		});

		test("Discord id가 아닌 쪽은 ms 비교로 떨어진다", () => {
			const sentAt = (pid: string): number | undefined => (pid === "m1" ? STOP_MS + 1 : STOP_MS);
			const afterStop = sentAfterOf(sentAt, id(STOP_FLAKE));
			expect(afterStop("m1")).toBe(true);
			expect(afterStop("m2")).toBe(false);
		});

		test("stop 시각을 모르면 어느 쪽도 이후가 아니다", () => {
			const afterStop = sentAfterOf(undefined, id(STOP_FLAKE));
			expect(afterStop(id(STOP_FLAKE + 1n))).toBe(true);
			const unknownStop = sentAfterOf(() => undefined, id(STOP_FLAKE));
			expect(unknownStop(id(STOP_FLAKE + 1n))).toBe(true);
			const noFlake = sentAfterOf(() => undefined, "m1");
			expect(noFlake("m2")).toBe(false);
		});
	});

	const DM = "200000000000000001";

	describe("sentAfterOf (r63 approval F1+F2+F4)", () => {
		const sentAt = (times: Record<string, number>) => (id: string) => times[id];
		const createdAt = (times: Record<string, number>) => (id: string) => times[id];

		test("a live-only row (web, lane steer, slash) falls back to its ingest time", () => {
			const stop = `${DM}:100000000000000001`;
			const after = sentAfterOf(sentAt({ [stop]: 100 }), stop, createdAt({}));
			for (const id of ["w_0123456789abcdef:1", "lane:work:steer:1", "slash:300000000000000001:abcdef"]) {
				expect(after(id)).toBe(false); // no ingest time recorded: unknown stays unknown
				const withIngest = sentAfterOf(sentAt({ [stop]: 100 }), stop, createdAt({ [id]: 200 }));
				expect(withIngest(id)).toBe(true); // ingested after the stop was sent: the stop is stale for it
				const before = sentAfterOf(sentAt({ [stop]: 100 }), stop, createdAt({ [id]: 50 }));
				expect(before(id)).toBe(false); // ingested before the stop was sent: the stop applies
			}
		});

		test("the stop's own time never falls back to ingest time (#1412 guard)", () => {
			// A web !stop arrived at 500, after the root was sent at 200 — but its send time is unknown, so the stop
			// applies. Falling back to the stop's arrival time would make it look fresh only when the root is older.
			const webStop = "w_0123456789abcdef:2";
			const root = `${DM}:100000000000000002`;
			const after = sentAfterOf(sentAt({ [root]: 600 }), webStop, createdAt({ [webStop]: 500 }));
			expect(after(root)).toBe(false);
			// The mirror: a root sent at 200, a web stop that arrived at 500 — still applies, for the same reason.
			const afterEarly = sentAfterOf(sentAt({ [root]: 200 }), webStop, createdAt({ [webStop]: 500 }));
			expect(afterEarly(root)).toBe(false);
		});

		test("a Discord-derived id without a send time never falls back", () => {
			const stop = `${DM}:100000000000000001`;
			// A `cut-` row is ordered by its original snowflake (r68 F3), so the row kept from the fallback is the one before the stop.
			for (const id of [
				`cut-${DM}:100000000000000000`,
				`${DM}:100000000000000002#edit:bad-time`,
				`${DM}:100000000000000002#handoff`,
			]) {
				const after = sentAfterOf(sentAt({ [stop]: 100 }), stop, createdAt({ [id]: 200 }));
				expect(after(id)).toBe(false);
			}
		});

		test("known send times behave as before: strictly later counts, equal or earlier does not", () => {
			const stop = `${DM}:100000000000000001`;
			const later = `${DM}:100000000000000002`;
			const after = sentAfterOf(sentAt({ [stop]: 100 }), stop);
			expect(sentAfterOf(sentAt({ [stop]: 100, [later]: 200 }), stop)(later)).toBe(true);
			// Main orders two plain Discord ids by snowflake, ms included (r68 F3): equal or earlier needs the ms path.
			const equal = `${later}#edit:2026-12-08T00:00:00.000Z`;
			const earlier = `${later}#edit:2026-12-07T00:00:00.000Z`;
			expect(sentAfterOf(sentAt({ [stop]: 100, [equal]: 100 }), stop)(equal)).toBe(false);
			expect(sentAfterOf(sentAt({ [stop]: 100, [earlier]: 50 }), stop)(earlier)).toBe(false);
			expect(after(`${later}#handoff`)).toBe(false); // no send time at all: unknown stays unknown
		});
	});
});
