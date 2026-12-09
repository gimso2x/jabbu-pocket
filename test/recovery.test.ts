import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OriginMailbox } from "../src/core/mailbox";
import { isAutonomousRow } from "../src/core/mailbox-types";
import { openBotStore } from "../src/core/origin";
import { composeTurnPrompt } from "../src/core/types";
import {
	CONTINUE_NOTICE,
	CONTINUE_PROMPT,
	INTERRUPTED_NOTICE,
	RESTART_CUT_FILE,
	RESTART_CUT_MAX_AGE_MS,
	type RestartCutEntry,
	recoverDispatched,
	UNKNOWN_NOTICE,
	writeRestartCut,
} from "../src/daemon/recovery";
import type { ProcessRunner, RunProcessResult } from "../src/dispatch/omp";
import { laneOriginKey } from "../src/lanes/status";
import { buildClosedLaneQuestion } from "../src/lanes/trigger";
import { createLogger } from "../src/log";
import { AGY_LAST_ANSWER_FILE } from "../src/omp/agy-print-answer";
import { INTERIM_CLOSING } from "../src/omp/answers";
import { OmpDriverError, type OmpFinal, type OmpState } from "../src/omp/driver";
import { FakeOmpDriver, FakeSessionStore, type FakeTurnMessage } from "../src/omp/fake-driver";
import { laneUnitName } from "../src/omp/ssh-rpc-spawn";
import { redact } from "../src/redact";
import { peerTouchedTurnNotice } from "../src/safety/prompt";
import type { Store } from "../src/store/db";
import { WikiNotes } from "../src/wiki/notes";
import { git, makeRepo } from "./helpers/git-fixtures";

const ORIGIN = "discord/dm/200000000000000001";
const SESSION_DIR = "sess/e1";
/** The leaf of a fresh fake session (open seeds `e1`, `e2`): a cursor whose read succeeds with no stop-ended answer, i.e. a known-incomplete turn. Hand-rolled rows use it where production rows would carry the leaf `leafId()` returned at dispatch. */
const FRESH_LEAF = "e2";
const clock = { now: () => 1_000_000 };

let dir: string;
let store: Store;
let sessions: FakeSessionStore;
let logLines: string[];
let drivers: FakeOmpDriver[];
let repos: string[];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-recovery-"));
	store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
	store.ensureOrigin(ORIGIN, SESSION_DIR);
	sessions = new FakeSessionStore();
	logLines = [];
	drivers = [];
	repos = [];
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
	for (const repo of repos) rmSync(repo, { recursive: true, force: true });
});

const log = () => createLogger({ sink: (line) => logLines.push(line), clock, redact });

function factory(startError?: OmpDriverError) {
	return (_origin: string, sessionDir: string) => {
		const driver = new FakeOmpDriver({ sessionDir, store: sessions, ...(startError ? { startError } : {}) });
		drivers.push(driver);
		return driver;
	};
}

function nextFinal(driver: FakeOmpDriver): Promise<OmpFinal> {
	const { promise, resolve } = Promise.withResolvers<OmpFinal>();
	const off = driver.onFinal((final) => {
		off();
		resolve(final);
	});
	return promise;
}

/** Runs a turn in a "previous process" and records the inbound row the way the mailbox would have. */
async function dispatchedTurn(
	id: string,
	text: string,
	options: {
		finish: boolean;
		cursor?: (leaf: string | null) => string | null;
		script?: () => FakeTurnMessage[];
		/** What omp received instead of the row text (the mailbox puts recall/thread context in front). */
		prompt?: string;
		/** Records the row as injected (a bot-written report, not the owner's own text). */
		injected?: boolean;
	},
): Promise<{ opRef: string }> {
	const driver = new FakeOmpDriver({
		sessionDir: SESSION_DIR,
		store: sessions,
		holdTurns: !options.finish,
		...(options.script ? { script: options.script } : {}),
	});
	await driver.start();
	await driver.openSession();
	const leaf = await driver.leafId();
	const final = nextFinal(driver);
	const opRef = await driver.prompt(options.prompt ?? text);
	store.recordInbound({
		originKey: ORIGIN,
		platformMessageId: id,
		textRef: text,
		threadRef: `200000000000000001:${id}`,
		...(options.injected === true ? { injected: true } : {}),
	});
	store.markDispatched(id, { opRef, entryCursor: options.cursor ? options.cursor(leaf) : leaf });
	if (options.finish) await final;
	else driver.crash(137); // the process died before any final
	await driver.stop();
	return { opRef };
}

