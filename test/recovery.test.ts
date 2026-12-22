import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INTERRUPTED_NOTICE } from "../src/channel/failure-notice";
import type { JabbuConfig } from "../src/config";
import { OriginMailbox } from "../src/core/mailbox";
import { THREAD_CONTEXT_HEADER } from "../src/core/mailbox-thread-context";
import { isAutonomousRow } from "../src/core/mailbox-types";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { laneOriginKey, MONITOR_ORIGIN_PREFIX, TASK_ORIGIN_PREFIX } from "../src/core/origin-prefixes";
import { RECALL_HEADER } from "../src/core/recall";
import { proveToolFreeFailure } from "../src/core/tool-free-recovery";
import { COMMAND_OP_REF, CONTINUE_ID_PREFIX, composeTurnPrompt } from "../src/core/types";
import { PENDING_ALERT_AFTER, PENDING_RETRY_MS } from "../src/daemon/daemon-constants";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { PendingDispatchSweep } from "../src/daemon/daemon-sweeps";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { recoverDispatched, UNKNOWN_NOTICE } from "../src/daemon/recovery";
import { buildClosedLaneQuestion } from "../src/lanes/trigger";
import { createLogger } from "../src/log";
import { AGY_LAST_ANSWER_FILE } from "../src/omp/agy-last-answer";
import { INTERIM_CLOSING } from "../src/omp/answers";
import { OmpDriverError, type OmpEntry, type OmpFinal, type OmpOpenResult, type OmpState } from "../src/omp/driver";
import type { SessionLeaseCheck } from "../src/omp/session-lease";
import {
	CONTINUE_NOTICE,
	CONTINUE_PROMPT,
	RESTART_CUT_FILE,
	RESTART_CUT_MAX_AGE_MS,
	type RestartCutEntry,
	writeRestartCut,
} from "../src/ops/recovery-restart-cut";
import { redact } from "../src/redact";
import { injectTargetLine } from "../src/safety/inject-target";
import { peerTouchedTurnNotice } from "../src/safety/prompt";
import { Store } from "../src/store/db";
import { WikiNotes } from "../src/wiki/notes";
import {
	FakeOmpDriver,
	type FakeOmpDriverOptions,
	FakeSessionStore,
	type FakeTurnMessage,
} from "./helpers/fake-driver";
import { git, makeRepo } from "./helpers/git-fixtures";
import { noticeEntry, skillEntry } from "./helpers/skill-entries";

