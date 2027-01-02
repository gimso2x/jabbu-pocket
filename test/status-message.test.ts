import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import type { Daemon } from "../src/daemon/daemon";
import { startIpcServer } from "../src/daemon/ipc";
import { renderContextLine, renderStatusText, renderTodoLine, TODO_CURRENT_CHARS } from "../src/daemon/status-render";
import type {
	CreateMessageArgs,
	EditMessageArgs,
	MessageTarget,
	RateLimitInfo,
	ReactionArgs,
} from "../src/discord/transport";
import { createLogger } from "../src/log";
import type { OmpState } from "../src/omp/driver";
import { stateOf } from "../src/omp/rpc-helpers";
import { readStatusFromDb } from "../src/ops/status";
import { REDACTED, redact } from "../src/redact";
import { injectTargetLine } from "../src/safety/inject-target";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { discordBinding, makeHome, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";
import { ROOMY_STATFS, testDaemon } from "./helpers/disk";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { emptyStatus } from "./helpers/status-report";
import { turnPrompt } from "./helpers/turn-prompt";

describe("status-finish", () => {
	const ORIGIN = `discord/dm/${OWNER_DM}`;
	/** Discord appends a `_✅ hh:mm_` footer line to answers; the tests compare the text above it. */
	const firstLine = (text: string | undefined): string | undefined => text?.split("\n")[0];
	const clock = { now: () => Date.now() };

	/** Transport that lets a test await "the Discord state satisfies X" without polling or sleeping. */
	class SettlingTransport extends WaitingDiscordTransport {
		readonly #waiters = new Set<() => void>();

		#notify(): void {
			for (const waiter of [...this.#waiters]) waiter();
		}

		override async editMessage(args: EditMessageArgs): Promise<void> {
			await super.editMessage(args);
			this.#notify();
		}

		override async deleteMessage(args: MessageTarget): Promise<void> {
			await super.deleteMessage(args);
			this.#notify();
		}

		override async addReaction(args: ReactionArgs): Promise<RateLimitInfo | undefined> {
			this.#notify();
			return super.addReaction(args);
		}

		override async removeReaction(args: ReactionArgs): Promise<RateLimitInfo | undefined> {
			this.#notify();
			return super.removeReaction(args);
		}

		/** Status messages (`⏳` posts) neither deleted nor relabelled: their last text is still `⏳`. */
		stuckStatuses(): string[] {
			const stuck: string[] = [];
			for (const call of this.calls) {
				if (call.method !== "createMessage" || !call.content?.startsWith("⏳")) continue;
				if (this.deleted().includes(call.id)) continue;
				const updates = this.calls.filter((c) => c.method === "editMessage" && c.messageId === call.id);
				const last = updates.at(-1);
				if (last?.method !== "editMessage" || last.content?.startsWith("⏳")) stuck.push(call.id);
			}
			return stuck;
		}

		deleted(): string[] {
			return this.calls.flatMap((c) => (c.method === "deleteMessage" ? [c.messageId] : []));
		}

		/** The ids of the messages an edit starting with `prefix` went to. */
		editedTo(prefix: string): string[] {
			return this.calls.flatMap((c) =>
				c.method === "editMessage" && c.content?.startsWith(prefix) ? [c.messageId] : [],
			);
		}

		/** Messages that still carry our 👀. */
		eyesLeft(): string[] {
			const eyes = new Map<string, number>();
			for (const call of this.calls) {
				if ((call.method === "addReaction" || call.method === "removeReaction") && call.emoji === "👀") {
					eyes.set(call.messageId, (eyes.get(call.messageId) ?? 0) + (call.method === "addReaction" ? 1 : -1));
				}
			}
			return [...eyes].filter(([, n]) => n > 0).map(([id]) => id);
		}

		settled(extra: () => boolean, timeoutMs = 5_000): Promise<void> {
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const check = () => {
				if (!extra() || this.stuckStatuses().length > 0 || this.eyesLeft().length > 0) return;
				clearTimeout(timer);
				this.#waiters.delete(check);
				resolve();
			};
			// sleep-ok: upper bound of an event wait (rejects on timeout), not a fixed delay
			const timer = setTimeout(() => {
				this.#waiters.delete(check);
				reject(new Error(`not settled: stuck=${this.stuckStatuses().join(",")} eyes=${this.eyesLeft().join(",")}`));
			}, timeoutMs);
			this.#waiters.add(check);
			check();
			return promise;
		}
	}

	class SteerSignalDriver extends FakeOmpDriver {
		readonly steered = Promise.withResolvers<void>();
		readonly prompted = Promise.withResolvers<void>();
		override async prompt(text: string): Promise<string> {
			const opRef = await super.prompt(text);
			this.prompted.resolve();
			return opRef;
		}
		override async steer(text: string): Promise<void> {
			await super.steer(text);
			this.steered.resolve();
		}
	}

	let home: TestHome;
	let sessions: FakeSessionStore;
	let daemon: Daemon | undefined;
	let drivers: SteerSignalDriver[];

	beforeEach(() => {
		home = makeHome("jabbu-statusfinish-");
		sessions = new FakeSessionStore();
		drivers = [];
		daemon = undefined;
	});
	afterEach(async () => {
		await daemon?.stop();
		home.remove();
	});

	async function boot(
		transport: SettlingTransport,
		holdTurns: boolean,
		extra: Pick<FakeOmpDriverOptions, "script" | "messageEvents"> & { sweepMs?: number } = {},
	): Promise<Daemon> {
		const { sweepMs, ...driverExtra } = extra;
		const d = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			log: createLogger({ sink: () => undefined, clock, redact }),
			...(sweepMs === undefined ? {} : { sweepMs }),
			driverFactory: (_origin, sessionDir) => {
				const driver = new SteerSignalDriver({
					sessionDir,
					store: sessions,
					holdTurns,
					respond: (prompt, steers) => `ANSWER ${[prompt, ...steers].join("+")}`,
					...driverExtra,
				});
				drivers.push(driver);
				return driver;
			},
		});
		daemon = d;
		await d.start();
		return d;
	}

	describe("status messages are finished for every row of a turn and for commands", () => {
		test("a steered message's thread ends ✅ together with the lead message's thread", async () => {
			const transport = new SettlingTransport();
			const d = await boot(transport, true);
			await d.inject({ origin: ORIGIN, asOwner: true, text: "first" });
			await transport.waitForPosts((t) => t.startsWith("⏳"), 1);
			await d.inject({ origin: ORIGIN, asOwner: true, text: "second" });
			await transport.waitForPosts((t) => t.startsWith("⏳"), 2);
			const driver = drivers[0];
			if (!driver) throw new Error("driver not created");
			await driver.steered.promise;
			driver.release();
			await transport.waitForPosts((t) => t.startsWith("ANSWER"));
			await transport.settled(() => transport.deleted().length >= 1);
			// The lead thread holds the answer, so its status goes away; the steered thread's status ends as ✅.
			const [lead, steered] = transport.posts((t) => t.startsWith("⏳")).map((c) => c.id);
			expect(transport.deleted()).toEqual([lead ?? ""]);
			const finals = transport.editedTo("✅");
			expect(finals).toEqual([steered ?? ""]);
			expect(transport.stuckStatuses()).toEqual([]);
			expect(transport.eyesLeft()).toEqual([]);
			// Exactly one answer even though two threads were finished.
			expect(transport.posts((t) => t.startsWith("ANSWER"))).toHaveLength(1);
		});

		test("/status-jabbu and /new-jabbu leave no ⏳ message and no 👀 behind", async () => {
			const transport = new SettlingTransport();
			const d = await boot(transport, false);
			await d.inject({ origin: ORIGIN, asOwner: true, text: "/status-jabbu" });
			await d.inject({ origin: ORIGIN, asOwner: true, text: "/new-jabbu" });
			await transport.waitForPosts((t) => t.startsWith("🆕"));
			await transport.settled(() => transport.eyesLeft().length === 0);
			expect(transport.posts((t) => t.startsWith("⏳"))).toHaveLength(0);
			expect(transport.stuckStatuses()).toEqual([]);
			expect(transport.eyesLeft()).toEqual([]);
		});

		test("/new during a running turn also finishes the aborted and the steered threads", async () => {
			const transport = new SettlingTransport();
			const d = await boot(transport, true);
			await d.inject({ origin: ORIGIN, asOwner: true, text: "long job" });
			await transport.waitForPosts((t) => t.startsWith("⏳"), 1);
			await d.inject({ origin: ORIGIN, asOwner: true, text: "steer me" });
			await transport.waitForPosts((t) => t.startsWith("⏳"), 2);
			const driver = drivers[0];
			if (!driver) throw new Error("driver not created");
			await driver.steered.promise;
			await d.inject({ origin: ORIGIN, asOwner: true, text: "/new-jabbu" });
			await transport.waitForPosts((t) => t.startsWith("🆕"));
			await transport.settled(() => transport.calls.filter((c) => c.method === "editMessage").length >= 2);
			expect(transport.stuckStatuses()).toEqual([]);
			expect(transport.eyesLeft()).toEqual([]);
		});

		test("!queue drop finishes the dropped followup's ⏳ as 🚫 취소됨 and never prompts it", async () => {
			const transport = new SettlingTransport();
			const d = await boot(transport, true);
			await d.inject({ origin: ORIGIN, asOwner: true, text: "long job" });
			await transport.waitForPosts((t) => t.startsWith("⏳"), 1);
			await d.inject({ origin: ORIGIN, asOwner: true, text: "/followup-jabbu next job" });
			await transport.waitForPosts((t) => t.startsWith("⏳"), 2);
			await d.inject({ origin: ORIGIN, asOwner: true, text: "!queue drop 1" });
			await transport.waitForPosts((t) => t.startsWith("🚫"));
			const driver = drivers[0];
			if (!driver) throw new Error("driver not created");
			driver.release();
			await transport.waitForPosts((t) => t.startsWith("ANSWER"));
			await transport.settled(() => transport.deleted().length >= 1);
			expect(transport.editedTo("🚫 취소됨").length > 0).toBe(true);
			// The cancelled followup never reaches omp; the running turn answers normally.
			expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([`prompt:${turnPrompt(ORIGIN, "long job")}`]);
			expect(transport.posts((t) => t.startsWith("ANSWER")).map((c) => firstLine(c.content))).toEqual([
				`ANSWER ${injectTargetLine(ORIGIN, "long job")}`,
			]);
			expect(transport.stuckStatuses()).toEqual([]);
			expect(transport.eyesLeft()).toEqual([]);
		});

		test("!stop: its one answer finishes the stopped turn's and the waiting followup's ⏳ as 🚫 취소됨", async () => {
			const transport = new SettlingTransport();
			const d = await boot(transport, true);
			await d.inject({ origin: ORIGIN, asOwner: true, text: "long job" });
			await transport.waitForPosts((t) => t.startsWith("⏳"), 1);
			await d.inject({ origin: ORIGIN, asOwner: true, text: "/followup-jabbu next job" });
			await transport.waitForPosts((t) => t.startsWith("⏳"), 2);
			const statuses = transport.posts((t) => t.startsWith("⏳")).map((c) => c.id);
			await d.inject({ origin: ORIGIN, asOwner: true, text: "!stop" });
			await transport.waitForPosts((t) => t.startsWith("⏹"));
			const cancelled = () => transport.editedTo("🚫 취소됨");
			await transport.settled(() => statuses.every((ts) => cancelled().includes(ts)));
			const driver = drivers[0];
			if (!driver) throw new Error("driver not created");
			expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([`prompt:${turnPrompt(ORIGIN, "long job")}`]);
			expect(transport.posts((t) => t.startsWith("⏹")).map((c) => firstLine(c.content))).toEqual([
				"⏹ 멈췄습니다. 세션은 그대로라 이어서 말하면 됩니다. 대기 1개를 취소했습니다.",
			]);
			expect(transport.posts((t) => t.startsWith("ANSWER") || t.startsWith("[turn failed]"))).toEqual([]);
			expect(transport.stuckStatuses()).toEqual([]);
			expect(transport.eyesLeft()).toEqual([]);
		});
	});

	describe("interim deliveries go out while the turn runs", () => {
		test("an interim record wakes the delivery pump; the ⏳ status stays until the turn-end delivery", async () => {
			const transport = new SettlingTransport();
			// No periodic sweep within the test: only the nudge after recording can post the interim texts.
			const d = await boot(transport, true, {
				sweepMs: 3_600_000,
				messageEvents: true,
				script: () => [
					{ role: "assistant", text: "EARLY 분석 답", stopReason: "stop" },
					{ role: "developer", text: "<system-reminder>" },
					{
						role: "assistant",
						text: "NOTE 지도 생성 중, 브라우저는 절반만 됩니다.",
						stopReason: "toolUse",
						toolCalls: ["wait"],
					},
					{ role: "toolResult", text: "ok" },
					{ role: "assistant", text: "ANSWER 지도 완료", stopReason: "stop" },
				],
			});
			await d.inject({ origin: ORIGIN, asOwner: true, text: "wap 분석" });
			await transport.waitForPosts((t) => t.startsWith("NOTE"));
			expect(
				transport.posts((t) => t.startsWith("EARLY") || t.startsWith("NOTE")).map((c) => firstLine(c.content)),
			).toEqual(["EARLY 분석 답", "NOTE 지도 생성 중, 브라우저는 절반만 됩니다."]);
			// The turn still runs: its ⏳ message is neither deleted nor relabelled, and no answer went out yet.
			expect(transport.stuckStatuses()).toHaveLength(1);
			expect(transport.posts((t) => t.startsWith("ANSWER"))).toEqual([]);
			const driver = drivers[0];
			if (!driver) throw new Error("driver not created");
			driver.release();
			await transport.waitForPosts((t) => t.startsWith("ANSWER"));
			await transport.settled(() => transport.deleted().length >= 1);
			expect(transport.posts((t) => t.startsWith("ANSWER")).map((c) => firstLine(c.content))).toEqual([
				"ANSWER 지도 완료",
			]);
			expect(transport.stuckStatuses()).toEqual([]);
			expect(transport.eyesLeft()).toEqual([]);
		});
	});

	/** Every answer post fails like a dropped connection (ambiguous: it may have reached Discord). */
	class LosingTransport extends SettlingTransport {
		override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
			if (args.content?.startsWith("ANSWER")) throw new Error("socket hang up");
			return super.createMessage(args);
		}
	}

	describe("an answer that could not be sent", () => {
		test("an ambiguous send failure ends the ⏳ as ⚠️ 답을 보내지 못했습니다 and removes the 👀", async () => {
			const transport = new LosingTransport();
			const d = await boot(transport, true);
			await d.inject({ origin: ORIGIN, asOwner: true, text: "lost answer" });
			await transport.waitForPosts((t) => t.startsWith("⏳"), 1);
			const driver = drivers[0];
			if (!driver) throw new Error("driver not created");
			await driver.prompted.promise;
			driver.release();
			await transport.settled(() => transport.editedTo("⚠️ 답을 보내지 못했습니다").length > 0);
			expect(transport.posts((t) => t.startsWith("ANSWER"))).toEqual([]);
			expect(transport.stuckStatuses()).toEqual([]);
			expect(transport.eyesLeft()).toEqual([]);
		});
	});

	const CONFIG_DIGEST = "0123456789abcdef".repeat(4);
	const CONFIG_FIELDS = {
		configDigest: CONFIG_DIGEST,
		configError: "store closed",
		restartRequired: ["model", "ompConfigOverlay"],
	};
	test("the config line renders the digest prefix with its error and keys, and --json carries the three fields", async () => {
		const text = renderStatusText(emptyStatus(CONFIG_FIELDS));
		expect(text).toContain("설정 적용 0123456789ab · 리로드 오류 store closed · 재시작 필요 model,ompConfigOverlay");
		expect(text).not.toContain(CONFIG_DIGEST);
		expect(renderStatusText(emptyStatus())).not.toContain("설정 적용");
		const status = emptyStatus(CONFIG_FIELDS);
		const server = startIpcServer(join(home.dir, "jabbu.sock"), async () => ({ ok: true, status }));
		try {
			const run = await runMain(home.dir, ["status", "--json"]);
			const json = JSON.parse(run.stdout);
			expect({ code: run.code, digest: json.configDigest }).toEqual({ code: 0, digest: CONFIG_DIGEST });
			expect(json.configError).toBe("store closed");
			expect(json.restartRequired).toEqual(["model", "ompConfigOverlay"]);
		} finally {
			server.stop();
		}
	});

	describe("jabbu-pocket status: uncertain inbound", () => {
		test("the intake line counts uncertain rows as held, and an empty ledger reads uncertain=0", () => {
			let home: TestHome | undefined;
			try {
				home = makeHome("jabbu-status-uncertain-");
				const dbPath = join(home.dir, "jabbu.db");
				const store = openBotStore(dbPath, clock);
				try {
					expect(
						renderStatusText(readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul", {}, IDLE_HOST_LOAD, ROOMY_STATFS)),
					).toContain("uncertain=0");
					store.ensureOrigin(ORIGIN, "/s/o1");
					store.recordInbound({ originKey: ORIGIN, platformMessageId: "u1", textRef: "x" });
					store.recordInbound({ originKey: ORIGIN, platformMessageId: "u2", textRef: "y" });
					store.markUncertain("u1", "steer_threw");
					store.markUncertain("u2", "turn_ended_after_steer");
				} finally {
					store.close();
				}
				const report = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul", {}, IDLE_HOST_LOAD, ROOMY_STATFS);
				expect(report.inbound.uncertain).toBe(2);
				expect(renderStatusText(report)).toContain(
					"pending=0 dispatched=0 answered=0 failed=0 discarded=0 uncertain=2",
				);
			} finally {
				home?.remove();
			}
		});
	});
});