describe("recovery rule (2): dispatched rows of a dead process", () => {
	test("a child that opened another session than the pinned one: a warn line, no extra notice in the thread", async () => {
		const pinned = "sess/e1/old-session.jsonl";
		store.newEpoch(ORIGIN, "sess/e1", undefined, pinned);
		const previous = new FakeOmpDriver({ sessionDir: "sess/e1", store: sessions });
		await previous.start();
		await previous.switchSession(pinned);
		const leaf = await previous.leafId();
		const final = nextFinal(previous);
		const opRef = await previous.prompt("이어서");
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: "m1",
			textRef: "이어서",
			threadRef: "200000000000000001:m1",
		});
		store.markDispatched("m1", { opRef, entryCursor: leaf });
		await final;
		await previous.stop();

		/** Binds the pinned session like omp, but reports another file as open. */
		class ReportingDriver extends FakeOmpDriver {
			override async state(): Promise<OmpState> {
				return { ...(await super.state()), sessionFile: "sess/e1/other-session.jsonl" };
			}
		}
		const result = await recoverDispatched({
			store,
			driverFactory: (_origin, sessionDir) => new ReportingDriver({ sessionDir, store: sessions }),
			log: log(),
		});
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		const mismatch = logLines.filter((line) => line.includes("event=session_resume_mismatch"));
		expect(mismatch).toHaveLength(1);
		expect(mismatch[0]).toContain("level=warn");
		// Only the recovered answer reaches the thread: recovery has no notice hook for the mismatch.
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual(["ECHO 이어서"]);
	});

	test("one origin's settle failure does not abort the boot: its rows stay dispatched, the other origin recovers", async () => {
		const POISON = "discord/dm/200000000000000009";
		store.ensureOrigin(POISON, "sess/e9");
		store.recordInbound({ originKey: POISON, platformMessageId: "p1", textRef: "독", threadRef: "t-p1" });
		store.markDispatched("p1", { opRef: "op-p1", entryCursor: null });
		store.recordInbound({ originKey: ORIGIN, platformMessageId: "ok1", textRef: "정상", threadRef: "t-ok1" });
		store.markDispatched("ok1", { opRef: "op-ok1", entryCursor: null });
		const original = store.recordTurnFailure.bind(store);
		store.recordTurnFailure = (input) => {
			if (input.originKey === POISON) throw new Error("poisoned settle");
			return original(input);
		};
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
		expect(logLines.filter((line) => line.includes("event=recovery_origin_failed"))).toHaveLength(1);
		expect(store.getInbound("p1")?.state).toBe("dispatched");
		expect(store.getInbound("ok1")?.state).not.toBe("dispatched");
	});

	test("an uncertain row is left alone by recovery and by a reopened ledger's pending replay list", async () => {
		store.recordInbound({ originKey: ORIGIN, platformMessageId: "u1", textRef: "불확실", threadRef: "t-u1" });
		store.markUncertain("u1", "steer_threw");
		const { opRef } = await dispatchedTurn("m1", "ECHO abc", { finish: true });
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.getInbound("m1")?.opRef).toBe(opRef);
		store.close();
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		expect(store.getInbound("u1")).toMatchObject({ state: "uncertain", uncertainReason: "steer_threw" });
		expect(store.listInbound({ state: "pending" })).toEqual([]); // what the boot replay reads
		expect(drivers.flatMap((driver) => driver.calls).some((call) => call.includes("불확실"))).toBe(false);
	});

	test("final assistant body after the cursor -> answered + exactly one delivery", async () => {
		const { opRef } = await dispatchedTurn("m1", "ECHO abc", { finish: true });
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.getInbound("m1")?.state).toBe("answered");
		const deliveries = store.listDeliveries({ originKey: ORIGIN });
		expect(deliveries.map((d) => [d.body, d.threadRef, d.opRef])).toEqual([
			["ECHO ECHO abc", "200000000000000001:m1", opRef],
		]);
	});

	test("a reminder-continued turn is answered with every stop answer, like the live mailbox", async () => {
		await dispatchedTurn("m1", "report", {
			finish: true,
			script: () => [
				{ role: "assistant", text: "LONG REPORT", stopReason: "stop" },
				{ role: "developer", text: "<system-reminder> You stopped with 1 incomplete todo item(s)" },
				{ role: "assistant", text: "todo를 정리할게.", stopReason: "toolUse" },
				{ role: "toolResult", text: "ok" },
				{ role: "assistant", text: "short follow-up", stopReason: "stop" },
			],
		});
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual(["LONG REPORT\n\nshort follow-up"]);
	});

	test("a recovered turn leaves out what the dead process already sent as interim deliveries", async () => {
		const note = "지도 생성 중이에요. 브라우저는 절반만 됩니다(헤드리스만).";
		const script = (last: string) => () =>
			[
				{ role: "assistant", text: "LONG REPORT", stopReason: "stop" },
				{ role: "developer", text: "<system-reminder>" },
				{ role: "assistant", text: note, stopReason: "toolUse", toolCalls: ["wait"] },
				{ role: "toolResult", text: "ok" },
				{ role: "assistant", text: last, stopReason: "stop" },
			] satisfies FakeTurnMessage[];
		const first = await dispatchedTurn("m1", "report", { finish: true, script: script("short follow-up") });
		const second = await dispatchedTurn("m2", "again", { finish: true, script: script(" LONG REPORT\n") });
		for (const [id, { opRef }] of [
			["m1", first],
			["m2", second],
		] as const) {
			const threadRef = `200000000000000001:${id}`;
			store.recordInterim({ originKey: ORIGIN, opRef, threadRef, index: 0, body: "LONG REPORT" });
			store.recordInterim({ originKey: ORIGIN, opRef, threadRef, index: 1, body: note });
		}
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 2, interrupted: 0, continued: 0 });
		const turnEnd = store
			.listDeliveries({ originKey: ORIGIN })
			.filter((d) => !d.opRef.includes(":interim:"))
			.map((d) => [d.opRef, d.body]);
		expect(turnEnd).toEqual([
			[first.opRef, "short follow-up"],
			[second.opRef, INTERIM_CLOSING],
		]);
		expect([store.getInbound("m1")?.state, store.getInbound("m2")?.state]).toEqual(["answered", "answered"]);
	});

	test("a recovered turn whose final changed an interim's wording (success to failure) still sends the final", async () => {
		const early = "배포가 성공했습니다. 단계 12개 모두 확인했고 오류는 없습니다.";
		const changed = "배포가 실패했습니다. 단계 12개 모두 확인했고 오류는 없습니다.";
		const turn = await dispatchedTurn("m3", "deploy", {
			finish: true,
			script: () => [{ role: "assistant", text: changed, stopReason: "stop" }] satisfies FakeTurnMessage[],
		});
		store.recordInterim({
			originKey: ORIGIN,
			opRef: turn.opRef,
			threadRef: "200000000000000001:m3",
			index: 0,
			body: early,
		});
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		const turnEnd = store
			.listDeliveries({ originKey: ORIGIN })
			.filter((d) => !d.opRef.includes(":interim:"))
			.map((d) => [d.opRef, d.body]);
		expect(turnEnd).toEqual([[turn.opRef, changed]]);
	});

	test("a followup row in a resumed (pinned) session is answered from that session file", async () => {
		const pinned = "sess/e1/old-session.jsonl";
		store.newEpoch(ORIGIN, "sess/e1", undefined, pinned);
		const driver = new FakeOmpDriver({ sessionDir: "sess/e2", store: sessions });
		await driver.start();
		await driver.switchSession(pinned);
		const leaf = await driver.leafId();
		const final = nextFinal(driver);
		const opRef = await driver.prompt("B 작업");
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: "m1",
			textRef: "/followup-jabbu B 작업",
			threadRef: "200000000000000001:m1",
		});
		store.markDispatched("m1", { opRef, entryCursor: leaf });
		await final;
		await driver.stop();
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual(["ECHO B 작업"]);
		expect(drivers[0]?.calls).toEqual([`switchSession:${pinned}`]);
	});

	test("a turn whose prompt carries context blocks before [현재 요청] is answered", async () => {
		const prompt = "[이전 대화 회상]\n- 오너: 백업 경로\n\n[현재 요청]\n백업 경로 뭐였지";
		await dispatchedTurn("m1", "백업 경로 뭐였지", { finish: true, prompt });
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.getInbound("m1")?.state).toBe("answered");
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([`ECHO ${prompt}`]);
	});

	test("a turn led by the peer-taint notice block is answered", async () => {
		const prompt = composeTurnPrompt([peerTouchedTurnNotice(ORIGIN)], "피어 뒤 질문");
		await dispatchedTurn("m1", "피어 뒤 질문", { finish: true, prompt });
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([`ECHO ${prompt}`]);
	});

	test("a context-block prompt for another request, or an unfinished one, is interrupted", async () => {
		await dispatchedTurn("m1", "백업 경로 뭐였지", {
			finish: true,
			prompt: "[이전 대화 회상]\n- 오너: 백업 경로\n\n[현재 요청]\n다른 질문",
		});
		expect(await recoverDispatched({ store, driverFactory: factory(), log: log() })).toEqual({
			answered: 0,
			interrupted: 1,
			continued: 0,
		});
		await dispatchedTurn("m2", "백업 경로 뭐였지", {
			finish: false,
			prompt: "[이전 대화 회상]\n- 오너: 백업 경로\n\n[현재 요청]\n백업 경로 뭐였지",
		});
		expect(await recoverDispatched({ store, driverFactory: factory(), log: log() })).toEqual({
			answered: 0,
			interrupted: 1,
			continued: 0,
		});
		expect(store.listDeliveries().map((d) => d.body)).toEqual([INTERRUPTED_NOTICE, INTERRUPTED_NOTICE]);
	});

	test("no assistant body after the prompt -> one interrupted notice, failed_notified, prompt never resent", async () => {
		await dispatchedTurn("m1", "lost", { finish: false });
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(store.getInbound("m1")?.state).toBe("failed_notified");
		expect(store.listDeliveries().map((d) => d.body)).toEqual([INTERRUPTED_NOTICE]);
		expect(drivers.flatMap((d) => d.calls).filter((call) => call.startsWith("prompt:"))).toEqual([]);
	});

	test("unknown_since from omp -> unknown notice, recovery itself does not throw (r66 F5)", async () => {
		await dispatchedTurn("m1", "hello", { finish: true, cursor: () => "e-does-not-exist" });
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
		expect(store.listDeliveries().map((d) => d.body)).toEqual([UNKNOWN_NOTICE]);
		expect(logLines.some((line) => line.includes("recovery_cursor_failed"))).toBe(true);
		expect(logLines.some((line) => line.includes("recovery_unknown"))).toBe(true);
	});

	/** A dispatched row of a fresh agy origin whose mirror is gone (`unknown_since`), with a last-answer file. */
	const agyDeadTurn = (opRef: string, file: string | undefined, cursor: string | null = "e-does-not-exist"): string => {
		const agyOrigin = "discord/dm/200000000000000002";
		const agyDir = join(dir, "sess-agy");
		mkdirSync(agyDir, { recursive: true });
		store.ensureOrigin(agyOrigin, agyDir);
		store.recordInbound({
			originKey: agyOrigin,
			platformMessageId: "a1",
			textRef: "hello",
			threadRef: "200000000000000002:a1",
		});
		store.markDispatched("a1", { opRef, entryCursor: cursor });
		if (file !== undefined) writeFileSync(join(agyDir, AGY_LAST_ANSWER_FILE), file);
		return agyOrigin;
	};

	test("unknown_since with a matching agy last-answer file -> the filed answer is delivered", async () => {
		const agyOrigin = agyDeadTurn("agy-dead-op", JSON.stringify({ opRef: "agy-dead-op", text: "복구된 답" }));
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.listDeliveries({ originKey: agyOrigin }).map((d) => d.body)).toEqual(["복구된 답"]);
		expect(store.getInbound("a1")?.state).toBe("answered");
	});

	test("a last-answer file filed under another op_ref is ignored: the turn is unknown, the stale text never sent (r66 F5)", async () => {
		const agyOrigin = agyDeadTurn("agy-dead-op", JSON.stringify({ opRef: "agy-older-op", text: "낡은 답" }));
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
		expect(store.listDeliveries({ originKey: agyOrigin }).map((d) => d.body)).toEqual([UNKNOWN_NOTICE]);
	});

	test("a plain-text last-answer file (the print driver's, no op_ref) is ignored: the turn is unknown (r66 F5)", async () => {
		const agyOrigin = agyDeadTurn("agy-dead-op", "평문 답");
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
		expect(store.listDeliveries({ originKey: agyOrigin }).map((d) => d.body)).toEqual([UNKNOWN_NOTICE]);
	});

	test("empty entry_cursor with no file -> unknown notice: no cursor view proves nothing (r66 F5)", async () => {
		await dispatchedTurn("m1", "hello", { finish: true, cursor: () => null });
		expect(store.getInbound("m1")?.entryCursor).toBeNull();
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
		expect(store.getInbound("m1")?.state).toBe("failed_notified");
		expect(store.listDeliveries().map((d) => d.body)).toEqual([UNKNOWN_NOTICE]);
	});

	test("empty entry_cursor with a matching agy last-answer file -> the filed answer is delivered (r57 recovery F1)", async () => {
		const agyOrigin = agyDeadTurn("agy-dead-op", JSON.stringify({ opRef: "agy-dead-op", text: "복구된 답" }), null);
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.listDeliveries({ originKey: agyOrigin }).map((d) => d.body)).toEqual(["복구된 답"]);
		expect(store.getInbound("a1")?.state).toBe("answered");
	});

	test("omp cannot be started but a matching agy last-answer file exists -> the filed answer is delivered (r57 recovery F1)", async () => {
		const agyOrigin = agyDeadTurn("agy-dead-op", JSON.stringify({ opRef: "agy-dead-op", text: "복구된 답" }));
		const startError = new OmpDriverError("omp_executable_missing", "no omp");
		const result = await recoverDispatched({ store, driverFactory: factory(startError), log: log() });
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.listDeliveries({ originKey: agyOrigin }).map((d) => d.body)).toEqual(["복구된 답"]);
		expect(store.getInbound("a1")?.state).toBe("answered");
		expect(logLines.some((line) => line.includes("recovery_open_failed"))).toBe(true);
	});

	test("mutation: looking the row up by timestamp instead of entry_cursor loses the answer (r66 F5: unknown)", async () => {
		await dispatchedTurn("m1", "hello", { finish: true });
		const mutated = await recoverDispatched({
			store,
			driverFactory: factory(),
			log: log(),
			cursorOf: (row) => String(row.dispatchedAt),
		});
		// The first test's expectation (answered 1) fails under this variant.
		expect(mutated).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
	});

	test("rows steered into one turn share an op_ref and get a single settlement", async () => {
		const { opRef } = await dispatchedTurn("m1", "first", { finish: true });
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: "m2",
			textRef: "second",
			threadRef: "200000000000000001:m2",
		});
		store.markDispatched("m2", { opRef, entryCursor: store.getInbound("m1")?.entryCursor ?? null });
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result.answered + result.interrupted).toBe(1);
		// One settlement in the lead's thread; m2's own thread gets only the steered-thread pointer.
		expect(store.listDeliveries().map((d) => d.threadRef)).toEqual([
			store.getInbound("m1")?.threadRef ?? "missing",
			"200000000000000001:m2",
		]);
		expect(store.listInbound({ state: "dispatched" })).toEqual([]);
	});

	test("omp cannot be started -> unknown notice and the failure is logged (r66 F5)", async () => {
		await dispatchedTurn("m1", "hello", { finish: true });
		const startError = new OmpDriverError("omp_executable_missing", "no omp");
		const result = await recoverDispatched({ store, driverFactory: factory(startError), log: log() });
		expect(result).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
		expect(store.listDeliveries().map((d) => d.body)).toEqual([UNKNOWN_NOTICE]);
		expect(logLines.some((line) => line.includes("recovery_open_failed"))).toBe(true);
		expect(logLines.some((line) => line.includes("reason=open_failed"))).toBe(true);
	});

	test("a cursor failure of any kind consults the file, not only unknown_since (r66 F4)", async () => {
		const agyOrigin = agyDeadTurn("agy-dead-op", JSON.stringify({ opRef: "agy-dead-op", text: "복구된 답" }));
		const cursorErrorFactory = () => (_origin: string, sessionDir: string) => {
			const driver = new FakeOmpDriver({ sessionDir, store: sessions });
			drivers.push(driver);
			driver.entriesSince = async () => {
				throw new OmpDriverError("rpc_error", "transient cursor failure");
			};
			return driver;
		};
		const result = await recoverDispatched({ store, driverFactory: cursorErrorFactory(), log: log() });
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.listDeliveries({ originKey: agyOrigin }).map((d) => d.body)).toEqual(["복구된 답"]);
		expect(logLines.some((line) => line.includes("recovery_cursor_failed"))).toBe(true);
	});

	test("entries that no longer hold the turn's stop still consult the file (r66 F4)", async () => {
		// "e2" is the fresh session's last leaf: the cursor read succeeds with no entries, so no stop-ended
		// answer is visible — but the filed answer still delivers the turn.
		const agyOrigin = agyDeadTurn("agy-dead-op", JSON.stringify({ opRef: "agy-dead-op", text: "복구된 답" }), "e2");
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.listDeliveries({ originKey: agyOrigin }).map((d) => d.body)).toEqual(["복구된 답"]);
	});

	test("a cursor read that succeeds with no stop-ended answer and no file is known-incomplete: interrupted (r66 F5)", async () => {
		const agyOrigin = agyDeadTurn("agy-dead-op", undefined, "e2");
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(store.listDeliveries({ originKey: agyOrigin }).map((d) => d.body)).toEqual([INTERRUPTED_NOTICE]);
	});

	test("nothing dispatched -> no driver is created", async () => {
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log() });
		expect(result).toEqual({ answered: 0, interrupted: 0, continued: 0 });
		expect(drivers).toHaveLength(0);
	});
});

