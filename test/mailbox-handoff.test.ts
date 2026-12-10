import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROTATION_BLOCK_MAX_CHARS } from "../src/core/mailbox-cold-resume";
import { HANDOFF_CONTEXT_HEADER } from "../src/core/mailbox-handoff";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { type InboundRecord, parseCommand } from "../src/core/types";
import { createLogger } from "../src/log";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";

const ORIGIN = "discord/dm/200000000000000009";

let dir: string;
let sessionsRoot: string;
let now: number;
let store: Store;
let drivers: FakeOmpDriver[];
let driverOptions: FakeOmpDriverOptions;
let sessionStore: FakeSessionStore;
let router: OriginRouter;
let counter = 0;

const clock = { now: () => now };

function makeRouter(): OriginRouter {
	return new OriginRouter({
		timezone: "Asia/Seoul",
		store,
		clock,
		sessionsRoot,
		log: createLogger({ sink: () => undefined, clock, redact }),
		statusProvider: () => "status",
		driverFactory: (_origin, sessionDir) => {
			const driver = new FakeOmpDriver({ ...driverOptions, sessionDir, store: sessionStore });
			drivers.push(driver);
			return driver;
		},
	});
}

function msg(text: string, originKey = ORIGIN): InboundRecord {
	const id = `h${++counter}`;
	return { platformMessageId: id, originKey, ownerVerified: true, text, threadRef: `t-${id}` };
}

function replyIn(threadRef: string): string {
	return store
		.listDeliveries({})
		.filter((d) => d.threadRef === threadRef)
		.map((d) => d.body)
		.join("\n");
}

function promptsOf(driver: FakeOmpDriver | undefined): string[] {
	return (driver?.calls ?? []).filter((c) => c.startsWith("prompt:")).map((c) => c.slice("prompt:".length));
}

async function send(text: string, originKey = ORIGIN): Promise<string> {
	const record = msg(text, originKey);
	await router.route(record);
	return replyIn(record.threadRef);
}

async function chatTurn(text: string): Promise<void> {
	const record = msg(text);
	await router.route(record);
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
	for (const d of store.listDeliveries({ originKey: ORIGIN })) {
		if (d.state !== "pending") continue;
		store.claimDue();
		store.confirmDelivery(d.deliveryId);
	}
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-handoff-"));
	sessionsRoot = join(dir, "sessions");
	now = 2_000_000;
	store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
	drivers = [];
	driverOptions = {};
	sessionStore = new FakeSessionStore();
	router = makeRouter();
});

afterEach(async () => {
	await router.close();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("!handoff command", () => {
	test("parseCommand recognizes !handoff and /handoff-jabbu with optional note", () => {
		expect(parseCommand("!handoff")).toEqual({ kind: "handoff", arg: "" });
		expect(parseCommand("!handoff 다음은 테스트부터")).toEqual({ kind: "handoff", arg: "다음은 테스트부터" });
		expect(parseCommand("/handoff-jabbu")).toEqual({ kind: "handoff", arg: "" });
		expect(parseCommand("/handoff-jabbu 메모")).toEqual({ kind: "handoff", arg: "메모" });
	});

	test("refuses empty conversation without note and keeps epoch unchanged", async () => {
		const reply = await send("!handoff");
		expect(reply).toContain("인계할 이전 대화나 메모가 없습니다");
		expect(store.getOrigin(ORIGIN)?.epoch).toBe(1);
		expect(drivers.length).toBe(0);
	});

	test("carries prior exchanges and owner note into next epoch once without a model turn", async () => {
		driverOptions = { holdTurns: true, respond: (text) => `답변:${text.slice(-12)}` };
		await chatTurn("첫 번째 작업 정리해줘");
		expect(drivers.length).toBe(1);
		expect(store.getOrigin(ORIGIN)?.epoch).toBe(1);

		const handoffReply = await send("!handoff 다음 세대에서는 배포 체크부터 시작");
		expect(handoffReply).toContain("세대 1 → 2");
		expect(handoffReply).toContain("이전 대화 1건");
		expect(handoffReply).toContain("인계 메모 포함");
		expect(store.getOrigin(ORIGIN)?.epoch).toBe(2);
		expect(drivers.length).toBe(1);

		await chatTurn("이어서 진행해줘");
		expect(drivers.length).toBe(2);
		const nextPrompts = promptsOf(drivers[1]);
		const firstPrompt = nextPrompts[0] ?? "";
		expect(firstPrompt).toContain(HANDOFF_CONTEXT_HEADER);
		expect(firstPrompt).toContain("오너 인계 메모: 다음 세대에서는 배포 체크부터 시작");
		expect(firstPrompt).toContain("첫 번째 작업 정리해줘");
		expect(firstPrompt).toContain("이어서 진행해줘");
		expect(firstPrompt.length).toBeLessThanOrEqual(ROTATION_BLOCK_MAX_CHARS + 500);

		await chatTurn("두 번째 질문");
		const secondPrompt = promptsOf(drivers[1])[1] ?? "";
		expect(secondPrompt).not.toContain(HANDOFF_CONTEXT_HEADER);
	});

	test("persists pending handoff across daemon restart (new OriginRouter)", async () => {
		driverOptions = { holdTurns: true, respond: () => "ok" };
		const reply = await send("!handoff 재시작 뒤에도 이어받을 메모");
		expect(reply).toContain("세대 1 → 2");
		await router.close();

		router = makeRouter();
		await chatTurn("재시작 후 첫 질문");
		const prompt = promptsOf(drivers.at(-1))[0] ?? "";
		expect(prompt).toContain(HANDOFF_CONTEXT_HEADER);
		expect(prompt).toContain("재시작 뒤에도 이어받을 메모");
	});

	test("!new after !handoff invalidates the pending handoff", async () => {
		driverOptions = { holdTurns: true, respond: () => "ok" };
		await send("!handoff 버려질 메모");
		expect(store.getOrigin(ORIGIN)?.epoch).toBe(2);
		await send("!new");
		expect(store.getOrigin(ORIGIN)?.epoch).toBe(3);

		await chatTurn("완전히 새 질문");
		const prompt = promptsOf(drivers.at(-1))[0] ?? "";
		expect(prompt).not.toContain(HANDOFF_CONTEXT_HEADER);
		expect(prompt).not.toContain("버려질 메모");
	});

	test("refuses !handoff while a turn is running", async () => {
		driverOptions = { holdTurns: true, respond: () => "done" };
		const running = router.route(msg("긴 작업"));
		await Promise.resolve();
		const handoffReply = await send("!handoff 도중에 시도");
		expect(handoffReply).toContain("작업 중에는 쓸 수 없습니다");
		expect(store.getOrigin(ORIGIN)?.epoch).toBe(1);
		drivers[0]?.release();
		await running;
	});

	test("refuses !handoff on monitor, lane, and task origins", async () => {
		const laneReply = await send("!handoff 메모", "jabbu/work/demo");
		expect(laneReply).toContain("쓸 수 없습니다");
		for (const originKey of ["monitor/m1", "jabbu/work/demo", "jabbu/task/t-1"]) {
			if (originKey !== "jabbu/work/demo") await send("!handoff 메모", originKey);
			expect(store.getOrigin(originKey)?.epoch).toBe(1);
			expect(store.getCursor(`handoff:${originKey}`)).toBeUndefined();
		}
		expect(drivers.length).toBe(0);
	});
});
