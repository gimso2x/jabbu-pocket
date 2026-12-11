import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INTERRUPTED_NOTICE } from "../src/channel/failure-notice";
import { resolveSessionContextBlock, spendTurnContextCursors } from "../src/core/mailbox-handoff";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import {
	CUT_CALL_CHECK,
	clearRestartCheck,
	markRestartCheck,
	RESTART_CHECK_NOTE,
	restartCheckNote,
} from "../src/core/restart-check";
import type { InboundRecord } from "../src/core/types";
import { recoverDispatched } from "../src/daemon/recovery";
import { createLogger } from "../src/log";
import { OmpDriverError } from "../src/omp/driver";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { CONTINUE_PROMPT } from "../src/ops/recovery-restart-cut";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";

const ORIGIN = "discord/dm/200000000000000011";
const OTHER = "discord/dm/200000000000000012";
const HANDOFF_KEY = `handoff:${ORIGIN}`;

let dir: string;
let sessionsRoot: string;
let store: Store;
let drivers: FakeOmpDriver[];
let sessionStore: FakeSessionStore;
let router: OriginRouter;
let failPrompts: number;
let counter = 0;

const clock = { now: () => 2_000_000 };
const log = () => createLogger({ sink: () => undefined, clock, redact });

function makeRouter(): OriginRouter {
	return new OriginRouter({
		timezone: "Asia/Seoul",
		store,
		clock,
		sessionsRoot,
		log: log(),
		statusProvider: () => "status",
		driverFactory: (_origin, sessionDir) => {
			const driver = new FakeOmpDriver({ sessionDir, store: sessionStore, holdTurns: true });
			const prompt = driver.prompt.bind(driver);
			driver.prompt = async (text) => {
				if (failPrompts > 0) {
					failPrompts--;
					throw new OmpDriverError("rpc_error", "prompt refused");
				}
				return prompt(text);
			};
			drivers.push(driver);
			return driver;
		},
	});
}

function msg(text: string): InboundRecord {
	const id = `r${++counter}`;
	return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: `t-${id}` };
}

const allPrompts = (): string[] =>
	drivers.flatMap((d) => d.calls.filter((c) => c.startsWith("prompt:")).map((c) => c.slice("prompt:".length)));

/** Routes a message and lets its held turn finish; the prompt has been sent by then. */
async function chatTurn(text: string): Promise<void> {
	await router.route(msg(text));
	const driver = drivers.at(-1);
	if (!driver) throw new Error("no driver started");
	const seen = Promise.withResolvers<void>();
	const off = driver.onFinal(() => {
		off();
		seen.resolve();
	});
	driver.release();
	await seen.promise;
	await router.mailbox(ORIGIN).sweepIdle();
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-restart-check-"));
	sessionsRoot = join(dir, "sessions");
	store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
	drivers = [];
	failPrompts = 0;
	sessionStore = new FakeSessionStore();
	router = makeRouter();
});