describe("recovery of turns a planned restart cut (restart-cut.json)", () => {
	const cutAt = (age = 60_000) => clock.now() - age;
	const writeCut = (opRefs: RestartCutEntry[], age?: number) =>
		writeRestartCut(dir, { at: cutAt(age), applyStamp: "20261112-210000", opRefs });
	const recover = (lockRepos?: (originKey: string) => readonly string[]) =>
		recoverDispatched({
			store,
			driverFactory: factory(),
			log: log(),
			homeDir: dir,
			now: clock.now,
			...(lockRepos === undefined ? {} : { lockRepos }),
		});
	const resumeRows = () => store.listInbound().filter((row) => row.platformMessageId.startsWith("cut-"));
	const bodies = () => store.listDeliveries().map((d) => d.body);

	test("a cut conversation turn gets one cut-<id> resume row and one notice, no interrupted notice; a second run adds nothing", async () => {
		const { opRef } = await dispatchedTurn("m1", "긴 작업", { finish: false });
		writeCut([{ originKey: ORIGIN, opRef }]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 0, continued: 1 });
		expect(store.getInbound("m1")?.state).toBe("failed_notified");
		expect(bodies()).toEqual([CONTINUE_NOTICE]);
		expect(store.listDeliveries().map((d) => d.threadRef)).toEqual(["200000000000000001:m1"]);
		const [resume] = resumeRows();
		expect(resume).toMatchObject({
			platformMessageId: "cut-m1",
			originKey: ORIGIN,
			threadRef: "200000000000000001:m1",
			state: "pending",
			textRef: CONTINUE_PROMPT,
			peerUserId: null,
		});
		expect(logLines.filter((line) => line.includes("event=recovery_continued"))).toHaveLength(1);
		// No prompt is sent by recovery itself: the resume row waits for the normal pending dispatch.
		expect(drivers.flatMap((d) => d.calls).filter((call) => call.startsWith("prompt:"))).toEqual([]);

		expect(await recover()).toEqual({ answered: 0, interrupted: 0, continued: 0 });
		expect(resumeRows()).toHaveLength(1);
		expect(bodies()).toEqual([CONTINUE_NOTICE]);
	});

	test("an unknown turn is never resumed from the cut record: it may already have finished (r66 F5)", async () => {
		const { opRef } = await dispatchedTurn("m1", "긴 작업", { finish: true, cursor: () => "e-does-not-exist" });
		writeCut([{ originKey: ORIGIN, opRef }]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
		expect(resumeRows()).toEqual([]);
		expect(bodies()).toEqual([UNKNOWN_NOTICE]);
		expect(logLines.some((line) => line.includes("reason=cursor_failed"))).toBe(true);
	});

	test("a cut injected [자동 후속 turn's resume row is autonomous and says so; other cut rows keep the plain prompt", async () => {
		const followup = await dispatchedTurn("f1", "  [자동 후속] 재시작 후속 확인", { finish: false, injected: true });
		const plainInjected = await dispatchedTurn("i1", "다음 작업 진행해 줘", { finish: false, injected: true });
		const owner = await dispatchedTurn("o1", "[자동 후속 흉내] 내가 직접 쓴 글", { finish: false });
		writeCut([followup, plainInjected, owner].map(({ opRef }) => ({ originKey: ORIGIN, opRef })));
		expect(await recover()).toEqual({ answered: 0, interrupted: 0, continued: 3 });
		const row = (id: string) => {
			const found = store.getInbound(id);
			if (found === undefined) throw new Error(`missing row ${id}`);
			return found;
		};
		expect(row("cut-f1").textRef).toBe(`[자동 후속] ${CONTINUE_PROMPT}`);
		expect(isAutonomousRow(ORIGIN, row("cut-f1"))).toBe(true);
		expect(row("cut-i1").textRef).toBe(CONTINUE_PROMPT);
		expect(isAutonomousRow(ORIGIN, row("cut-i1"))).toBe(false);
		expect(row("cut-o1").textRef).toBe(CONTINUE_PROMPT);
		expect(isAutonomousRow(ORIGIN, row("cut-o1"))).toBe(false);

		expect(await recover()).toEqual({ answered: 0, interrupted: 0, continued: 0 });
		expect(resumeRows().map((r) => r.platformMessageId)).toEqual(["cut-f1", "cut-i1", "cut-o1"]);
		expect(row("cut-f1").textRef).toBe(`[자동 후속] ${CONTINUE_PROMPT}`);
	});

	test("a turn not in the record, a monitor origin, a turn of a resume row and a stale record keep the interrupted notice", async () => {
		const notListed = await dispatchedTurn("m1", "a", { finish: false });
		writeCut([{ originKey: ORIGIN, opRef: "some-other-op" }]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(notListed.opRef).not.toBe("some-other-op");

		const monitor = "monitor/7";
		store.ensureOrigin(monitor, "sess/mon");
		store.recordInbound({
			originKey: monitor,
			platformMessageId: "mon1",
			textRef: "check",
			threadRef: "200000000000000001:mon1",
		});
		store.markDispatched("mon1", { opRef: "op-mon", entryCursor: FRESH_LEAF });
		writeCut([{ originKey: monitor, opRef: "op-mon" }]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 1, continued: 0 });

		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: "cut-m0",
			textRef: "resume",
			threadRef: "200000000000000001:m0",
		});
		store.markDispatched("cut-m0", { opRef: "op-resume", entryCursor: FRESH_LEAF });
		writeCut([{ originKey: ORIGIN, opRef: "op-resume" }]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 1, continued: 0 });

		const stale = await dispatchedTurn("m2", "b", { finish: false });
		writeCut([{ originKey: ORIGIN, opRef: stale.opRef }], RESTART_CUT_MAX_AGE_MS + 1);
		expect(await recover()).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(logLines.filter((line) => line.includes("event=restart_cut_stale"))).toHaveLength(1);

		expect(resumeRows().map((row) => row.platformMessageId)).toEqual(["cut-m0"]);
		expect(bodies()).toEqual([INTERRUPTED_NOTICE, INTERRUPTED_NOTICE, INTERRUPTED_NOTICE]);
	});

	/** A cut-listed dispatched row (no answer to find) in a lane's origin; `closed` closes the lane first. */
	function laneRow(lane: string, id: string, text: string, closed: boolean): RestartCutEntry {
		const originKey = laneOriginKey(lane);
		if (store.getLane(lane) === undefined) {
			store.insertLane({
				name: lane,
				title: lane,
				threadRef: `300000000000000001:${lane}`,
				originKey,
				cwd: "/work/repo",
				sessionDir: `sess/${lane}`,
				meta: { startedAt: clock.now(), lastProgressAt: clock.now(), steerSeq: 0, repo: "/work/repo" },
			});
			if (closed) {
				store.transitionLane(lane, "done-claimed", { event: "claim" });
				store.transitionLane(lane, "closed", { event: "closed" });
			}
		}
		store.recordInbound({ originKey, platformMessageId: id, textRef: text, threadRef: `300000000000000001:${lane}` });
		store.markDispatched(id, { opRef: `op-${id}`, entryCursor: FRESH_LEAF });
		return { originKey, opRef: `op-${id}` };
	}

	test("a closed lane's work turn is interrupted, not resumed; an open lane's work turn still resumes", async () => {
		writeCut([laneRow("done", "w1", "기능 A 구현", true), laneRow("busy", "w2", "기능 B 구현", false)]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 1, continued: 1 });
		expect(resumeRows().map((row) => row.platformMessageId)).toEqual(["cut-w2"]);
		expect(store.getInbound("w1")?.state).toBe("failed_notified");
		expect(bodies().sort()).toEqual([CONTINUE_NOTICE, INTERRUPTED_NOTICE].sort());
	});

	test("a remote lane's cut turn is neither resumed nor asserted interrupted: its answer lives on the ssh host (r64 r-lists F2, r66 F4)", async () => {
		const originKey = laneOriginKey("remote-1");
		const localDir = join(dir, "sess-remote-1");
		mkdirSync(localDir, { recursive: true });
		// A local last-answer file filed under the turn's op_ref: the old code trusted it and would also
		// resume the turn, re-running work that may already have finished on the host.
		writeFileSync(join(localDir, AGY_LAST_ANSWER_FILE), JSON.stringify({ opRef: "op-r1", text: "로컬에 남은 답" }));
		store.ensureOrigin(originKey, localDir);
		store.insertLane({
			name: "remote-1",
			title: "remote-1",
			threadRef: "300000000000000001:remote-1",
			originKey,
			cwd: "/srv/work/proj",
			sessionDir: "sess/remote-1",
			meta: {
				startedAt: clock.now(),
				lastProgressAt: clock.now(),
				steerSeq: 0,
				repo: "/work/repo",
				host: "node2",
				remoteSessionDir: "/srv/jabbu/lanes/remote-1/session",
			},
		});
		store.recordInbound({
			originKey,
			platformMessageId: "r1",
			textRef: "기능 C 구현",
			threadRef: "300000000000000001:remote-1",
		});
		store.markDispatched("r1", { opRef: "op-r1", entryCursor: null });
		writeCut([{ originKey, opRef: "op-r1" }]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
		expect(resumeRows()).toHaveLength(0);
		expect(bodies()).toEqual([UNKNOWN_NOTICE]);
	});

	test("a closed lane's question turn (plain and !followup) still resumes", async () => {
		writeCut([
			laneRow("asked", "q1", buildClosedLaneQuestion("뭐 바뀌었어?"), true),
			laneRow("asked", "q2", buildClosedLaneQuestion("!followup 테스트는?"), true),
		]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 0, continued: 2 });
		expect(resumeRows().map((row) => row.platformMessageId)).toEqual(["cut-q1", "cut-q2"]);
	});

	test("a launch-refused row (refused: op) is discarded without any notice, even when the cut lists it", async () => {
		store.recordInbound({ originKey: ORIGIN, platformMessageId: "r1", textRef: "작업", threadRef: "t-r1" });
		store.markDispatched("r1", { opRef: "refused:r1", entryCursor: null });
		writeCut([{ originKey: ORIGIN, opRef: "refused:r1" }]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 0, continued: 0 });
		expect(store.getInbound("r1")).toMatchObject({ state: "discarded", opRef: "refused:r1" });
		expect(resumeRows()).toEqual([]);
		expect(bodies()).toEqual([]);
	});

	test("a cut row of a command op (lane:, task:, /compact) is never resumed: it keeps the interrupted notice", async () => {
		for (const [id, opRef] of [
			["l1", "lane:work:1"],
			["t1", "task:T-1"],
			["c1", "compact:c1"],
		] as const) {
			store.recordInbound({
				originKey: ORIGIN,
				platformMessageId: id,
				textRef: "x",
				threadRef: `200000000000000001:${id}`,
			});
			store.markDispatched(id, { opRef, entryCursor: FRESH_LEAF });
		}
		writeCut([
			{ originKey: ORIGIN, opRef: "lane:work:1" },
			{ originKey: ORIGIN, opRef: "task:T-1" },
			{ originKey: ORIGIN, opRef: "compact:c1" },
		]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 3, continued: 0 });
		expect(resumeRows()).toEqual([]);
	});

	test("a cut turn whose final answer is already in the session is answered, not resumed (AC-4)", async () => {
		const { opRef } = await dispatchedTurn("m1", "done already", { finish: true });
		writeCut([{ originKey: ORIGIN, opRef }]);
		expect(await recover()).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.getInbound("m1")?.state).toBe("answered");
		expect(resumeRows()).toEqual([]);
		expect(bodies()).toEqual(["ECHO done already"]);
	});

	test("a resumed turn still records its dead turn's commits in the wiki turn notes (r57 recovery F2)", async () => {
		const repo = makeRepo(repos);
		const headBefore = git(repo, "rev-parse", "HEAD");
		const { opRef } = await dispatchedTurn("m1", "긴 작업", { finish: false });
		store.setCursor(`wiki-turn-heads:${opRef}`, JSON.stringify([[repo, headBefore]]));
		git(repo, "commit", "-q", "--allow-empty", "-m", "feat: 죽은 턴의 커밋");
		writeCut([{ originKey: ORIGIN, opRef }]);
		const notes = new WikiNotes({
			config: () => ({ client: join(dir, "wiki-client"), repos: [repo] }),
			store,
			log: log(),
			clock,
			timezone: "Asia/Seoul",
			readTaskDoc: async () => undefined,
		});
		const result = await recoverDispatched({
			store,
			driverFactory: factory(),
			log: log(),
			homeDir: dir,
			now: clock.now,
			recordDeadTurnHeads: (turn) => notes.recordTurn(turn),
		});
		expect(result).toEqual({ answered: 0, interrupted: 0, continued: 1 });
		expect(resumeRows()).toHaveLength(1);
		const rows = store.listUnsentWikiTurns();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ repo, opRef });
		expect(rows[0]?.commits.map((commit) => commit.subject)).toEqual(["feat: 죽은 턴의 커밋"]);
		expect(store.getCursor(`wiki-turn-heads:${opRef}`)).toBeUndefined();
	});

	test("an unreadable record warns restart_cut_unreadable and the turn is interrupted as before (AC-7)", async () => {
		await dispatchedTurn("m1", "lost", { finish: false });
		writeFileSync(join(dir, RESTART_CUT_FILE), '{"at": 1, "opRefs": [');
		expect(await recover()).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		const warned = logLines.filter((line) => line.includes("event=restart_cut_unreadable"));
		expect(warned).toHaveLength(1);
		expect(warned[0]).toContain("level=warn");
		expect(bodies()).toEqual([INTERRUPTED_NOTICE]);
		expect(resumeRows()).toEqual([]);
	});

	test("rollback restart: the same record twice still gives one resume row per cut turn, and recovery never deletes it (AC-8)", async () => {
		const first = await dispatchedTurn("m1", "x", { finish: false });
		const other = "discord/dm/200000000000000002";
		store.ensureOrigin(other, "sess/d2");
		store.recordInbound({
			originKey: other,
			platformMessageId: "n1",
			textRef: "y",
			threadRef: "200000000000000002:n1",
		});
		store.markDispatched("n1", { opRef: "op-d2", entryCursor: FRESH_LEAF });
		writeCut([
			{ originKey: ORIGIN, opRef: first.opRef },
			{ originKey: other, opRef: "op-d2" },
		]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 0, continued: 2 });
		// The first restarted process dispatched one resume row and was restarted again by the config rollback.
		store.markDispatched("cut-m1", { opRef: "op-resumed", entryCursor: FRESH_LEAF });
		expect(await recover()).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(resumeRows().map((row) => row.platformMessageId)).toEqual(["cut-m1", "cut-n1"]);
		expect(store.getInbound("cut-m1")?.state).toBe("failed_notified");
		expect(store.getInbound("cut-n1")?.state).toBe("pending");
		expect(existsSync(join(dir, RESTART_CUT_FILE))).toBe(true);
	});

	test("a resume row keeps its cut row's class: a frozen bot holds a peer's and a lane's, an owner's runs (qa-y #52)", async () => {
		const cutRow = (id: string, extra: { peerUserId?: string; injected?: boolean } = {}) => {
			store.recordInbound({
				originKey: ORIGIN,
				platformMessageId: id,
				textRef: "x",
				threadRef: `200000000000000001:${id}`,
				...extra,
			});
			store.markDispatched(id, { opRef: `op-${id}`, entryCursor: FRESH_LEAF });
			return { originKey: ORIGIN, opRef: `op-${id}` };
		};
		writeCut([
			cutRow("p1", { peerUserId: "300000000000000009" }),
			cutRow("lane:work:task:1"),
			cutRow("o1", { injected: true }),
		]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 0, continued: 3 });
		expect(resumeRows().map((row) => [row.platformMessageId, row.peerUserId, row.injected])).toEqual([
			["cut-p1", "300000000000000009", false],
			["cut-lane:work:task:1", null, false],
			["cut-o1", null, true],
		]);

		const mailbox = new OriginMailbox({
			timezone: "Asia/Seoul",
			originKey: ORIGIN,
			store,
			clock,
			log: log(),
			statusProvider: () => "status: ok",
			sessionDirFor: () => SESSION_DIR,
			driverFactory: factory(),
			isFrozen: () => true,
		});
		try {
			await mailbox.resumePending();
		} finally {
			await mailbox.close();
		}
		expect(store.getInbound("cut-p1")?.state).toBe("pending");
		expect(store.getInbound("cut-lane:work:task:1")?.state).toBe("pending");
		expect(store.getInbound("cut-o1")?.state).not.toBe("pending");
		expect(drivers.flatMap((d) => d.calls).filter((call) => call.startsWith("prompt:"))).toHaveLength(1);
	});

	test("the resume prompt names a cancelled approval card and each repository with a .git/index.lock", async () => {
		const locked = join(dir, "repo-locked");
		const clean = join(dir, "repo-clean");
		mkdirSync(join(locked, ".git"), { recursive: true });
		mkdirSync(join(clean, ".git"), { recursive: true });
		writeFileSync(join(locked, ".git", "index.lock"), "");
		const { opRef } = await dispatchedTurn("m1", "push it", { finish: false });
		writeCut([{ originKey: ORIGIN, opRef, approval: "force push main" }]);
		expect(await recover(() => [locked, clean, locked])).toEqual({ answered: 0, interrupted: 0, continued: 1 });
		const lines = (store.getInbound("cut-m1")?.textRef ?? "").split("\n");
		expect(lines).toEqual([
			CONTINUE_PROMPT,
			"직전 승인 카드(force push main)는 취소됐습니다",
			`잠금 파일 있음: ${join(locked, ".git", "index.lock")} — 다른 git 프로세스가 없는지 확인한 뒤 처리하세요`,
		]);
		// The lock is reported, never removed.
		expect(existsSync(join(locked, ".git", "index.lock"))).toBe(true);
	});

	test("the resume prompt names a linked worktree's real index.lock (its .git is a file)", async () => {
		const gitdir = join(dir, "repo-main", ".git", "worktrees", "lane-wt");
		const wt = join(dir, "lane-wt");
		mkdirSync(gitdir, { recursive: true });
		mkdirSync(wt, { recursive: true });
		writeFileSync(join(wt, ".git"), `gitdir: ${gitdir}\n`);
		writeFileSync(join(gitdir, "index.lock"), "");
		const { opRef } = await dispatchedTurn("m1", "push it", { finish: false });
		writeCut([{ originKey: ORIGIN, opRef }]);
		expect(await recover(() => [wt])).toEqual({ answered: 0, interrupted: 0, continued: 1 });
		const lines = (store.getInbound("cut-m1")?.textRef ?? "").split("\n");
		expect(lines).toEqual([
			CONTINUE_PROMPT,
			`잠금 파일 있음: ${join(gitdir, "index.lock")} — 다른 git 프로세스가 없는지 확인한 뒤 처리하세요`,
		]);
		expect(existsSync(join(gitdir, "index.lock"))).toBe(true);
	});
});