describe("recovery", () => {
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
		store = openBotStore(join(dir, "jabbu.db"), clock);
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
		dispatchedRow(
			id,
			text,
			{ opRef, entryCursor: options.cursor ? options.cursor(leaf) : leaf },
			options.injected === true ? { injected: true } : {},
		);
		if (options.finish) await final;
		else driver.crash(137); // the process died before any final
		await driver.stop();
		return { opRef };
	}

	/** Records inbound row `id` (thread `200000000000000001:<id>` of ORIGIN unless given) and marks it dispatched. */
	function dispatchedRow(
		id: string,
		text: string,
		dispatch: { opRef: string; entryCursor: string | null },
		row: { originKey?: string; threadRef?: string; peerUserId?: string; injected?: boolean } = {},
	): void {
		const { originKey = ORIGIN, threadRef = `200000000000000001:${id}`, ...extra } = row;
		store.recordInbound({ originKey, platformMessageId: id, textRef: text, threadRef, ...extra });
		store.markDispatched(id, dispatch);
	}

	/** Runs `prompt` to its final in a previous process bound to the `pinned` session file and records it as row m1. */
	async function pinnedTurn(pinned: string, sessionDir: string, prompt: string, text = prompt): Promise<void> {
		store.newEpoch(ORIGIN, "sess/e1", undefined, pinned);
		const previous = new FakeOmpDriver({ sessionDir, store: sessions });
		await previous.start();
		await previous.switchSession(pinned);
		const leaf = await previous.leafId();
		const final = nextFinal(previous);
		const opRef = await previous.prompt(prompt);
		dispatchedRow("m1", text, { opRef, entryCursor: leaf });
		await final;
		await previous.stop();
	}

	/** A child whose fresh open reports `freshPath` (not on disk) until `switchSession` succeeds. */
	class HealingDriver extends FakeOmpDriver {
		#reported: string | undefined;
		readonly switched: string[] = [];

		constructor(
			options: FakeOmpDriverOptions,
			private readonly freshPath: string,
			private readonly orderLog: string[],
		) {
			super(options);
		}

		override async start(): Promise<void> {
			this.orderLog.push("start");
			await super.start();
		}

		override async openSession(): Promise<OmpOpenResult> {
			this.calls.push("openSession");
			this.#reported = this.freshPath;
			return { resumed: false, sessionId: "fresh-session" };
		}

		override async state(): Promise<OmpState> {
			const state = await super.state();
			return this.#reported === undefined ? state : { ...state, sessionFile: this.#reported };
		}

		override async switchSession(sessionFile: string): Promise<{ cancelled: boolean }> {
			this.switched.push(sessionFile);
			const result = await super.switchSession(sessionFile);
			this.#reported = sessionFile;
			return result;
		}
	}

	/** Seeds a real expected session file, its fake entries with a cursor only it has, and dispatched row h1. */
	function seedHealOrigin(originKey: string): { expected: string; sessionDir: string; freshActual: string } {
		const sessionDir = join(dir, `sess-heal-${originKey.slice(-1)}`);
		mkdirSync(sessionDir, { recursive: true });
		const expected = join(sessionDir, "2026-12-16T00-00-00-000Z_heal0001.jsonl");
		writeFileSync(expected, `${JSON.stringify({ type: "session", version: 3, id: "heal0001", cwd: dir })}\n`);
		store.ensureOrigin(originKey, sessionDir);
		sessions.sessions.set(expected, {
			sessionId: "heal-expected",
			entries: [
				{ id: "e1", parentId: null, type: "model_change" },
				{ id: "e2", parentId: "e1", type: "thinking_level_change" },
				{ id: "old-leaf", parentId: "e2", type: "thinking_level_change" },
				{
					id: "old-user",
					parentId: "old-leaf",
					type: "message",
					message: { role: "user", content: [{ type: "text", text: "이어서" }] },
				},
				{
					id: "old-answer",
					parentId: "old-user",
					type: "message",
					message: { role: "assistant", content: [{ type: "text", text: "ECHO 이어서" }], stopReason: "stop" },
				},
			],
			nextId: 6,
		});
		dispatchedRow("h1", "이어서", { opRef: "op-heal", entryCursor: "old-leaf" }, { originKey, threadRef: "t-h1" });
		return { expected, sessionDir, freshActual: join(sessionDir, "2026-12-16T00-00-00-001Z_fresh001.jsonl") };
	}

	/** Boot recovery of every dispatched row with the shared fake drivers (`startError` makes them fail to start). */
	const recoverAll = (startError?: OmpDriverError) =>
		recoverDispatched({ store, driverFactory: factory(startError), log: log() });

	/** The turn-end deliveries of ORIGIN (interim deliveries left out) as [opRef, body]. */
	const turnEndDeliveries = () =>
		store
			.listDeliveries({ originKey: ORIGIN })
			.filter((d) => !d.opRef.includes(":interim:"))
			.map((d) => [d.opRef, d.body]);

	const wikiNotes = (repo: string) =>
		new WikiNotes({
			config: () => ({ client: join(dir, "wiki-client"), repos: [repo] }),
			store,
			log: log(),
			clock,
			timezone: "Asia/Seoul",
		});

	/** The one unsent wiki turn row is `opRef`'s in `repo` and lists `subjects` as its commits. */
	function expectOneWikiTurn(repo: string, opRef: string, subjects: string[]) {
		const rows = store.listUnsentWikiTurns();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ repo, opRef });
		expect(rows[0]?.commits.map((commit) => commit.subject)).toEqual(subjects);
		return rows[0];
	}

	/** Dead turn m1 whose fresh repo's before-HEAD was persisted, after which the repo committed `subject` (if given). */
	async function committedTurn(
		text: string,
		finish: boolean,
		subject?: string,
	): Promise<{ repo: string; opRef: string }> {
		const repo = makeRepo(repos);
		const headBefore = git(repo, "rev-parse", "HEAD");
		const { opRef } = await dispatchedTurn("m1", text, { finish });
		store.setCursor(`wiki-turn-heads:${opRef}`, JSON.stringify([[repo, headBefore]]));
		if (subject !== undefined) git(repo, "commit", "-q", "--allow-empty", "-m", subject);
		return { repo, opRef };
	}

	test("a child that opened another session than the pinned one: a warn line, no extra notice in the thread", async () => {
		await pinnedTurn("sess/e1/old-session.jsonl", "sess/e1", "이어서");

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

	/** Recovers a seeded heal origin whose lease check answers `lease`; the lease is asked before the driver starts. */
	async function healRecovery(healOrigin: string, lease: SessionLeaseCheck) {
		const { expected, freshActual } = seedHealOrigin(healOrigin);
		const order: string[] = [];
		const leaseArgs: Array<[string, string]> = [];
		let driver: HealingDriver | undefined;
		const result = await recoverDispatched({
			store,
			log: log(),
			driverFactory: (_origin, sessionDir) => {
				order.push("driverFactory");
				driver = new HealingDriver({ sessionDir, store: sessions }, freshActual, order);
				drivers.push(driver);
				return driver;
			},
			checkSessionLease: async (originKey, sessionFile) => {
				order.push("lease");
				leaseArgs.push([originKey, sessionFile]);
				return lease;
			},
		});
		expect(order.slice(0, 3)).toEqual(["lease", "driverFactory", "start"]);
		expect(leaseArgs).toEqual([[healOrigin, expected]]);
		return { result, switched: driver?.switched, expected };
	}

	test("AC-5: recovery asks the lease before driver.start and switches a fresh mismatch back when free", async () => {
		const HEAL_ORIGIN = "discord/dm/200000000000000002";
		const { result, switched, expected } = await healRecovery(HEAL_ORIGIN, { status: "free" });
		expect(result).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(switched).toEqual([expected]);
		expect(logLines.filter((line) => line.includes("event=recovery_cursor_failed"))).toEqual([]);
		expect(logLines.filter((line) => line.includes("event=session_resume_mismatch"))).toEqual([]);
		expect(logLines.filter((line) => line.includes("event=session_resume_healed"))).toHaveLength(1);
		expect(store.listDeliveries({ originKey: HEAL_ORIGIN }).map((d) => d.body)).toEqual(["ECHO 이어서"]);
	});

	describe("a session whose lease is not free is read from its file, never opened by a second omp", () => {
		const HELD_ORIGIN = "discord/dm/200000000000000003";
		const HELD: SessionLeaseCheck = { status: "held" };

		/** A cut turn "배포" of an origin whose session file holds the prompt and `tail`, recovered under `lease`. */
		async function recoverUnder(lease: SessionLeaseCheck, tail: readonly object[]) {
			const sessionDir = join(dir, "sess-held");
			mkdirSync(sessionDir, { recursive: true });
			const prompt = { id: "p", type: "message", message: { role: "user", content: "배포" } };
			const lines = [{ id: "c", type: "model_change" }, prompt, ...tail].map((entry) => JSON.stringify(entry));
			writeFileSync(join(sessionDir, "held.jsonl"), `${lines.join("\n")}\n`);
			store.ensureOrigin(HELD_ORIGIN, sessionDir);
			dispatchedRow("h1", "배포", { opRef: "op-h1", entryCursor: "c" }, { originKey: HELD_ORIGIN });
			writeCut([{ originKey: HELD_ORIGIN, opRef: "op-h1" }]);
			const result = await recoverDispatched({
				store,
				driverFactory: factory(),
				log: log(),
				homeDir: dir,
				now: clock.now,
				checkSessionLease: async () => lease,
			});
			expect(drivers).toHaveLength(0);
			expect(logLines.filter((line) => line.includes("event=recovery_session_not_opened"))).toHaveLength(1);
			return result;
		}

		test("held with the answer on disk: answered", async () => {
			const message = { role: "assistant", content: [{ type: "text", text: "끝" }], stopReason: "stop" };
			const answer = { id: "a", type: "message", message };
			expect(await recoverUnder(HELD, [answer])).toEqual({ answered: 1, interrupted: 0, continued: 0 });
			expect(bodies()).toEqual(["끝"]);
		});

		test("held without an answer: it may still run, so it is unknown, neither interrupted nor resumed", async () => {
			expect(await recoverUnder(HELD, [])).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
			expect(bodies()).toEqual([UNKNOWN_NOTICE]);
			expect(resumeRows()).toEqual([]);
			expect(logLines.some((line) => line.includes("reason=session_held"))).toBe(true);
		});

		test("a lease that cannot be told still resumes the cut turn (its own open asks the lease again)", async () => {
			const result = await recoverUnder({ status: "timed_out", detail: "timeout" }, []);
			expect(result).toEqual({ answered: 0, interrupted: 0, continued: 1 });
			expect(resumeRows()).toHaveLength(1);
		});
	});

	test("one origin's settle failure does not abort the boot: its rows stay dispatched, the other origin recovers", async () => {
		const POISON = "discord/dm/200000000000000009";
		store.ensureOrigin(POISON, "sess/e9");
		dispatchedRow("p1", "독", { opRef: "op-p1", entryCursor: null }, { originKey: POISON, threadRef: "t-p1" });
		dispatchedRow("ok1", "정상", { opRef: "op-ok1", entryCursor: null }, { threadRef: "t-ok1" });
		const original = store.recordTurnFailure.bind(store);
		store.recordTurnFailure = (input) => {
			if (input.originKey === POISON) throw new Error("poisoned settle");
			return original(input);
		};
		expect(await recoverAll()).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
		expect(logLines.filter((line) => line.includes("event=recovery_origin_failed"))).toHaveLength(1);
		expect(store.getInbound("p1")?.state).toBe("dispatched");
		expect(store.getInbound("ok1")?.state).not.toBe("dispatched");
	});

	test("an uncertain row is left alone by recovery and by a reopened ledger's pending replay list", async () => {
		store.recordInbound({ originKey: ORIGIN, platformMessageId: "u1", textRef: "불확실", threadRef: "t-u1" });
		store.markUncertain("u1", "steer_threw");
		const { opRef } = await dispatchedTurn("m1", "ECHO abc", { finish: true });
		expect(await recoverAll()).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.getInbound("m1")?.opRef).toBe(opRef);
		store.close();
		store = openBotStore(join(dir, "jabbu.db"), clock);
		expect(store.getInbound("u1")).toMatchObject({ state: "uncertain", uncertainReason: "steer_threw" });
		expect(store.listInbound({ state: "pending" })).toEqual([]); // what the boot replay reads
		expect(drivers.flatMap((driver) => driver.calls).some((call) => call.includes("불확실"))).toBe(false);
	});

	test("final assistant body after the cursor -> answered + exactly one delivery", async () => {
		const { opRef } = await dispatchedTurn("m1", "ECHO abc", { finish: true });
		expect(await recoverAll()).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.getInbound("m1")?.state).toBe("answered");
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => [d.body, d.threadRef, d.opRef])).toEqual([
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
		expect(await recoverAll()).toEqual({ answered: 1, interrupted: 0, continued: 0 });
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
		expect(await recoverAll()).toEqual({ answered: 2, interrupted: 0, continued: 0 });
		expect(turnEndDeliveries()).toEqual([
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
		expect(await recoverAll()).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(turnEndDeliveries()).toEqual([[turn.opRef, changed]]);
	});

	test("a followup row in a resumed (pinned) session is answered from that session file", async () => {
		const pinned = "sess/e1/old-session.jsonl";
		await pinnedTurn(pinned, "sess/e2", "B 작업", "/followup-jabbu B 작업");
		expect(await recoverAll()).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual(["ECHO B 작업"]);
		expect(drivers[0]?.calls).toEqual([`switchSession:${pinned}`]);
	});

	test("a turn whose prompt carries context blocks before [현재 요청] is answered", async () => {
		const prompt = "[이전 대화 회상]\n- 오너: 백업 경로\n\n[현재 요청]\n백업 경로 뭐였지";
		await dispatchedTurn("m1", "백업 경로 뭐였지", { finish: true, prompt });
		expect(await recoverAll()).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.getInbound("m1")?.state).toBe("answered");
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([`ECHO ${prompt}`]);
	});

	test("a turn led by the peer-taint notice block is answered", async () => {
		const prompt = composeTurnPrompt([peerTouchedTurnNotice(ORIGIN)], "피어 뒤 질문");
		await dispatchedTurn("m1", "피어 뒤 질문", { finish: true, prompt });
		expect(await recoverAll()).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([`ECHO ${prompt}`]);
	});

	test("a context-block prompt for another request, or an unfinished one, is interrupted", async () => {
		await dispatchedTurn("m1", "백업 경로 뭐였지", {
			finish: true,
			prompt: "[이전 대화 회상]\n- 오너: 백업 경로\n\n[현재 요청]\n다른 질문",
		});
		expect(await recoverAll()).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		await dispatchedTurn("m2", "백업 경로 뭐였지", {
			finish: false,
			prompt: "[이전 대화 회상]\n- 오너: 백업 경로\n\n[현재 요청]\n백업 경로 뭐였지",
		});
		expect(await recoverAll()).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(store.listDeliveries().map((d) => d.body)).toEqual([INTERRUPTED_NOTICE, INTERRUPTED_NOTICE]);
	});

	test("no assistant body after the prompt -> one interrupted notice, failed_notified, prompt never resent", async () => {
		await dispatchedTurn("m1", "lost", { finish: false });
		expect(await recoverAll()).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(store.getInbound("m1")?.state).toBe("failed_notified");
		expect(store.listDeliveries().map((d) => d.body)).toEqual([INTERRUPTED_NOTICE]);
		expect(drivers.flatMap((d) => d.calls).filter((call) => call.startsWith("prompt:"))).toEqual([]);
	});

	test("unknown_since from omp -> unknown notice, recovery itself does not throw (r66 F5)", async () => {
		await dispatchedTurn("m1", "hello", { finish: true, cursor: () => "e-does-not-exist" });
		expect(await recoverAll()).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
		expect(store.listDeliveries().map((d) => d.body)).toEqual([UNKNOWN_NOTICE]);
		expect(logLines.some((line) => line.includes("recovery_cursor_failed"))).toBe(true);
		expect(logLines.some((line) => line.includes("recovery_unknown"))).toBe(true);
	});

	const FILED = JSON.stringify({ opRef: "agy-dead-op", text: "복구된 답" });

	/** A dispatched row of a fresh agy origin whose mirror is gone (`unknown_since`), with a last-answer file. */
	const agyDeadTurn = (opRef: string, file: string | undefined, cursor: string | null = "e-does-not-exist"): string => {
		const agyOrigin = "discord/dm/200000000000000002";
		const agyDir = join(dir, "sess-agy");
		mkdirSync(agyDir, { recursive: true });
		store.ensureOrigin(agyOrigin, agyDir);
		dispatchedRow(
			"a1",
			"hello",
			{ opRef, entryCursor: cursor },
			{ originKey: agyOrigin, threadRef: "200000000000000002:a1" },
		);
		if (file !== undefined) writeFileSync(join(agyDir, AGY_LAST_ANSWER_FILE), file);
		return agyOrigin;
	};

	test("unknown_since with a matching agy last-answer file -> the filed answer is delivered", async () => {
		const agyOrigin = agyDeadTurn("agy-dead-op", FILED);
		expect(await recoverAll()).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.listDeliveries({ originKey: agyOrigin }).map((d) => d.body)).toEqual(["복구된 답"]);
		expect(store.getInbound("a1")?.state).toBe("answered");
	});

	test("a last-answer file filed under another op_ref is ignored: the turn is unknown, the stale text never sent (r66 F5)", async () => {
		const agyOrigin = agyDeadTurn("agy-dead-op", JSON.stringify({ opRef: "agy-older-op", text: "낡은 답" }));
		expect(await recoverAll()).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
		expect(store.listDeliveries({ originKey: agyOrigin }).map((d) => d.body)).toEqual([UNKNOWN_NOTICE]);
	});

	test("a plain-text last-answer file (the print driver's, no op_ref) is ignored: the turn is unknown (r66 F5)", async () => {
		const agyOrigin = agyDeadTurn("agy-dead-op", "평문 답");
		expect(await recoverAll()).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
		expect(store.listDeliveries({ originKey: agyOrigin }).map((d) => d.body)).toEqual([UNKNOWN_NOTICE]);
	});

	test("empty entry_cursor with no file -> unknown notice: no cursor view proves nothing (r66 F5)", async () => {
		await dispatchedTurn("m1", "hello", { finish: true, cursor: () => null });
		expect(store.getInbound("m1")?.entryCursor).toBeNull();
		expect(await recoverAll()).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
		expect(store.getInbound("m1")?.state).toBe("failed_notified");
		expect(store.listDeliveries().map((d) => d.body)).toEqual([UNKNOWN_NOTICE]);
	});

	test("empty entry_cursor with a matching agy last-answer file -> the filed answer is delivered (r57 recovery F1)", async () => {
		const agyOrigin = agyDeadTurn("agy-dead-op", FILED, null);
		expect(await recoverAll()).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.listDeliveries({ originKey: agyOrigin }).map((d) => d.body)).toEqual(["복구된 답"]);
		expect(store.getInbound("a1")?.state).toBe("answered");
	});

	test("omp cannot be started but a matching agy last-answer file exists -> the filed answer is delivered (r57 recovery F1)", async () => {
		const agyOrigin = agyDeadTurn("agy-dead-op", FILED);
		const startError = new OmpDriverError("omp_executable_missing", "no omp");
		expect(await recoverAll(startError)).toEqual({ answered: 1, interrupted: 0, continued: 0 });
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
		dispatchedRow("m2", "second", { opRef, entryCursor: store.getInbound("m1")?.entryCursor ?? null });
		const result = await recoverAll();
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
		expect(await recoverAll(startError)).toEqual({ answered: 0, interrupted: 0, continued: 0, unknown: 1 });
		expect(store.listDeliveries().map((d) => d.body)).toEqual([UNKNOWN_NOTICE]);
		expect(logLines.some((line) => line.includes("recovery_open_failed"))).toBe(true);
		expect(logLines.some((line) => line.includes("reason=open_failed"))).toBe(true);
	});

	test("a cursor failure of any kind consults the file, not only unknown_since (r66 F4)", async () => {
		const agyOrigin = agyDeadTurn("agy-dead-op", FILED);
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
		const agyOrigin = agyDeadTurn("agy-dead-op", FILED, "e2");
		expect(await recoverAll()).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.listDeliveries({ originKey: agyOrigin }).map((d) => d.body)).toEqual(["복구된 답"]);
	});

	test("a cursor read that succeeds with no stop-ended answer and no file is known-incomplete: interrupted (r66 F5)", async () => {
		const agyOrigin = agyDeadTurn("agy-dead-op", undefined, "e2");
		expect(await recoverAll()).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(store.listDeliveries({ originKey: agyOrigin }).map((d) => d.body)).toEqual([INTERRUPTED_NOTICE]);
	});

	test("nothing dispatched -> no driver is created", async () => {
		expect(await recoverAll()).toEqual({ answered: 0, interrupted: 0, continued: 0 });
		expect(drivers).toHaveLength(0);
	});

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

	async function cutScriptedTurn(
		id: string,
		text: string,
		script: () => FakeTurnMessage[],
	): Promise<{ opRef: string }> {
		const driver = new FakeOmpDriver({
			sessionDir: SESSION_DIR,
			store: sessions,
			holdTurns: true,
			messageEvents: true,
			script,
		});
		await driver.start();
		await driver.openSession();
		const leaf = await driver.leafId();
		const opRef = await driver.prompt(text);
		dispatchedRow(id, text, { opRef, entryCursor: leaf });
		await driver.untilScripted();
		driver.crash(137);
		await driver.stop();
		return { opRef };
	}

	test("a cut turn names only unanswered tool calls with redacted, clipped args", async () => {
		const ghToken = ["ghp", "A".repeat(36)].join("_");
		const longTail = "z".repeat(320);
		const { opRef } = await cutScriptedTurn("u1", "배포 점검", () => [
			{
				role: "assistant",
				text: "",
				stopReason: "toolUse",
				toolCalls: [{ id: "done-1", name: "read", arguments: { path: "README.md" } }],
			},
			{ role: "toolResult", text: "ok", toolCallId: "done-1" },
			{
				role: "assistant",
				text: "",
				stopReason: "toolUse",
				toolCalls: [
					{ id: "open-1", name: "bash", arguments: { command: `curl -H xoxb-TEST-0 ${ghToken} ${longTail}` } },
					{ id: "open-2", name: "wait", arguments: {} },
				],
			},
		]);
		writeCut([{ originKey: ORIGIN, opRef }]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 0, continued: 1 });
		const textRef = store.getInbound("cut-u1")?.textRef ?? "";
		expect(textRef).toContain("직전 턴의 미응답 도구 호출");
		expect(textRef).not.toContain("README.md");
		expect(textRef).not.toContain("xoxb-TEST-0");
		expect(textRef).not.toContain(ghToken);
		expect(textRef).toContain("- bash ");
		expect(textRef).toContain("…");
		expect(textRef).toContain("\n- wait");
	});

	test("unanswered tool calls match duplicate ids FIFO and cap the list at 8 with overflow count", async () => {
		const { opRef } = await cutScriptedTurn("u2", "반복 호출", () => [
			{
				role: "assistant",
				text: "",
				stopReason: "toolUse",
				toolCalls: [{ id: "call-0", name: "first_done", arguments: { step: 1 } }],
			},
			{
				role: "assistant",
				text: "",
				stopReason: "toolUse",
				toolCalls: Array.from({ length: 10 }, (_, i) => ({
					id: i === 0 ? "call-0" : `open-${i}`,
					name: `tool_${i}`,
				})),
			},
			{ role: "toolResult", text: "ok", toolCallId: "call-0" },
		]);
		writeCut([{ originKey: ORIGIN, opRef }]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 0, continued: 1 });
		const textRef = store.getInbound("cut-u2")?.textRef ?? "";
		expect(textRef).not.toContain("first_done");
		for (let i = 0; i < 8; i++) expect(textRef).toContain(`- tool_${i}`);
		expect(textRef).not.toContain("- tool_8");
		expect(textRef).toContain("- 외 2건");
	});

	test("a cut turn with only answered tool calls keeps CONTINUE_PROMPT unchanged", async () => {
		const { opRef } = await cutScriptedTurn("u3", "도구 완료", () => [
			{ role: "assistant", text: "", stopReason: "toolUse", toolCalls: [{ id: "done-1", name: "read" }] },
			{ role: "toolResult", text: "ok", toolCallId: "done-1" },
		]);
		writeCut([{ originKey: ORIGIN, opRef }]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 0, continued: 1 });
		expect(store.getInbound("cut-u3")?.textRef).toBe(CONTINUE_PROMPT);
	});

	/** A cut `/skill:` turn as omp records it: a user-attributed custom entry, then `tail`. */
	function cutSkillTurn(id: string, tail: readonly FakeTurnMessage[]): void {
		const { entries } = sessions.open(SESSION_DIR);
		const text = "/skill:deploy 운영";
		entries.push(skillEntry(`${id}-p`, text));
		for (const [i, step] of tail.entries()) {
			const calls = (step.toolCalls ?? []).map((call) => ({ type: "toolCall", ...(call as { name: string }) }));
			const content = [{ type: "text", text: step.text }, ...calls];
			entries.push({ id: `${id}-${i}`, type: "message", message: { ...step, content } });
		}
		dispatchedRow(id, text, { opRef: `op-${id}`, entryCursor: FRESH_LEAF });
		writeCut([{ originKey: ORIGIN, opRef: `op-${id}` }]);
	}

	test("a cut /skill: turn resumes with its unanswered tool calls named", async () => {
		const call = { id: "c1", name: "bash", arguments: { command: "deploy --prod" } };
		cutSkillTurn("s1", [{ role: "assistant", text: "", stopReason: "toolUse", toolCalls: [call] }]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 0, continued: 1 });
		expect(store.getInbound("cut-s1")?.textRef).toContain('- bash {"command":"deploy --prod"}');
	});

	test("a cut /skill: turn that already ended with an answer is answered, not resumed", async () => {
		cutSkillTurn("s2", [{ role: "assistant", text: "배포 끝", stopReason: "stop" }]);
		expect(await recover()).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(resumeRows()).toEqual([]);
		expect(bodies()).toEqual(["배포 끝"]);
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
		dispatchedRow("mon1", "check", { opRef: "op-mon", entryCursor: FRESH_LEAF }, { originKey: monitor });
		writeCut([{ originKey: monitor, opRef: "op-mon" }]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 1, continued: 0 });

		dispatchedRow(
			"cut-m0",
			"resume",
			{ opRef: "op-resume", entryCursor: FRESH_LEAF },
			{ threadRef: "200000000000000001:m0" },
		);
		writeCut([{ originKey: ORIGIN, opRef: "op-resume" }]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 1, continued: 0 });

		const stale = await dispatchedTurn("m2", "b", { finish: false });
		writeCut([{ originKey: ORIGIN, opRef: stale.opRef }], RESTART_CUT_MAX_AGE_MS + 1);
		expect(await recover()).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(logLines.filter((line) => line.includes("event=restart_cut_stale"))).toHaveLength(1);

		expect(resumeRows().map((row) => row.platformMessageId)).toEqual(["cut-m0"]);
		expect(bodies()).toEqual([INTERRUPTED_NOTICE, INTERRUPTED_NOTICE, INTERRUPTED_NOTICE]);
	});

	function insertLane(lane: string, closed: boolean): void {
		store.insertLane({
			name: lane,
			title: lane,
			threadRef: `300000000000000001:${lane}`,
			originKey: laneOriginKey(lane),
			cwd: "/work/repo",
			sessionDir: `sess/${lane}`,
			meta: { startedAt: clock.now(), lastProgressAt: clock.now(), steerSeq: 0, repo: "/work/repo" },
		});
		if (closed) {
			store.transitionLane(lane, "done-claimed", { event: "claim" });
			store.transitionLane(lane, "closed", { event: "closed" });
		}
	}

	/** A cut-listed dispatched row (no answer to find) in a lane's origin; `closed` closes the lane first. */
	function laneRow(lane: string, id: string, text: string, closed: boolean): RestartCutEntry {
		const originKey = laneOriginKey(lane);
		if (store.getLane(lane) === undefined) {
			insertLane(lane, closed);
		}
		const threadRef = `300000000000000001:${lane}`;
		dispatchedRow(id, text, { opRef: `op-${id}`, entryCursor: FRESH_LEAF }, { originKey, threadRef });
		return { originKey, opRef: `op-${id}` };
	}

	test("a closed lane's work turn is interrupted, not resumed; an open lane's work turn still resumes", async () => {
		writeCut([laneRow("done", "w1", "기능 A 구현", true), laneRow("busy", "w2", "기능 B 구현", false)]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 1, continued: 1 });
		expect(resumeRows().map((row) => row.platformMessageId)).toEqual(["cut-w2"]);
		expect(store.getInbound("w1")?.state).toBe("failed_notified");
		expect(bodies().sort()).toEqual([CONTINUE_NOTICE, INTERRUPTED_NOTICE].sort());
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
		dispatchedRow("r1", "작업", { opRef: "refused:r1", entryCursor: null }, { threadRef: "t-r1" });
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
		] as const)
			dispatchedRow(id, "x", { opRef, entryCursor: FRESH_LEAF });
		writeCut([
			{ originKey: ORIGIN, opRef: "lane:work:1" },
			{ originKey: ORIGIN, opRef: "task:T-1" },
			{ originKey: ORIGIN, opRef: "compact:c1" },
		]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 3, continued: 0 });
		expect(resumeRows()).toEqual([]);
	});

	test("a removed chat command's old row still counts as a command: only the prompt after it is resumed", async () => {
		const removed = ["distill", "handoff", "usage", "usage-reset", "thinking", "fast"];
		for (const name of removed)
			dispatchedRow(`old-${name}`, `!${name}`, { opRef: `${name}:old-${name}`, entryCursor: FRESH_LEAF });
		const { opRef } = await dispatchedTurn("m1", "긴 작업", { finish: false });
		writeCut([
			...removed.map((name) => ({ originKey: ORIGIN, opRef: `${name}:old-${name}` })),
			{ originKey: ORIGIN, opRef },
		]);
		expect(await recover()).toEqual({ answered: 0, interrupted: removed.length, continued: 1 });
		expect(resumeRows().map((row) => row.platformMessageId)).toEqual(["cut-m1"]);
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
		const { repo, opRef } = await committedTurn("긴 작업", false, "feat: 죽은 턴의 커밋");
		writeCut([{ originKey: ORIGIN, opRef }]);
		const notes = wikiNotes(repo);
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
		expectOneWikiTurn(repo, opRef, ["feat: 죽은 턴의 커밋"]);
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
		dispatchedRow(
			"n1",
			"y",
			{ opRef: "op-d2", entryCursor: FRESH_LEAF },
			{ originKey: other, threadRef: "200000000000000002:n1" },
		);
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
			dispatchedRow(id, "x", { opRef: `op-${id}`, entryCursor: FRESH_LEAF }, extra);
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

	test("a message held by the restart drain waits behind the resume row, whose 직전 턴 is the cut one", async () => {
		const { opRef } = await dispatchedTurn("m1", "A 저장소 배포", { finish: false });
		store.recordInbound({ originKey: ORIGIN, platformMessageId: "m2", textRef: "B 문서 요약", threadRef: "t-m2" });
		writeCut([{ originKey: ORIGIN, opRef }]);
		expect(await recover()).toEqual({ answered: 0, interrupted: 0, continued: 1 });
		drivers.length = 0;
		const router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: log(),
			statusProvider: () => "status",
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true });
				drivers.push(driver);
				return driver;
			},
		});
		await router.mailbox(ORIGIN).resumePending();
		const sent = drivers.flatMap((d) => d.calls).filter((call) => /^(prompt|steer):/.test(call));
		await router.close();
		expect(sent).toHaveLength(2);
		expect(sent[0]).toStartWith("prompt:");
		expect(sent[0]).toEndWith(CONTINUE_PROMPT);
		expect(sent[1]).toStartWith("steer:");
		expect(sent[1]).toEndWith("B 문서 요약");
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
		expect((store.getInbound("cut-m1")?.textRef ?? "").split("\n")).toEqual([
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
		expect((store.getInbound("cut-m1")?.textRef ?? "").split("\n")).toEqual([
			CONTINUE_PROMPT,
			`잠금 파일 있음: ${join(gitdir, "index.lock")} — 다른 git 프로세스가 없는지 확인한 뒤 처리하세요`,
		]);
		expect(existsSync(join(gitdir, "index.lock"))).toBe(true);
	});

	const recoverWiki = (repo: string, homeDir?: string) =>
		recoverDispatched({
			store,
			driverFactory: factory(),
			log: log(),
			now: clock.now,
			recordDeadTurnHeads: (turn) => wikiNotes(repo).recordTurn(turn),
			...(homeDir === undefined ? {} : { homeDir }),
		});

	test("an interrupted turn that committed reaches the wiki turn notes from its persisted before-HEADs", async () => {
		const { repo, opRef } = await committedTurn("커밋해줘", false, "feat: 죽은 턴의 커밋");
		expect(await recoverWiki(repo)).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(expectOneWikiTurn(repo, opRef, ["feat: 죽은 턴의 커밋"])?.conclusion).toBe(INTERRUPTED_NOTICE);
		expect(store.getCursor(`wiki-turn-heads:${opRef}`)).toBeUndefined();
	});

	test("a recovered answer's turn also records its commits, with the answer as the conclusion", async () => {
		const { repo, opRef } = await committedTurn("ECHO abc", true, "feat: 답한 턴의 커밋");
		expect(await recoverWiki(repo)).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(expectOneWikiTurn(repo, opRef, ["feat: 답한 턴의 커밋"])?.conclusion).toBe("ECHO ECHO abc");
		expect(store.getCursor(`wiki-turn-heads:${opRef}`)).toBeUndefined();
	});

	test("no HEAD change -> no turn row, but the cursor is still dropped", async () => {
		const { repo, opRef } = await committedTurn("lost", false);
		expect(await recoverWiki(repo)).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(store.listUnsentWikiTurns()).toEqual([]);
		expect(store.getCursor(`wiki-turn-heads:${opRef}`)).toBeUndefined();
	});

	test("an unreadable before-HEADs cursor is dropped with a warning and no turn row", async () => {
		const repo = makeRepo(repos);
		const { opRef } = await dispatchedTurn("m1", "lost", { finish: false });
		store.setCursor(`wiki-turn-heads:${opRef}`, "not json");
		expect(await recoverWiki(repo)).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(store.listUnsentWikiTurns()).toEqual([]);
		expect(store.getCursor(`wiki-turn-heads:${opRef}`)).toBeUndefined();
		expect(logLines.some((line) => line.includes("turn_head_cursor_bad"))).toBe(true);
	});

	test("a resumed (continued) turn still records its dead turn's commits: the new turn owns only its own range (r57 recovery F2)", async () => {
		const { repo, opRef } = await committedTurn("긴 작업", false, "feat: 죽은 턴의 커밋");
		writeCut([{ originKey: ORIGIN, opRef }]);
		expect(await recoverWiki(repo, dir)).toEqual({ answered: 0, interrupted: 0, continued: 1 });
		expectOneWikiTurn(repo, opRef, ["feat: 죽은 턴의 커밋"]);
		expect(store.getCursor(`wiki-turn-heads:${opRef}`)).toBeUndefined();
	});

	test("an orphan wiki-turn-heads cursor with only settled rows is swept at boot, a live turn's cursor is kept (r57 F-4)", async () => {
		const repo = makeRepo(repos);
		const headBefore = git(repo, "rev-parse", "HEAD");
		const { opRef } = await dispatchedTurn("m1", "살아있는 턴", { finish: false });
		store.setCursor(`wiki-turn-heads:${opRef}`, JSON.stringify([[repo, headBefore]]));
		const settledOp = "op-settled";
		store.setCursor(`wiki-turn-heads:${settledOp}`, JSON.stringify([[repo, headBefore]]));
		dispatchedRow("settled-1", "끝난 요청", { opRef: settledOp, entryCursor: null }, { threadRef: "t-settled-1" });
		store.discard("settled-1");
		// No recorder: flushDeadTurnHeads keeps the live turn's cursor, so only the sweep may drop one.
		const result = await recoverDispatched({ store, driverFactory: factory(), log: log(), now: clock.now });
		expect(result).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(store.getCursor(`wiki-turn-heads:${settledOp}`)).toBeUndefined();
		expect(store.getCursor(`wiki-turn-heads:${opRef}`)).toBeDefined();
		expect(logLines.some((line) => line.includes("turn_head_orphan_swept"))).toBe(true);
	});

	/** Dispatches a committing dead turn at `dispatchAt`, recovers it at `recoverAt`; returns its one turn row's day. */
	async function deadTurnDay(dispatchAt: number, recoverAt: number): Promise<string | undefined> {
		const restore = clock.now;
		try {
			clock.now = () => dispatchAt;
			const { repo } = await committedTurn("커밋해줘", false, "feat: 죽은 턴의 커밋");
			clock.now = () => recoverAt;
			expect(await recoverWiki(repo)).toEqual({ answered: 0, interrupted: 1, continued: 0 });
			const rows = store.listUnsentWikiTurns();
			expect(rows).toHaveLength(1);
			return rows[0]?.day;
		} finally {
			clock.now = restore;
		}
	}

	test("a dead turn's note is dated at dispatch, not at recovery across midnight", async () => {
		const dispatchAt = Date.parse("2026-11-30T01:00:00Z"); // 2026-11-30 10:00 KST
		const recoverAt = Date.parse("2026-12-02T01:00:00Z"); // two days later
		expect(await deadTurnDay(dispatchAt, recoverAt)).toBe("20261130");
	});

	test("a dead turn recovered the same day is dated that day", async () => {
		const dispatchAt = Date.parse("2026-11-30T01:00:00Z"); // 2026-11-30 10:00 KST
		expect(await deadTurnDay(dispatchAt, dispatchAt)).toBe("20261130");
	});

	test("a recovered answer with no commits still leaves a turn row", async () => {
		const longText = `ECHO ${"가".repeat(400)}`;
		const { repo, opRef } = await committedTurn(longText, true);
		expect(await recoverWiki(repo)).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		const rows = store.listUnsentWikiTurns();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ repo: "", opRef });
		expect(rows[0]?.conclusion).toBe(`ECHO ${longText}`);
	});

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
		const migrated = openBotStore(path, clock);
		expect(migrated.getInbound("200000000000000001:9.9")?.threadRef).toBe("200000000000000001:9.9");
		migrated.recordInbound({
			originKey: ORIGIN,
			platformMessageId: "200000000000000001:10.1",
			textRef: "new",
			threadRef: "200000000000000001:9.9",
		});
		expect(migrated.getInbound("200000000000000001:10.1")?.threadRef).toBe("200000000000000001:9.9");
		migrated.close();
	});

	const markOf = (originKey: string) => store.getCursor(`restart_check:${originKey}`);
	/** A dispatched row of `originKey` (its own origin record, fresh leaf) that recovery closes as interrupted. */
	const deadRow = (originKey: string, id: string, opRef: string) => {
		store.ensureOrigin(originKey, SESSION_DIR);
		dispatchedRow(id, "작업", { opRef, entryCursor: FRESH_LEAF }, { originKey, threadRef: `t-${id}` });
	};

	test("an interrupted turn and an open-session-failed (unknown) turn mark their op ref", async () => {
		const { opRef } = await dispatchedTurn("m1", "lost", { finish: false });
		expect(await recoverAll()).toMatchObject({ interrupted: 1 });
		expect(markOf(ORIGIN)).toBe(opRef);

		store.deleteCursor(`restart_check:${ORIGIN}`);
		const unknown = await dispatchedTurn("m2", "lost", { finish: false });
		expect(await recoverAll(new OmpDriverError("omp_executable_missing", "boom"))).toMatchObject({ unknown: 1 });
		expect(markOf(ORIGIN)).toBe(unknown.opRef);
	});

	test("a cut-<id> continuation row closed as interrupted is marked too", async () => {
		deadRow(ORIGIN, `${CONTINUE_ID_PREFIX}m1`, "op-cont");
		expect(await recoverAll()).toMatchObject({ interrupted: 1 });
		expect(markOf(ORIGIN)).toBe("op-cont");
	});

	test("a planned-restart continuation, an answered turn, and non-conversation closes leave no mark", async () => {
		// continued: the cut record lists the turn
		const cut = await dispatchedTurn("m1", "긴 작업", { finish: false });
		writeCut([{ originKey: ORIGIN, opRef: cut.opRef }], 1000);
		expect(
			await recoverDispatched({ store, driverFactory: factory(), log: log(), homeDir: dir, now: clock.now }),
		).toEqual({ answered: 0, interrupted: 0, continued: 1 });
		expect(markOf(ORIGIN)).toBeUndefined();
		// answered
		await dispatchedTurn("m2", "hello", { finish: true });
		expect(await recoverAll()).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(markOf(ORIGIN)).toBeUndefined();
		// closed lane, closed (gone) task, monitor, command op: each closes as interrupted without a mark
		const lane = laneOriginKey("done");
		insertLane("done", true);
		const task = `${TASK_ORIGIN_PREFIX}T-9`;
		const monitor = `${MONITOR_ORIGIN_PREFIX}mon1`;
		expect(COMMAND_OP_REF.test("lane:work:1")).toBe(true);
		deadRow(lane, "w1", "op-lane");
		deadRow(task, "w2", "op-task");
		deadRow(monitor, "w3", "op-mon");
		deadRow(ORIGIN, "w4", "lane:work:1");
		const result = await recoverAll();
		expect(result.interrupted + (result.unknown ?? 0)).toBe(4);
		for (const originKey of [ORIGIN, lane, task, monitor]) expect(markOf(originKey)).toBeUndefined();
	});
});