afterEach(async () => {
	await router.close();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("restart check cursor", () => {
	test("note shape; read leaves the cursor, spend clears it with the handoff cursor and spares other origins", () => {
		expect(RESTART_CHECK_NOTE.startsWith("[재시작 확인]")).toBe(true);
		expect(RESTART_CHECK_NOTE.endsWith(CUT_CALL_CHECK)).toBe(true);
		expect(CONTINUE_PROMPT).toContain(CUT_CALL_CHECK);
		expect(restartCheckNote(store, ORIGIN)).toBeNull();
		markRestartCheck(store, ORIGIN, "op-1");
		markRestartCheck(store, OTHER, "op-2");
		store.setCursor(HANDOFF_KEY, "{}");
		expect(restartCheckNote(store, ORIGIN)).toBe(RESTART_CHECK_NOTE);
		expect(restartCheckNote(store, ORIGIN)).toBe(RESTART_CHECK_NOTE);
		spendTurnContextCursors(store, ORIGIN);
		expect(restartCheckNote(store, ORIGIN)).toBeNull();
		expect(store.getCursor(HANDOFF_KEY)).toBeUndefined();
		expect(restartCheckNote(store, OTHER)).toBe(RESTART_CHECK_NOTE);
		clearRestartCheck(store, OTHER);
		expect(restartCheckNote(store, OTHER)).toBeNull();
	});

	test("resolveSessionContextBlock: note alone, or in front of the picked block", () => {
		store.ensureOrigin(ORIGIN, sessionDirFor(sessionsRoot, ORIGIN, 1));
		store.recordInbound({ originKey: ORIGIN, platformMessageId: "q1", textRef: "질문", threadRef: "t-q1" });
		const row = store.getInbound("q1");
		const epoch = store.getOrigin(ORIGIN)?.epoch;
		if (!row || epoch === undefined) throw new Error("fixture missing");
		const deps = { store, originKey: ORIGIN };
		const none = { coldResume: undefined, rotated: false, fresh: false };
		markRestartCheck(store, ORIGIN, "op-1");
		expect(resolveSessionContextBlock(deps, row, none)).toBe(RESTART_CHECK_NOTE);
		store.setCursor(HANDOFF_KEY, JSON.stringify({ previousEpoch: epoch - 1, targetEpoch: epoch, note: "인계 메모" }));
		const withNote = resolveSessionContextBlock(deps, row, none);
		clearRestartCheck(store, ORIGIN);
		const block = resolveSessionContextBlock(deps, row, none);
		expect(block).toContain("인계 메모");
		expect(withNote).toBe(`${RESTART_CHECK_NOTE}\n\n${block}`);
	});
});

describe("restart check in the next turn", () => {
	test("first prompt carries the line, the cursor is spent, the next prompt is clean", async () => {
		markRestartCheck(store, ORIGIN, "op-1");
		await chatTurn("첫 질문");
		expect(allPrompts()[0]).toContain("[재시작 확인]");
		expect(restartCheckNote(store, ORIGIN)).toBeNull();
		await chatTurn("두 번째 질문");
		expect(allPrompts()).toHaveLength(2);
		expect(allPrompts()[1]).not.toContain("[재시작 확인]");
	});

	test("a refused prompt keeps the cursor and the retry carries the line", async () => {
		markRestartCheck(store, ORIGIN, "op-1");
		failPrompts = 1;
		await router.route(msg("실패할 질문"));
		expect(allPrompts()).toEqual([]);
		expect(restartCheckNote(store, ORIGIN)).toBe(RESTART_CHECK_NOTE);
		await chatTurn("재시도");
		expect(allPrompts()[0]).toContain("[재시작 확인]");
		expect(restartCheckNote(store, ORIGIN)).toBeNull();
	});

	test("unplanned restart recovery marks the origin; the next turn carries the line once", async () => {
		const sessionDir = sessionDirFor(sessionsRoot, ORIGIN, 1);
		store.ensureOrigin(ORIGIN, sessionDir);
		const previous = new FakeOmpDriver({ sessionDir, store: sessionStore, holdTurns: true });
		await previous.start();
		await previous.openSession();
		const leaf = await previous.leafId();
		const opRef = await previous.prompt("긴 작업");
		store.recordInbound({ originKey: ORIGIN, platformMessageId: "old1", textRef: "긴 작업", threadRef: "t-old1" });
		store.markDispatched("old1", { opRef, entryCursor: leaf });
		previous.crash(137);
		await previous.stop();

		const result = await recoverDispatched({
			store,
			driverFactory: (_origin, dirOf) => new FakeOmpDriver({ sessionDir: dirOf, store: sessionStore }),
			log: log(),
		});
		expect(result.interrupted).toBe(1);
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([INTERRUPTED_NOTICE]);
		expect(restartCheckNote(store, ORIGIN)).toBe(RESTART_CHECK_NOTE);

		await chatTurn("다시 해줘");
		expect(allPrompts()[0]).toContain("[재시작 확인]");
		await chatTurn("그 다음");
		expect(allPrompts()[1]).not.toContain("[재시작 확인]");
	});
});