describe("recovery of a dead turn's wiki turn note (r36 wiki F1)", () => {
	const notes = (repo: string) =>
		new WikiNotes({
			config: () => ({ client: join(dir, "wiki-client"), repos: [repo] }),
			store,
			log: log(),
			clock,
			timezone: "Asia/Seoul",
			readTaskDoc: async () => undefined,
		});
	const recover = (repo: string, homeDir?: string) =>
		recoverDispatched({
			store,
			driverFactory: factory(),
			log: log(),
			now: clock.now,
			recordDeadTurnHeads: (turn) => notes(repo).recordTurn(turn),
			...(homeDir === undefined ? {} : { homeDir }),
		});
	const seedHeads = (opRef: string, repo: string, head: string) =>
		store.setCursor(`wiki-turn-heads:${opRef}`, JSON.stringify([[repo, head]]));

	test("an interrupted turn that committed reaches the wiki turn notes from its persisted before-HEADs", async () => {
		const repo = makeRepo(repos);
		const headBefore = git(repo, "rev-parse", "HEAD");
		const { opRef } = await dispatchedTurn("m1", "커밋해줘", { finish: false });
		seedHeads(opRef, repo, headBefore);
		git(repo, "commit", "-q", "--allow-empty", "-m", "feat: 죽은 턴의 커밋");
		const result = await recover(repo);
		expect(result).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		const rows = store.listUnsentWikiTurns();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ repo, opRef });
		expect(rows[0]?.commits.map((commit) => commit.subject)).toEqual(["feat: 죽은 턴의 커밋"]);
		expect(rows[0]?.conclusion).toBe(INTERRUPTED_NOTICE);
		expect(store.getCursor(`wiki-turn-heads:${opRef}`)).toBeUndefined();
	});

	test("a recovered answer's turn also records its commits, with the answer as the conclusion", async () => {
		const repo = makeRepo(repos);
		const headBefore = git(repo, "rev-parse", "HEAD");
		const { opRef } = await dispatchedTurn("m1", "ECHO abc", { finish: true });
		seedHeads(opRef, repo, headBefore);
		git(repo, "commit", "-q", "--allow-empty", "-m", "feat: 답한 턴의 커밋");
		const result = await recover(repo);
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		const rows = store.listUnsentWikiTurns();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ repo, opRef });
		expect(rows[0]?.commits.map((commit) => commit.subject)).toEqual(["feat: 답한 턴의 커밋"]);
		expect(rows[0]?.conclusion).toBe("ECHO ECHO abc");
		expect(store.getCursor(`wiki-turn-heads:${opRef}`)).toBeUndefined();
	});

	test("no HEAD change -> no turn row, but the cursor is still dropped", async () => {
		const repo = makeRepo(repos);
		const head = git(repo, "rev-parse", "HEAD");
		const { opRef } = await dispatchedTurn("m1", "lost", { finish: false });
		seedHeads(opRef, repo, head);
		const result = await recover(repo);
		expect(result).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(store.listUnsentWikiTurns()).toEqual([]);
		expect(store.getCursor(`wiki-turn-heads:${opRef}`)).toBeUndefined();
	});

	test("an unreadable before-HEADs cursor is dropped with a warning and no turn row", async () => {
		const repo = makeRepo(repos);
		const { opRef } = await dispatchedTurn("m1", "lost", { finish: false });
		store.setCursor(`wiki-turn-heads:${opRef}`, "not json");
		const result = await recover(repo);
		expect(result).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(store.listUnsentWikiTurns()).toEqual([]);
		expect(store.getCursor(`wiki-turn-heads:${opRef}`)).toBeUndefined();
		expect(logLines.some((line) => line.includes("turn_head_cursor_bad"))).toBe(true);
	});

	test("a resumed (continued) turn still records its dead turn's commits: the new turn owns only its own range (r57 recovery F2)", async () => {
		const repo = makeRepo(repos);
		const headBefore = git(repo, "rev-parse", "HEAD");
		const { opRef } = await dispatchedTurn("m1", "긴 작업", { finish: false });
		seedHeads(opRef, repo, headBefore);
		git(repo, "commit", "-q", "--allow-empty", "-m", "feat: 죽은 턴의 커밋");
		writeRestartCut(dir, {
			at: clock.now() - 60_000,
			applyStamp: "20261112-210000",
			opRefs: [{ originKey: ORIGIN, opRef }],
		});
		const result = await recover(repo, dir);
		expect(result).toEqual({ answered: 0, interrupted: 0, continued: 1 });
		const rows = store.listUnsentWikiTurns();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ repo, opRef });
		expect(rows[0]?.commits.map((commit) => commit.subject)).toEqual(["feat: 죽은 턴의 커밋"]);
		expect(store.getCursor(`wiki-turn-heads:${opRef}`)).toBeUndefined();
	});

	test("an orphan wiki-turn-heads cursor with only settled rows is swept at boot, a live turn's cursor is kept (r57 F-4)", async () => {
		const repo = makeRepo(repos);
		const headBefore = git(repo, "rev-parse", "HEAD");
		const { opRef } = await dispatchedTurn("m1", "살아있는 턴", { finish: false });
		seedHeads(opRef, repo, headBefore);
		const settledOp = "op-settled";
		store.setCursor(`wiki-turn-heads:${settledOp}`, JSON.stringify([[repo, headBefore]]));
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: "settled-1",
			textRef: "끝난 요청",
			threadRef: "t-settled-1",
		});
		store.markDispatched("settled-1", { opRef: settledOp, entryCursor: null });
		store.discard("settled-1");
		// No recorder: flushDeadTurnHeads keeps the live turn's cursor, so only the sweep may drop one.
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log(), now: clock.now });
		expect(result).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(store.getCursor(`wiki-turn-heads:${settledOp}`)).toBeUndefined();
		expect(store.getCursor(`wiki-turn-heads:${opRef}`)).toBeDefined();
		expect(logLines.some((line) => line.includes("turn_head_orphan_swept"))).toBe(true);
	});

	test("a dead turn's note is dated at dispatch, not at recovery across midnight", async () => {
		const repo = makeRepo(repos);
		const headBefore = git(repo, "rev-parse", "HEAD");
		const dispatchAt = Date.parse("2026-11-30T01:00:00Z"); // 2026-11-30 10:00 KST
		const recoverAt = Date.parse("2026-12-02T01:00:00Z"); // two days later
		const restore = clock.now;
		try {
			clock.now = () => dispatchAt;
			const { opRef } = await dispatchedTurn("m1", "커밋해줘", { finish: false });
			seedHeads(opRef, repo, headBefore);
			git(repo, "commit", "-q", "--allow-empty", "-m", "feat: 죽은 턴의 커밋");
			clock.now = () => recoverAt;
			const result = await recover(repo);
			expect(result).toEqual({ answered: 0, interrupted: 1, continued: 0 });
			const rows = store.listUnsentWikiTurns();
			expect(rows).toHaveLength(1);
			expect(rows[0]?.day).toBe("20261130");
		} finally {
			clock.now = restore;
		}
	});

	test("a dead turn recovered the same day is dated that day", async () => {
		const repo = makeRepo(repos);
		const headBefore = git(repo, "rev-parse", "HEAD");
		const dispatchAt = Date.parse("2026-11-30T01:00:00Z"); // 2026-11-30 10:00 KST
		const restore = clock.now;
		try {
			clock.now = () => dispatchAt;
			const { opRef } = await dispatchedTurn("m1", "커밋해줘", { finish: false });
			seedHeads(opRef, repo, headBefore);
			git(repo, "commit", "-q", "--allow-empty", "-m", "feat: 죽은 턴의 커밋");
			const result = await recover(repo);
			expect(result).toEqual({ answered: 0, interrupted: 1, continued: 0 });
			const rows = store.listUnsentWikiTurns();
			expect(rows).toHaveLength(1);
			expect(rows[0]?.day).toBe("20261130");
		} finally {
			clock.now = restore;
		}
	});

	test("a recovered answer with no commits still leaves a turn row", async () => {
		const repo = makeRepo(repos);
		const head = git(repo, "rev-parse", "HEAD");
		const longText = `ECHO ${"가".repeat(400)}`;
		const { opRef } = await dispatchedTurn("m1", longText, { finish: true });
		seedHeads(opRef, repo, head);
		const result = await recover(repo);
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		const rows = store.listUnsentWikiTurns();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ repo: "", opRef });
		expect(rows[0]?.conclusion).toBe(`ECHO ${longText}`);
	});
});

