import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OriginMailbox } from "../src/core/mailbox";
import {
	ownerThreadRootBlock,
	ROTATION_CONTEXT_HEADER,
	rotationContextBlock,
	THREAD_CONTEXT_HEADER,
	threadHeadLines,
} from "../src/core/mailbox-thread-context";
import { threadRefOfOrigin } from "../src/core/normalize";
import { OriginRouter, openBotStore } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { INJECT_TARGET_HEAD, injectTargetLine } from "../src/safety/inject-target";
import type { Store } from "../src/store/db";
import type { DeliveryRow } from "../src/store/db-rows";
import { FakeClock } from "./helpers/fake-clock";

const CHANNEL = "discord/ch/300000000000000001";
const THREAD = `${CHANNEL}/t/400000000000000222`;
const REF = "300000000000000001:400000000000000222";
const ROTATE = "@rotate";
const NOTE = "[첨부: /home/dev/.jabbu/media/inbound/111_222/doc_1.txt (text/plain)]";

function msg(originKey: string, threadRef: string, platformMessageId: string, text: string): InboundRecord {
	return { platformMessageId, originKey, ownerVerified: true, text, threadRef };
}

let dir: string;
let clock: FakeClock;
let store: Store;
let router: OriginRouter;
let drivers: FakeOmpDriver[];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-thread-context-"));
	clock = new FakeClock();
	store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
	drivers = [];
	const sessionStore = new FakeSessionStore();
	router = new OriginRouter({
		timezone: "Asia/Seoul",
		store,
		clock,
		sessionsRoot: join(dir, "sessions"),
		log: createLogger({ sink: () => undefined, clock, redact }),
		statusProvider: () => "status: ok",
		driverFactory: (_origin, sessionDir) => {
			const driver = new FakeOmpDriver({
				sessionDir,
				store: sessionStore,
				holdTurns: true,
				// Like the agy driver: a turn whose request ends with ROTATE reports its conversation rotated.
				turnUsage: (prompt) => ({
					calls: 1,
					input: 1000,
					cacheRead: 0,
					output: 10,
					rotated: prompt.endsWith(ROTATE),
				}),
			});
			drivers.push(driver);
			return driver;
		},
	});
});