describe("recovery-prompt", () => {
	/**
	 * A child whose final never reaches the mailbox: the turn finishes in the session, the daemon dies before it
	 * records the answer. `finished()` lets the test wait for that final without the mailbox seeing it.
	 */
	class DyingDaemonDriver extends FakeOmpDriver {
		override onFinal(_listener: (final: OmpFinal) => void): () => void {
			return () => undefined;
		}

		finished(): Promise<void> {
			const { promise, resolve } = Promise.withResolvers<void>();
			const off = super.onFinal(() => {
				off();
				resolve();
			});
			return promise;
		}
	}

	const clock = { now: () => Date.UTC(2026, 10, 1) };
	let dir: string;
	let store: Store;
	let sessions: FakeSessionStore;
	let router: OriginRouter;
	let drivers: Map<string, DyingDaemonDriver>;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-recovery-prompt-"));
		store = openBotStore(join(dir, "jabbu.db"), clock);
		sessions = new FakeSessionStore();
		drivers = new Map();
		router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: () => undefined, clock, redact }),
			statusProvider: () => "status: ok",
			recallEnabled: () => true,
			driverFactory: (origin, sessionDir) => {
				const driver = new DyingDaemonDriver({
					sessionDir,
					store: sessions,
					holdTurns: true,
					respond: () => "끝난 답",
				});
				drivers.set(origin, driver);
				return driver;
			},
		});
	});

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	/** Routes the owner message through the real mailbox, lets omp finish the turn unseen, then "restarts". */
	async function finishedUnseen(originKey: string, threadRef: string, id: string, text: string): Promise<string> {
		await router.route({ platformMessageId: id, originKey, ownerVerified: true, text, threadRef });
		const driver = drivers.get(originKey);
		if (driver === undefined) throw new Error(`no driver for ${originKey}`);
		const composed = driver.calls.find((call) => call.startsWith("prompt:"))?.slice("prompt:".length) ?? "";
		// The Discord target line leads; the block under test follows it.
		const targetHead = `${injectTargetLine(originKey, text)}\n\n`;
		expect(composed.startsWith(targetHead)).toBe(true);
		const prompt = composed.slice(targetHead.length);
		const finished = driver.finished();
		driver.release();
		await finished;
		await router.close();
		expect(store.getInbound(id)?.state).toBe("dispatched");
		return prompt;
	}

	const recover = () =>
		recoverDispatched({
			store,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
			log: createLogger({ sink: () => undefined, clock, redact }),
		});

	test("a recall-prefixed turn that finished before the restart is answered", async () => {
		store.ensureOrigin("discord/ch/300000000000000001/t/1000001", join(dir, "seed"));
		store.recordInbound({
			originKey: "discord/ch/300000000000000001/t/1000001",
			platformMessageId: "300000000000000001:1000001#seed",
			textRef: "백업 경로는 /srv/backup 으로 정했어",
			threadRef: "300000000000000001:1000001",
		});
		const prompt = await finishedUnseen(
			"discord/ch/300000000000000001/t/5000001",
			"300000000000000001:5000001",
			"300000000000000001:5000002",
			"저번에 정한 백업 경로 뭐였지",
		);
		expect(prompt.startsWith(`${RECALL_HEADER}\n`)).toBe(true);

		expect(await recover()).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.getInbound("300000000000000001:5000002")?.state).toBe("answered");
		expect(store.listDeliveries({ originKey: "discord/ch/300000000000000001/t/5000001" }).map((d) => d.body)).toEqual([
			"끝난 답",
		]);
	});

	test("a fresh thread session's context-prefixed first turn is answered", async () => {
		store.ensureOrigin("discord/ch/300000000000000001", join(dir, "seed"));
		store.recordInbound({
			originKey: "discord/ch/300000000000000001",
			platformMessageId: "300000000000000001:6000001",
			textRef: "스레드 시작 메시지 내용",
			threadRef: "300000000000000001:6000001",
		});
		const prompt = await finishedUnseen(
			"discord/ch/300000000000000001/t/6000001",
			"300000000000000001:6000001",
			"300000000000000001:6000002",
			"이어서 정리해줘",
		);
		expect(prompt.startsWith(THREAD_CONTEXT_HEADER)).toBe(true);

		expect(await recover()).toEqual({ answered: 1, interrupted: 0, continued: 0 });
		expect(store.listDeliveries({ originKey: "discord/ch/300000000000000001/t/6000001" }).map((d) => d.body)).toEqual([
			"끝난 답",
		]);
	});
});