describe("inbound.thread_ref migration", () => {
	test("recordInbound persists threadRef and defaults it to the platform message id", () => {
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: "200000000000000001:1.1",
			textRef: "a",
			threadRef: "200000000000000001:0.5",
		});
		store.recordInbound({ originKey: ORIGIN, platformMessageId: "200000000000000001:2.2", textRef: "b" });
		expect(store.getInbound("200000000000000001:1.1")?.threadRef).toBe("200000000000000001:0.5");
		expect(store.getInbound("200000000000000001:2.2")?.threadRef).toBe("200000000000000001:2.2");
	});

	test("a database created before the column existed gets it added and backfilled", () => {
		const path = join(dir, "old.db");
		const old = new Database(path, { create: true, strict: true });
		old.run(`
			CREATE TABLE origins (origin_key TEXT PRIMARY KEY, epoch INTEGER NOT NULL, session_dir TEXT NOT NULL, updated_at INTEGER NOT NULL);
			CREATE TABLE inbound (
				inbound_id INTEGER PRIMARY KEY AUTOINCREMENT,
				platform_message_id TEXT NOT NULL UNIQUE,
				origin_key TEXT NOT NULL REFERENCES origins(origin_key),
				epoch INTEGER NOT NULL,
				text_ref TEXT NOT NULL,
				state TEXT NOT NULL DEFAULT 'pending',
				created_at INTEGER NOT NULL,
				dispatched_at INTEGER,
				op_ref TEXT,
				entry_cursor TEXT
			);
			INSERT INTO origins VALUES ('${ORIGIN}', 1, 'sess/e1', 1);
			INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, created_at) VALUES ('200000000000000001:9.9', '${ORIGIN}', 1, 'old', 1);
		`);
		old.close();
		const migrated = openBotStore(path, clock, "Asia/Seoul");
		try {
			expect(migrated.getInbound("200000000000000001:9.9")?.threadRef).toBe("200000000000000001:9.9");
			migrated.recordInbound({
				originKey: ORIGIN,
				platformMessageId: "200000000000000001:10.1",
				textRef: "new",
				threadRef: "200000000000000001:9.9",
			});
			expect(migrated.getInbound("200000000000000001:10.1")?.threadRef).toBe("200000000000000001:9.9");
		} finally {
			migrated.close();
		}
	});
});