afterEach(async () => {
	await router.close();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** One held turn: route the record, then release the driver's turn and let the mailbox settle it. */
async function turn(mailbox: OriginMailbox, driverIndex: number, route: () => Promise<void>): Promise<void> {
	await route();
	const driver = driverAt(driverIndex);
	const { promise, resolve } = Promise.withResolvers<void>();
	const off = driver.onFinal(() => {
		off();
		resolve();
	});
	driver.release();
	await promise;
	await mailbox.sweepIdle();
}

function driverAt(index: number): FakeOmpDriver {
	const driver = drivers[index];
	if (driver === undefined) throw new Error(`driver ${index} missing`);
	return driver;
}

/** Walk a pending delivery through the send state machine to `confirmed` (claim → confirm). */
function confirmDelivery(row: DeliveryRow | undefined): void {
	if (row === undefined) throw new Error("delivery row missing");
	store.claimDue();
	store.confirmDelivery(row.deliveryId);
}

/** The prompt calls without the leading `[inject 대상]` block, so each test sees only the blocks it is about. */
const promptsOf = (driver: FakeOmpDriver): string[] =>
	driver.calls
		.filter((c) => c.startsWith("prompt:"))
		.map((c) => c.replace(new RegExp(`^prompt:\\${INJECT_TARGET_HEAD}[^\n]*\n\n`), "prompt:"));

/** What the fake driver answers to a turn: its whole prompt, newlines flattened (target line and marker included). */
const echoOf = (origin: string, request: string): string =>
	`ECHO ${injectTargetLine(origin, request)} [현재 요청] ${request}`;

describe("thread context injection", () => {
	test("a fresh thread session's first prompt carries the root message and foreign answers", async () => {
		const rootText = "카톡 대화 내용 첨부했어\n[첨부: /home/dev/.jabbu/media/inbound/111_222/doc_1.txt]";
		const channelMailbox = router.mailbox(CHANNEL);
		await turn(channelMailbox, 0, () => router.route(msg(CHANNEL, REF, "C1:111.222", rootText)));
		// The channel session itself gets no context block: its origin is not a thread session.
		expect(promptsOf(driverAt(0))).toEqual([`prompt:[현재 요청]\n${rootText}`]);

		confirmDelivery(store.listDeliveries({ originKey: CHANNEL }).find((d) => d.threadRef === REF));

		const threadMailbox = router.mailbox(THREAD);
		await turn(threadMailbox, 1, () => router.route(msg(THREAD, REF, "C1:111.333", "이번 주 내용 정리해서줘")));
		const prompt = promptsOf(driverAt(1))[0] ?? "";
		expect(prompt).toContain(THREAD_CONTEXT_HEADER);
		expect(prompt).toContain("카톡 대화 내용 첨부했어");
		expect(prompt).toContain("doc_1.txt");
		expect(prompt).toContain(echoOf(CHANNEL, "카톡 대화 내용 첨부했어 [과거 첨부: doc_1.txt — 현재 메시지 첨부 아님]"));
		expect(prompt).not.toContain("/home/dev");
		expect(prompt).not.toContain("[첨부: ");
		expect(prompt.endsWith("\n\n[현재 요청]\n이번 주 내용 정리해서줘")).toBe(true);
	});

	test("a discarded earliest message is not the thread root", async () => {
		const channelMailbox = router.mailbox(CHANNEL);
		// The first message's turn is held: its row is dispatched, so it can still be discarded.
		await router.route(msg(CHANNEL, REF, "C1:111.222", "버려질 첫 메시지"));
		store.discard("C1:111.222");
		const held = driverAt(0);
		const { promise, resolve } = Promise.withResolvers<void>();
		const off = held.onFinal(() => {
			off();
			resolve();
		});
		held.release();
		await promise;
		await channelMailbox.sweepIdle();
		await turn(channelMailbox, 0, () => router.route(msg(CHANNEL, REF, "C1:111.223", "진짜 시작 메시지")));

		const threadMailbox = router.mailbox(THREAD);
		await turn(threadMailbox, 1, () => router.route(msg(THREAD, REF, "C1:111.333", "이번 주 내용 정리해서줘")));
		const prompt = promptsOf(driverAt(1))[0] ?? "";
		expect(prompt).toContain(THREAD_CONTEXT_HEADER);
		expect(prompt).toContain("진짜 시작 메시지");
		expect(prompt).not.toContain("버려질 첫 메시지");
	});

	test("getThreadRootInbound skips discarded and peer rows", () => {
		store.ensureOrigin(CHANNEL, join(dir, "sessions"));
		store.recordInbound({
			originKey: CHANNEL,
			platformMessageId: "C1:111.222",
			textRef: "버려질 첫 메시지",
			threadRef: REF,
		});
		store.recordInbound({
			originKey: CHANNEL,
			platformMessageId: "C1:111.223",
			textRef: "피어 봇 메시지",
			threadRef: REF,
			peerUserId: "peer-1",
		});
		store.recordInbound({
			originKey: CHANNEL,
			platformMessageId: "C1:111.224",
			textRef: "진짜 시작 메시지",
			threadRef: REF,
		});
		store.discard("C1:111.222");
		expect(store.getThreadRootInbound(REF, "C1:999.999")?.textRef).toBe("진짜 시작 메시지");
		store.discard("C1:111.224");
		expect(store.getThreadRootInbound(REF, "C1:999.999")).toBeUndefined();
	});

	test("only the first prompt of the session carries the context", async () => {
		await turn(router.mailbox(CHANNEL), 0, () => router.route(msg(CHANNEL, REF, "C1:111.222", "스레드 시작")));
		confirmDelivery(store.listDeliveries({ originKey: CHANNEL }).find((d) => d.threadRef === REF));

		const threadMailbox = router.mailbox(THREAD);
		await turn(threadMailbox, 1, () => router.route(msg(THREAD, REF, "C1:111.333", "첫 메시지")));
		await turn(threadMailbox, 1, () => router.route(msg(THREAD, REF, "C1:111.444", "두번째 메시지")));
		expect(promptsOf(driverAt(1))[0] ?? "").toContain(THREAD_CONTEXT_HEADER);
		expect(promptsOf(driverAt(1))[1] ?? "").toBe("prompt:[현재 요청]\n두번째 메시지");
	});

	test("a thread whose root is a bot post injects only the foreign answers", async () => {
		store.recordAnswer({ originKey: CHANNEL, opRef: "op-retro", threadRef: REF, parts: ["10월 회고 완료"] });
		confirmDelivery(store.listDeliveries({ originKey: CHANNEL }).find((d) => d.threadRef === REF));

		const threadMailbox = router.mailbox(THREAD);
		await turn(threadMailbox, 0, () => router.route(msg(THREAD, REF, "C1:111.999", "이어서 설명해줘")));
		const prompt = promptsOf(driverAt(0))[0] ?? "";
		expect(prompt).toContain("10월 회고 완료");
		expect(prompt).toContain("이 스레드에 이미 올린 봇 답");
		expect(prompt).not.toContain("스레드 시작 메시지");
	});

	test("a thread with nothing to inject keeps the prompt untouched", async () => {
		const threadMailbox = router.mailbox(THREAD);
		await turn(threadMailbox, 0, () => router.route(msg(THREAD, REF, "C1:111.777", "그냥 질문")));
		expect(promptsOf(driverAt(0))).toEqual(["prompt:[현재 요청]\n그냥 질문"]);
	});

	test("an over-long root is truncated to the context budget", async () => {
		const longRoot = `매우 긴 첨부 본문\n[첨부: /x/doc.txt]\n${"x".repeat(6000)}`;
		await turn(router.mailbox(CHANNEL), 0, () => router.route(msg(CHANNEL, REF, "C1:111.222", longRoot)));

		const threadMailbox = router.mailbox(THREAD);
		await turn(threadMailbox, 1, () => router.route(msg(THREAD, REF, "C1:111.333", "요약해줘")));
		const prompt = promptsOf(driverAt(1))[0] ?? "";
		const rootLine = prompt.split("\n").find((line) => line.startsWith("- 스레드 시작 메시지"));
		expect(rootLine).toBeDefined();
		expect((rootLine ?? "").length).toBeLessThan(4100);
	});

	test("threadRefOfOrigin maps only thread-session origins", () => {
		expect(threadRefOfOrigin(THREAD)).toBe(REF);
		expect(threadRefOfOrigin(CHANNEL)).toBeUndefined();
		expect(threadRefOfOrigin("discord/dm/200000000000000001")).toBeUndefined();
		expect(threadRefOfOrigin("monitor/abc12345")).toBeUndefined();
	});
});

describe("attachment washing in thread context", () => {
	test("the thread-root line and a foreign delivery are both washed", () => {
		const store = {
			getThreadRootInbound: () => ({ createdAt: 1_000, textRef: `루트\n${NOTE}` }),
			listThreadForeignDeliveries: () => [{ createdAt: 2_000, body: `봇 답\n${NOTE}` }],
		} as never;
		const lines = threadHeadLines(store, REF, CHANNEL, { platformMessageId: "C1:999.999" } as never);
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain("과거 첨부");
		expect(lines[0]).toContain("doc_1.txt");
		expect(lines[0]).not.toContain("/home/dev");
		expect(lines[0]).not.toContain("[첨부: ");
		// A foreign delivery is re-fed history like the root: its live handle is washed the same way.
		expect(lines[1]).toContain("과거 첨부");
		expect(lines[1]).toContain("doc_1.txt");
		expect(lines[1]).not.toContain("/home/dev");
		expect(lines[1]).not.toContain("[첨부: ");
	});

	test("a rotation block washes the origin's own exchanges", () => {
		const store = {
			getOrigin: () => ({ sessionFile: undefined }),
			listOriginExchanges: () => [
				{ question: `질문\n${NOTE}`, answer: `답\n${NOTE}`, askedAt: 1_000, answeredAt: 2_000 },
			],
			getThreadRootInbound: () => undefined,
			listThreadForeignDeliveries: () => [],
		} as never;
		const block = rotationContextBlock(store, THREAD, { epoch: 1, platformMessageId: "C1:999.999" } as never);
		if (block === null) throw new Error("expected a rotation block");
		expect(block.startsWith(`${ROTATION_CONTEXT_HEADER}\n`)).toBe(true);
		expect(block).toContain("과거 첨부");
		expect(block).toContain("doc_1.txt");
		expect(block).not.toContain("/home/dev");
		expect(block).not.toContain("[첨부: ");
	});

	test("an owner-thread root block washes the bot's own root post", () => {
		const block = ownerThreadRootBlock(
			{ ts: "1299999999999990000", text: `시작 글\n${NOTE}`, user: "bot", at: 1_700_000_000_000 },
			REF,
		);
		expect(block).toContain("과거 첨부");
		expect(block).toContain("doc_1.txt");
		expect(block).not.toContain("/home/dev");
		expect(block).not.toContain("[첨부: ");
	});
});

describe("agy conversation rotation", () => {
	test("the turn after a rotation carries the thread head and this origin's earlier exchanges; the next does not", async () => {
		await turn(router.mailbox(CHANNEL), 0, () => router.route(msg(CHANNEL, REF, "C1:111.222", "스레드 시작 질문")));
		confirmDelivery(store.listDeliveries({ originKey: CHANNEL }).find((d) => d.threadRef === REF));

		const threadMailbox = router.mailbox(THREAD);
		await turn(threadMailbox, 1, () => router.route(msg(THREAD, REF, "C1:111.333", "첫 질문")));
		confirmDelivery(store.listDeliveries({ originKey: THREAD })[0]);
		await turn(threadMailbox, 1, () => router.route(msg(THREAD, REF, "C1:111.444", `긴 작업 ${ROTATE}`)));
		confirmDelivery(store.listDeliveries({ originKey: THREAD })[1]);
		// No rotation before this turn: the session is not fresh and nothing was dropped.
		expect(promptsOf(driverAt(1))[1]).toBe(`prompt:[현재 요청]\n긴 작업 ${ROTATE}`);

		await turn(threadMailbox, 1, () => router.route(msg(THREAD, REF, "C1:111.555", "회전 뒤 질문")));
		const rotated = promptsOf(driverAt(1))[2] ?? "";
		expect(rotated.startsWith(`prompt:${ROTATION_CONTEXT_HEADER}\n`)).toBe(true);
		// One block only (the fake's echoed answers quote the first turn's thread block inline).
		expect(rotated.split("\n").some((line) => line.startsWith(THREAD_CONTEXT_HEADER))).toBe(false);
		expect(rotated).toContain("스레드 시작 메시지");
		expect(rotated).toContain("- 받은 질문(");
		expect(rotated).toContain(": 첫 질문");
		expect(rotated).toContain(`: 긴 작업 ${ROTATE}`);
		expect(rotated).toContain("- 이 세션이 올린 답(");
		expect(rotated).toContain(echoOf(THREAD, `긴 작업 ${ROTATE}`));
		// The other origin's answer comes in as the thread-context rule gives it.
		expect(rotated).toContain("- 이 스레드에 이미 올린 봇 답(");
		expect(rotated.endsWith("\n\n[현재 요청]\n회전 뒤 질문")).toBe(true);

		await turn(threadMailbox, 1, () => router.route(msg(THREAD, REF, "C1:111.666", "그다음 질문")));
		expect(promptsOf(driverAt(1))[3]).toBe("prompt:[현재 요청]\n그다음 질문");
	});

	test("a restart between a rotation and the next turn still carries the rotation context", async () => {
		await turn(router.mailbox(CHANNEL), 0, () => router.route(msg(CHANNEL, REF, "C1:111.222", "스레드 시작 질문")));
		confirmDelivery(store.listDeliveries({ originKey: CHANNEL }).find((d) => d.threadRef === REF));

		const threadMailbox = router.mailbox(THREAD);
		await turn(threadMailbox, 1, () => router.route(msg(THREAD, REF, "C1:111.333", "첫 질문")));
		confirmDelivery(store.listDeliveries({ originKey: THREAD })[0]);
		await turn(threadMailbox, 1, () => router.route(msg(THREAD, REF, "C1:111.444", `긴 작업 ${ROTATE}`)));
		confirmDelivery(store.listDeliveries({ originKey: THREAD })[1]);

		// Daemon restart before the next turn: a new router (and mailbox) over the same store; the in-memory
		// rotation flag is gone, only the ledger's exchanges of this epoch remain.
		await router.close();
		router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: () => undefined, clock, redact }),
			statusProvider: () => "status: ok",
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({
					sessionDir,
					store: new FakeSessionStore(),
					holdTurns: true,
					turnUsage: (prompt) => ({
						calls: 1,
						input: 1000,
						cacheRead: 0,
						output: 10,
						rotated: prompt.endsWith(ROTATE),
					}),
				});
				drivers.push(driver);
				return driver;
			},
		});
		const restartedMailbox = router.mailbox(THREAD);
		await turn(restartedMailbox, 2, () => router.route(msg(THREAD, REF, "C1:111.555", "회전 뒤 질문")));
		const rotated = promptsOf(driverAt(2))[0] ?? "";
		expect(rotated.startsWith(`prompt:${ROTATION_CONTEXT_HEADER}\n`)).toBe(true);
		expect(rotated).toContain("스레드 시작 메시지");
		expect(rotated).toContain("- 받은 질문(");
		expect(rotated).toContain(": 첫 질문");
		expect(rotated).toContain(`: 긴 작업 ${ROTATE}`);
		expect(rotated).toContain("- 이 세션이 올린 답(");
		expect(rotated.endsWith("\n\n[현재 요청]\n회전 뒤 질문")).toBe(true);
	});

	test("a rotation shortly after a resume re-feeds the pre-resume exchanges", async () => {
		await turn(router.mailbox(CHANNEL), 0, () => router.route(msg(CHANNEL, REF, "C1:111.222", "스레드 시작 질문")));
		confirmDelivery(store.listDeliveries({ originKey: CHANNEL }).find((d) => d.threadRef === REF));

		const threadMailbox = router.mailbox(THREAD);
		await turn(threadMailbox, 1, () => router.route(msg(THREAD, REF, "C1:111.333", "첫 질문")));
		confirmDelivery(store.listDeliveries({ originKey: THREAD }).at(-1));
		await turn(threadMailbox, 1, () => router.route(msg(THREAD, REF, "C1:111.444", "두번째 질문")));
		confirmDelivery(store.listDeliveries({ originKey: THREAD }).at(-1));

		// A saved session file in the epoch-1 dir, so `/resume-jabbu` can pick it up.
		const sessionDir = store.getOrigin(THREAD)?.sessionDir;
		if (sessionDir === undefined) throw new Error("thread origin missing");
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(
			join(sessionDir, "2026_11111111.jsonl"),
			[
				{ type: "session", version: 3, id: "11111111-aaaa", timestamp: "2026-10-01T00:00:00Z" },
				{ type: "message", id: "a", message: { role: "user", content: [{ type: "text", text: "첫 질문" }] } },
			]
				.map((line) => JSON.stringify(line))
				.join("\n"),
		);
		await router.route(msg(THREAD, REF, "C1:111.777", "/resume-jabbu 1111"));
		const reply = store
			.listDeliveries({ originKey: THREAD })
			.filter((d) => d.threadRef === REF)
			.map((d) => d.body)
			.join("\n");
		expect(reply).toContain("이어갑니다");
		expect(store.getOrigin(THREAD)?.epoch).toBe(2);

		await turn(threadMailbox, 2, () => router.route(msg(THREAD, REF, "C1:111.555", "이어서 질문")));
		confirmDelivery(store.listDeliveries({ originKey: THREAD }).at(-1));
		await turn(threadMailbox, 2, () => router.route(msg(THREAD, REF, "C1:111.666", `긴 작업 ${ROTATE}`)));
		confirmDelivery(store.listDeliveries({ originKey: THREAD }).at(-1));

		await turn(threadMailbox, 2, () => router.route(msg(THREAD, REF, "C1:111.888", "회전 뒤 질문")));
		const rotated = promptsOf(driverAt(2)).at(-1) ?? "";
		expect(rotated.startsWith(`prompt:${ROTATION_CONTEXT_HEADER}\n`)).toBe(true);
		expect(rotated).toContain(": 첫 질문");
		expect(rotated).toContain(": 두번째 질문");
		expect(rotated).toContain(": 이어서 질문");
		expect(rotated).toContain(`: 긴 작업 ${ROTATE}`);
		expect(rotated.endsWith("\n\n[현재 요청]\n회전 뒤 질문")).toBe(true);
	});
});