// AC-2 of the lane `omp-작업-세션-신호-중계`: the task list omp already reports in `get_state` (todoPhases) shows as
// one status line — finished/total, the running task cut to 80 chars, and no line for an empty list.
/** A `get_state` snapshot with a two-phase task list, as omp 19.4.11 sends it. */
const STATE = {
	sessionId: "s1",
	isStreaming: false,
	isCompacting: false,
	isSettled: true,
	queuedMessageCount: 0,
	messageCount: 4,
	model: { provider: "fake", id: "alpha" },
	contextUsage: { tokens: 120_000, contextWindow: 200_000, percent: 60 },
	todoPhases: [
		{
			name: "조사",
			tasks: [
				{ content: "레인 상태 읽기", status: "completed" },
				{ content: "테스트 고치기", status: "in_progress" },
			],
		},
		{ name: "구현", tasks: [{ content: "커밋하기", status: "pending" }] },
	],
};

/** That snapshot as the driver normalises it. */
const state = (extra: Partial<OmpState> = {}): OmpState => ({ ...stateOf(STATE), ...extra });

describe("stateOf todoPhases", () => {
	test("AC-2: counts finished tasks across phases and keeps the running task whole", () => {
		expect(stateOf(STATE).todos).toEqual({ done: 1, total: 3, current: "테스트 고치기" });
	});

	test("AC-2: a list with nothing running carries no current task; a list holding no task is absent", () => {
		const done = stateOf({ ...STATE, todoPhases: [{ name: "p", tasks: [{ content: "끝", status: "completed" }] }] });
		expect(done.todos).toEqual({ done: 1, total: 1 });
		expect(stateOf({ ...STATE, todoPhases: [] }).todos).toBeUndefined();
		expect(stateOf({ ...STATE, todoPhases: [{ name: "빈 단계", tasks: [] }] }).todos).toBeUndefined();
		expect(stateOf({ ...STATE, todoPhases: undefined }).todos).toBeUndefined();
	});

	test("AC-2: malformed phases and tasks are skipped, never counted", () => {
		const mixed = stateOf({
			...STATE,
			todoPhases: [null, 7, { tasks: "nope" }, { tasks: [{ content: 3 }, { content: "진짜", status: "in_progress" }] }],
		});
		expect(mixed.todos).toEqual({ done: 0, total: 1, current: "진짜" });
	});
});