describe("recovery rule (2): remote-lane scopes (r61 F5)", () => {
	const LANE_ORIGIN = laneOriginKey("demo");
	// The lane's omp runs under the unit named from its name and origin (`laneRemoteTargetOf`).
	const UNIT = laneUnitName("demo", LANE_ORIGIN);
	const ACTIVE: RunProcessResult = { code: 0, stdout: "ActiveState=active\n", timedOut: false };
	const INACTIVE: RunProcessResult = { code: 0, stdout: "ActiveState=inactive\n", timedOut: false };
	const STOPPED: RunProcessResult = { code: 0, stdout: "", timedOut: false };

	function insertRemoteLane() {
		store.insertLane({
			name: "demo",
			title: "demo",
			threadRef: "C:1",
			originKey: LANE_ORIGIN,
			cwd: "/tmp/demo",
			sessionDir: SESSION_DIR,
			meta: { startedAt: 0, lastProgressAt: 0, steerSeq: 0, host: "h1", remoteSessionDir: "/srv/jabbu/sessions/demo" },
		});
	}

	function insertLocalLane() {
		store.insertLane({
			name: "demo",
			title: "demo",
			threadRef: "C:1",
			originKey: LANE_ORIGIN,
			cwd: "/tmp/demo",
			sessionDir: SESSION_DIR,
			meta: { startedAt: 0, lastProgressAt: 0, steerSeq: 0 },
		});
	}

	/** Runs a turn on the lane origin in a "previous process" and leaves its dispatched row behind. */
	async function dispatchedLaneTurn(id: string): Promise<void> {
		const driver = new FakeOmpDriver({ sessionDir: SESSION_DIR, store: sessions });
		await driver.start();
		await driver.openSession();
		const leaf = await driver.leafId();
		const final = nextFinal(driver);
		const opRef = await driver.prompt("이어서");
		store.recordInbound({
			originKey: LANE_ORIGIN,
			platformMessageId: id,
			textRef: "이어서",
			threadRef: `demo:${id}`,
		});
		store.markDispatched(id, { opRef, entryCursor: leaf });
		await final;
		await driver.stop();
	}

	/** A scripted ssh runner: each call consumes the next scripted answer in order. */
	function scriptedRun(script: (RunProcessResult | Error)[]) {
		const calls: string[][] = [];
		const run: ProcessRunner = async (argv) => {
			calls.push(argv);
			const next = script.shift();
			if (next === undefined) throw new Error("unexpected ssh call");
			if (next instanceof Error) throw next;
			return next;
		};
		return { run, calls };
	}

	const remoteHosts = () => ({ h1: { ssh: "user@h1.example" } });
	const isStop = (argv: string[]) => argv.includes("stop") && argv.includes(UNIT);
	const isShow = (argv: string[]) => argv.includes("show") && argv.includes(UNIT);
	const hasLog = (event: string) => logLines.some((line) => line.includes(event));

	test("a live scope is stopped before the second omp starts (sweep, then the pre-spawn re-probe)", async () => {
		insertRemoteLane();
		await dispatchedLaneTurn("m1");
		const { run, calls } = scriptedRun([ACTIVE, STOPPED, INACTIVE, INACTIVE]);
		const result = await recoverDispatched({
			store,
			driverFactory: factory(),
			log: log(),
			remoteHosts,
			remoteRun: run,
		});
		expect(calls.filter(isStop)).toHaveLength(1);
		expect(calls.filter(isShow)).toHaveLength(3);
		expect(calls[0]?.[6]).toBe("user@h1.example");
		expect(calls[0]?.slice(7)).toEqual(["systemctl", "--user", "show", "-p", "ActiveState", UNIT]);
		expect(drivers).toHaveLength(1);
		expect(result.interrupted).toBe(0);
		expect(hasLog("recovery_remote_scope_reaped")).toBe(true);
	});

	test("an unreachable host refuses the second omp: no driver starts, the turn's fate is reported unknown (r61 F5, r66 F4)", async () => {
		insertRemoteLane();
		await dispatchedLaneTurn("m1");
		const unreachable = new Error("ssh: connect: no route");
		const { run, calls } = scriptedRun([unreachable, unreachable]);
		const result = await recoverDispatched({
			store,
			driverFactory: factory(),
			log: log(),
			remoteHosts,
			remoteRun: run,
		});
		expect(calls).toHaveLength(2); // sweep probe, then the pre-spawn probe
		expect(drivers).toHaveLength(0);
		expect(result.interrupted).toBe(0);
		expect(result.unknown).toBe(1);
		expect(hasLog("recovery_remote_scope_check_failed")).toBe(true);
		expect(hasLog("recovery_open_failed")).toBe(true);
	});

	test("the boot sweep reaps a live scope even when no turn is waiting", async () => {
		insertRemoteLane();
		const { run, calls } = scriptedRun([ACTIVE, STOPPED, INACTIVE]);
		const result = await recoverDispatched({
			store,
			driverFactory: factory(),
			log: log(),
			remoteHosts,
			remoteRun: run,
		});
		expect(calls.filter(isStop)).toHaveLength(1);
		expect(drivers).toHaveLength(0);
		expect(result).toEqual({ answered: 0, interrupted: 0, continued: 0 });
		expect(hasLog("recovery_remote_scope_reaped")).toBe(true);
	});

	test("the boot sweep reaps a live scope on a closed lane (r71 F3)", async () => {
		insertRemoteLane();
		// Close-then-stop: the row flips to closed before the child stop runs, so a restart in that window
		// leaves a live scope on a closed lane — the sweep must still reap it.
		store.transitionLane("demo", "done-claimed", { event: "claim" });
		store.transitionLane("demo", "closed", { event: "closed" });
		const { run, calls } = scriptedRun([ACTIVE, STOPPED, INACTIVE]);
		const result = await recoverDispatched({
			store,
			driverFactory: factory(),
			log: log(),
			remoteHosts,
			remoteRun: run,
		});
		expect(calls.filter(isStop)).toHaveLength(1);
		expect(drivers).toHaveLength(0);
		expect(result).toEqual({ answered: 0, interrupted: 0, continued: 0 });
		expect(hasLog("recovery_remote_scope_reaped")).toBe(true);
	});

	test("an inactive scope is left alone and the driver starts", async () => {
		insertRemoteLane();
		await dispatchedLaneTurn("m1");
		const { run, calls } = scriptedRun([INACTIVE, INACTIVE]);
		const result = await recoverDispatched({
			store,
			driverFactory: factory(),
			log: log(),
			remoteHosts,
			remoteRun: run,
		});
		expect(calls.filter(isStop)).toHaveLength(0);
		expect(drivers).toHaveLength(1);
		expect(result.interrupted).toBe(0);
	});

	test("a local lane never touches ssh", async () => {
		insertLocalLane();
		await dispatchedLaneTurn("m1");
		const { run, calls } = scriptedRun([]);
		const result = await recoverDispatched({
			store,
			driverFactory: factory(),
			log: log(),
			remoteHosts,
			remoteRun: run,
		});
		expect(calls).toHaveLength(0);
		expect(drivers).toHaveLength(1);
		expect(result.interrupted).toBe(0);
	});
});