/** A `dispatch:` incident left standing across a restart must not swallow the next stuck-dispatch outage (r48 F3). */
describe("a tool-free failure with omp notices around the request", () => {
	const REQUEST = "상태 확인해 줘";
	const message = (id: string, body: Record<string, unknown>): OmpEntry => ({ id, type: "message", message: body });
	const user = (text: string): OmpEntry => message("u1", { role: "user", content: [{ type: "text", text }] });
	const failed = message("a1", {
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: "503 upstream overloaded",
	});
	const plain = proveToolFreeFailure([user(REQUEST), failed], REQUEST);

	test("a notice before or after the request leaves the verdict as it is without one", () => {
		expect(plain).toMatchObject({ assistantEntryId: "a1", reason: "503 upstream overloaded" });
		const before = noticeEntry("n1", "orchestrate-notice");
		const after = noticeEntry("n2", "omp-super:directive");
		for (const entries of [
			[user(REQUEST), after, failed],
			[before, user(REQUEST), failed],
			[before, user(REQUEST), after, failed],
		])
			expect(proveToolFreeFailure(entries, REQUEST)).toEqual(plain);
		const skill = "/skill:deploy 운영";
		expect(proveToolFreeFailure([skillEntry("u1", skill), after, failed], skill)).toEqual(plain);
	});

	test("an agent message, one of unknown origin or an unknown entry type inside the turn still proves nothing", () => {
		const { attribution: _dropped, ...unattributed } = noticeEntry("n1", "async-result");
		for (const inside of [
			{ ...unattributed, attribution: "agent" },
			unattributed,
			{ id: "n1", type: "a_later_type", attribution: "user" },
		])
			expect(proveToolFreeFailure([user(REQUEST), inside, failed], REQUEST)).toBeUndefined();
	});

	test("the next owner input still ends the turn, also when it is a skill request", () => {
		const done = message("a2", { role: "assistant", content: [], stopReason: "stop" });
		expect(proveToolFreeFailure([user(REQUEST), failed, skillEntry("u2", "/skill:deploy"), done], REQUEST)).toEqual(
			plain,
		);
	});
});