describe("renderTodoLine", () => {
	test("AC-2: one line with finished/total, its percentage and the running task", () => {
		expect(renderTodoLine(state())).toBe("📋 할 일 1/3 (33%) · 현재 테스트 고치기");
	});

	test("AC-2: the running task is cut at 80 chars and masked", () => {
		const long = `${"가".repeat(120)} xoxb-TEST-0`;
		const line = renderTodoLine(state({ todos: { done: 0, total: 1, current: long } }));
		expect(TODO_CURRENT_CHARS).toBe(80);
		expect(line).toBe(`📋 할 일 0/1 (0%) · 현재 ${"가".repeat(80)}`);
	});

	test("keeps a whole emoji at the limit and drops it when it straddles the limit", () => {
		const prefix = "📋 할 일 0/1 (0%) · 현재 ";
		for (const n of [78, 79]) {
			const label = "가".repeat(n);
			const current = `${label}🙂 확인`;
			expect(renderTodoLine(state({ todos: { done: 0, total: 1, current } }))).toBe(
				`${prefix}${label}${n === 78 ? "🙂" : ""}`,
			);
		}
	});

	test("AC-2: nothing running reads unknown; an empty list adds no line at all", () => {
		expect(renderTodoLine(state({ todos: { done: 2, total: 2 } }))).toBe("📋 할 일 2/2 (100%) · 현재 unknown");
		expect(renderTodoLine(state({ todos: { done: 0, total: 0 } }))).toBe("");
		expect(renderTodoLine(state({ todos: undefined }))).toBe("");
		expect(renderTodoLine("idle")).toBe("");
		expect(renderTodoLine("unknown")).toBe("");
	});

	test("AC-2: the status context line carries the task line under it, and stays one line without tasks", () => {
		expect(renderContextLine(state())).toBe(
			"이 대화 컨텍스트: 120k / 200k (60%) · 모델 fake/alpha\n📋 할 일 1/3 (33%) · 현재 테스트 고치기",
		);
		expect(renderContextLine(state({ todos: undefined }))).toBe(
			"이 대화 컨텍스트: 120k / 200k (60%) · 모델 fake/alpha",
		);
		expect(renderContextLine("idle")).toBe("이 대화 컨텍스트: 세션 쉬는 중(다음 메시지 때 다시 읽음)");
	});

	test("AC-2: a masked task never leaks the secret the model put in it", () => {
		expect(renderContextLine(state({ todos: { done: 0, total: 1, current: "xoxb-TEST-0 확인" } }))).toBe(
			`이 대화 컨텍스트: 120k / 200k (60%) · 모델 fake/alpha\n📋 할 일 0/1 (0%) · 현재 ${REDACTED} 확인`,
		);
	});

	test("renderContextLine shows active goal and loop lines with redaction and keeps idle/plain unchanged", () => {
		expect(
			renderContextLine(
				state({
					todos: undefined,
					goal: { status: "active", mode: "exiting", objective: "xoxb-TEST-0 점검" },
					loop: {
						state: "running",
						limit: { kind: "iterations", initial: 5, remaining: 3 },
						condition: { command: "echo xoxb-TEST-0", until: true },
					},
				}),
			),
		).toBe(
			[
				"이 대화 컨텍스트: 120k / 200k (60%) · 모델 fake/alpha",
				`🎯 목표 active (종료 중) · ${REDACTED} 점검`,
				`🔁 루프 running · 남은 3/5회 · --until echo ${REDACTED}`,
			].join("\n"),
		);
		expect(
			renderContextLine(
				state({
					todos: undefined,
					loop: { state: "paused", limit: { kind: "duration", durationMs: 120_000, deadlineMs: 1_000_000 } },
				}),
			),
		).toBe("이 대화 컨텍스트: 120k / 200k (60%) · 모델 fake/alpha\n🔁 루프 paused · 기한 2분");
		expect(
			renderContextLine(
				state({
					todos: undefined,
					loop: { state: "waiting", limit: { kind: "duration", durationMs: 30_000, deadlineMs: 1_000_000 } },
				}),
			),
		).toBe("이 대화 컨텍스트: 120k / 200k (60%) · 모델 fake/alpha\n🔁 루프 waiting · 기한 30초");
	});

	test("renderContextLine shows reviewing advisors (redacted) and paused state, keeping plain/idle unchanged", () => {
		expect(
			renderContextLine(
				state({
					todos: undefined,
					reviewingAdvisors: ["security", "xoxb-TEST-0 검토"],
					paused: true,
				}),
			),
		).toBe(
			[
				"이 대화 컨텍스트: 120k / 200k (60%) · 모델 fake/alpha",
				`🔎 어드바이저 검토 중 · security, ${REDACTED} 검토`,
				"⏸️ 일시정지 중 (omp /pause)",
			].join("\n"),
		);
		expect(renderContextLine(state({ todos: undefined, reviewingAdvisors: [], paused: false }))).toBe(
			"이 대화 컨텍스트: 120k / 200k (60%) · 모델 fake/alpha",
		);
		expect(renderContextLine("idle")).toBe("이 대화 컨텍스트: 세션 쉬는 중(다음 메시지 때 다시 읽음)");
	});
});
