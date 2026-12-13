// 스톨·정지로 보류된 대화에 늦게 도착한 OMP 활동이 idle 스냅샷을 낡게 만드는지, 그 뒤 분리된 잡이 정산될 때
// 큐가 깨어나고 불확실 행은 네이티브 증거(idle 두 번 읽기 + 마지막 런 저널 증명)로만 닫히는지 확인한다.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { proveIdle } from "../src/core/native-idle";
import { TOP_LEVEL_TS, threadRefOf } from "../src/core/normalize";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { proveToolFreeFailure } from "../src/core/tool-free-recovery";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import type { OmpEntry, OmpState } from "../src/omp/driver";
import type { FakeOmpDriverOptions } from "../src/omp/fake-driver";
import { FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { OWNER_DM } from "./helpers/bot-home";
import { FakeClock } from "./helpers/fake-clock";
import { ListeningDriver } from "./helpers/listening-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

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
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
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

	test("pauseTurn does not claim a settled hold when a goal arrives during the idle readback", async () => {
		await router.route(msg("긴 작업"));
		await until(() => lines.some((line) => line.includes("event=turn_start")));
		const driver = drivers[0];
		if (!driver) throw new Error("no driver");

		driver.bumpDuringRead = true;
		await expect(router.mailbox(ORIGIN).pauseTurn()).resolves.toEqual({ busy: false, settled: false });
		await until(() => lines.some((line) => line.includes("event=pause_idle_unproven")));
		expect(
			lines.some((line) => line.includes("event=pause_idle_unproven") && line.includes("reason=late_activity")),
		).toBe(true);

		driver.bumpDuringRead = false;
		await expect(router.mailbox(ORIGIN).pauseTurn()).resolves.toEqual({ busy: false, settled: true });
	});

	test("owner stop stops the child when native activity lands during the idle readback", async () => {
		await router.route(msg("긴 작업"));
		await until(() => lines.some((line) => line.includes("event=turn_start")));
		const driver = drivers[0];
		if (!driver) throw new Error("no driver");
		// Mask the fake's abort-and-clear path (a driver without it takes the state check) so `abortForStop` reads state.
		Object.defineProperty(driver, "abortAndClearQueue", { value: undefined });
		driver.bumpDuringRead = true;

		await router.route(msg("!stop"));
		await until(() => driver.stopped);
		expect(lines.some((line) => line.includes("event=owner_stop_idle_unproven"))).toBe(true);
	});

	test("a late session_settled wakes the queue and closes an uncertain row only with stable idle", async () => {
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

		await router.route(msg("긴 작업"));
		await until(() => lines.some((line) => line.includes("event=turn_start")));
		const driver = drivers[0];
		if (!driver) throw new Error("no driver");

		// The child still runs a detached job when the turn is held: the journal proof is not enough yet.
		held = true;
		driver.settledOverride = false;
		await router.mailbox(ORIGIN).pauseTurn();
		await until(() => lines.some((line) => line.includes("event=tool_free_sweep_fenced")));
		expect(store.getInbound("unc-1")?.state).toBe("uncertain");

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