describe("PendingDispatchSweep restart incident", () => {
	const ORIGIN = "discord/dm/200000000000000001";
	let dir: string;
	let now: number;
	let store: Store;
	let notices: string[];
	let failResume: boolean;
	let ctx: DaemonContext;

	const waiters: Array<() => void> = [];
	async function waitForNotices(n: number): Promise<void> {
		while (notices.length < n) await new Promise<void>((resolve) => waiters.push(resolve));
	}

	const dispatchIncidentRow = () =>
		(store as unknown as { db: Database }).db
			.query("SELECT status FROM alert_incidents WHERE scope = ?")
			.get(`dispatch:${ORIGIN}`) as { status: string } | null;

	/**
	 * The progress settle runs async after the retry: wait until it has resolved the standing incident before
	 * re-sticking the origin, so the next stuck episode counts on a fresh streak instead of sharing the old state.
	 */
	async function waitForIncidentResolved(): Promise<void> {
		for (let i = 0; i < 100; i++) {
			if (dispatchIncidentRow()?.status === "resolved") return;
			await Promise.resolve();
		}
		throw new Error("standing dispatch incident was not resolved after progress");
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-pending-dispatch-"));
		now = Date.UTC(2026, 11, 3, 12, 0, 0);
		const clock = { now: () => now };
		store = new Store({ path: ":memory:", clock, redact });
		store.ensureOrigin(ORIGIN, "sess/e1");
		notices = [];
		failResume = true;
		// The mailbox drain: a failed resume strands the row; a successful one answers it (the row leaves pending).
		const mailbox = {
			state: { busy: false },
			resumePending: (): Promise<void> => {
				if (failResume) return Promise.reject(new Error("database is locked"));
				for (const row of store.listInbound({ state: "pending" }))
					if (row.originKey === ORIGIN) store.discard(row.platformMessageId);
				return Promise.resolve();
			},
		};
		const router = { draining: false, mailbox: (_originKey: string) => mailbox };
		ctx = {
			options: {
				config: { homeDir: dir, channels: { discord: { alertChannelId: "alert-ch" } } } as unknown as JabbuConfig,
				pendingRetryMs: PENDING_RETRY_MS,
			} as unknown as DaemonOptions,
			clock,
			log: createLogger({ sink: () => {}, clock, redact }),
			channels: {},
			adapters: new Map([
				[
					"discord",
					{
						postNotice: async (_channel: string, text: string) => {
							notices.push(text);
							for (const resolve of waiters.splice(0)) resolve();
							return true;
						},
					},
				],
			]),
			frozen: () => undefined,
			store,
			router,
		} as unknown as DaemonContext;
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function strandRow(id: string): void {
		const { inserted } = store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: id,
			textRef: "stuck",
			threadRef: id,
		});
		expect(inserted).toBe(true);
	}

	/** Advances past the retry cadence and runs the sweep `times` times, synchronously: the async retry settlements drain in order when the test next awaits. */
	function retryCycle(sweep: PendingDispatchSweep, times: number): void {
		for (let i = 0; i < times; i++) {
			now += PENDING_RETRY_MS + 1_000;
			sweep.sweep();
		}
	}

	test("progress after a restart resolves the standing incident, so a repeat stuck dispatch re-alerts within 24h", async () => {
		const sweep1 = new PendingDispatchSweep(ctx);
		strandRow("msg-1");
		retryCycle(sweep1, PENDING_ALERT_AFTER);
		await waitForNotices(1);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("보내지 못하고");

		// Restart: a new sweep over the same store has no memory of the streak.
		const sweep2 = new PendingDispatchSweep(ctx);
		failResume = false;
		now += PENDING_RETRY_MS + 1_000;
		sweep2.sweep(); // the retry succeeds: the row leaves pending with a fresh (zero) streak
		expect(store.getInbound("msg-1")?.state).not.toBe("pending");
		await waitForIncidentResolved();

		// The origin gets stuck again well inside the 24h repeat window.
		strandRow("msg-2");
		failResume = true;
		retryCycle(sweep2, PENDING_ALERT_AFTER);
		await waitForNotices(2);
		expect(notices).toHaveLength(2);
		expect(notices[1]).toContain("보내지 못하고");
	});
});
