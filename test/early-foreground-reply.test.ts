import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { planReload } from "../src/daemon/reload";
import { createLogger } from "../src/log";
import type { OmpEvent, OmpFinal } from "../src/omp/driver";
import { RpcOmpDriver, type RpcOmpDriverOptions, TAIL_WAIT_START_EVENT } from "../src/omp/rpc-driver";
import { redact } from "../src/redact";
import { makeHome } from "./helpers/bot-home";
import { FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	chmodSync(dir, 0o700);
	return dir;
}

const assistant = (text: string, stopReason = "stop") => ({
	role: "assistant",
	content: [{ type: "text", text }],
	stopReason,
});

const promptResult = (id: string, status: "completed" | "aborted" | "error", extra: Record<string, unknown> = {}) => ({
	type: "prompt_result",
	id,
	agentInvoked: true,
	status,
	...extra,
});

async function startDriver(peer: FakeOmpPeer, options: Partial<RpcOmpDriverOptions> = {}) {
	const dir = tempDir("jabbu-early-reply-");
	const logs: string[] = [];
	const finals: OmpFinal[] = [];
	const events: OmpEvent[] = [];
	const clock = { now: () => 1_000_000 };
	const waiters: Array<{ count: number; resolve: () => void }> = [];
	const eventWaiters: Array<{ type: string; resolve: (event: OmpEvent) => void }> = [];
	const driver = new RpcOmpDriver({
		ompExecutable: fakeOmpExecutable(dir),
		cwd: join(dir, "ws"),
		sessionDir: join(dir, "sessions"),
		spawn: peer.spawn,
		log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
		settlementRetryDelaysMs: [],
		settlementWait: () => Promise.resolve(),
		...options,
	});
	driver.onFinal((final) => {
		finals.push(final);
		for (const waiter of waiters.splice(0)) {
			if (finals.length >= waiter.count) waiter.resolve();
			else waiters.push(waiter);
		}
	});
	driver.onEvent((event) => {
		events.push(event);
		for (const waiter of eventWaiters.splice(0)) {
			if (event.type === waiter.type) waiter.resolve(event);
			else eventWaiters.push(waiter);
		}
	});
	await driver.start();
	await driver.openSession();
	const untilFinals = (count: number): Promise<void> => {
		if (finals.length >= count) return Promise.resolve();
		const deferred = Promise.withResolvers<void>();
		waiters.push({ count, resolve: deferred.resolve });
		return deferred.promise;
	};
	const untilEvent = (type: string): Promise<OmpEvent> => {
		const seen = events.find((e) => e.type === type);
		if (seen !== undefined) return Promise.resolve(seen);
		const deferred = Promise.withResolvers<OmpEvent>();
		eventWaiters.push({ type, resolve: deferred.resolve });
		return deferred.promise;
	};
	const cleanup = async () => {
		await driver.stop();
		rmSync(dir, { recursive: true, force: true });
	};
	return { driver, finals, events, logs, untilFinals, untilEvent, cleanup };
}

describe("SA #63 earlyForegroundReply", () => {
	test("default (false) preserves tail_wait_start until session_settled", async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("get_state", () => ({
			data: {
				sessionId: "s1",
				isStreaming: false,
				isCompacting: false,
				isSettled: false,
				queuedMessageCount: 0,
				messageCount: 1,
			},
		}));
		peer.replies.set("get_last_assistant_text", () => ({ data: { text: "1차 포그라운드" } }));
		const h = await startDriver(peer);
		try {
			const opRef = await h.driver.prompt("first");
			peer.push(promptResult(opRef, "completed", { sessionSettled: false }));
			await h.untilEvent(TAIL_WAIT_START_EVENT);
			expect(h.finals).toEqual([]);
			peer.push({ type: "session_settled" });
			await h.untilFinals(1);
			expect(h.finals).toEqual([{ opRef, status: "completed", text: "1차 포그라운드" }]);
		} finally {
			await h.cleanup();
		}
	});

	test("when enabled with non-empty text, settles immediately with backgroundPending and unlocks next prompt", async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("get_last_assistant_text", () => ({ data: { text: "즉시 포그라운드 답장" } }));
		const h = await startDriver(peer, { earlyForegroundReply: true });
		try {
			const op1 = await h.driver.prompt("first");
			peer.push(promptResult(op1, "completed", { sessionSettled: false }));
			await h.untilFinals(1);
			expect(h.finals[0]).toEqual({
				opRef: op1,
				status: "completed",
				text: "즉시 포그라운드 답장",
				backgroundPending: true,
			});
			expect(h.events.some((e) => e.type === TAIL_WAIT_START_EVENT)).toBe(false);
			expect(h.logs.some((line) => line.includes("event=early_foreground_reply"))).toBe(true);

			// Second prompt runs immediately while background work from turn 1 has not emitted session_settled.
			peer.replies.set("get_last_assistant_text", () => ({ data: { text: "두 번째 요청 답" } }));
			const op2 = await h.driver.prompt("second");
			peer.push(promptResult(op2, "completed", { sessionSettled: true }));
			await h.untilFinals(2);
			expect(h.finals[1]).toEqual({ opRef: op2, status: "completed", text: "두 번째 요청 답" });
		} finally {
			await h.cleanup();
		}
	});

	test("falls back to tail wait when foreground text is empty and completes at session_settled", async () => {
		const peer = new FakeOmpPeer();
		let answerText = "";
		peer.replies.set("get_last_assistant_text", () => ({ data: { text: answerText } }));
		peer.replies.set("get_state", () => ({
			data: {
				sessionId: "s1",
				isStreaming: false,
				isCompacting: false,
				isSettled: false,
				queuedMessageCount: 0,
				messageCount: 1,
			},
		}));
		const h = await startDriver(peer, { earlyForegroundReply: true });
		try {
			const opRef = await h.driver.prompt("go");
			peer.push(promptResult(opRef, "completed", { sessionSettled: false }));
			await h.untilEvent(TAIL_WAIT_START_EVENT);
			expect(h.finals).toEqual([]);
			expect(h.logs.some((line) => line.includes("event=early_foreground_reply_empty"))).toBe(true);

			answerText = "백그라운드 최종 결과";
			peer.push({ type: "agent_end", messages: [assistant(answerText, "stop")] });
			peer.push({ type: "session_settled" });
			await h.untilFinals(1);
			expect(h.finals).toEqual([{ opRef, status: "completed", text: "백그라운드 최종 결과" }]);
		} finally {
			await h.cleanup();
		}
	});

	test("clears backgroundPending when session_settled arrives during text read, and drops final on abort", async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("get_last_assistant_text", () => "hold");
		const h1 = await startDriver(peer, { earlyForegroundReply: true });
		try {
			const op1 = await h1.driver.prompt("q1");
			peer.push(promptResult(op1, "completed", { sessionSettled: false }));
			const read1 = await peer.command((c) => c.type === "get_last_assistant_text");
			peer.push({ type: "session_settled" });
			peer.respond(read1, { data: { text: "완료됨" } });
			await h1.untilFinals(1);
			expect(h1.finals[0]).toEqual({ opRef: op1, status: "completed", text: "완료됨" });
		} finally {
			await h1.cleanup();
		}

		const peer2 = new FakeOmpPeer();
		peer2.replies.set("get_last_assistant_text", () => "hold");
		const h2 = await startDriver(peer2, { earlyForegroundReply: true });
		try {
			const op2 = await h2.driver.prompt("q2");
			peer2.push(promptResult(op2, "completed", { sessionSettled: false }));
			const read2 = await peer2.command((c) => c.type === "get_last_assistant_text");
			await h2.driver.abort();
			peer2.respond(read2, { data: { text: "늦은 답" } });
			await Promise.resolve();
			await Promise.resolve();
			expect(h2.finals).toEqual([]);
		} finally {
			await h2.cleanup();
		}
	});

	test("OriginMailbox unlocks queued second owner message immediately upon early foreground final", async () => {
		const dir = tempDir("jabbu-early-mailbox-");
		const peer = new FakeOmpPeer();
		peer.replies.set("get_last_assistant_text", () => ({ data: { text: "백그라운드 진행 중 — 먼저 답합니다." } }));
		const clock = { t: 1_000_000, now: () => clock.t };
		const store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		const logs: string[] = [];
		let settledCount = 0;
		const settledWaiters: Array<{ count: number; resolve: () => void }> = [];
		const untilSettled = (count: number): Promise<void> => {
			if (settledCount >= count) return Promise.resolve();
			const deferred = Promise.withResolvers<void>();
			settledWaiters.push({ count, resolve: deferred.resolve });
			return deferred.promise;
		};
		const router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			statusProvider: () => "status",
			onTurnSettled: () => {
				settledCount += 1;
				for (const waiter of settledWaiters.splice(0)) {
					if (settledCount >= waiter.count) waiter.resolve();
					else settledWaiters.push(waiter);
				}
			},
			driverFactory: (_origin, sessionDir) =>
				new RpcOmpDriver({
					ompExecutable: fakeOmpExecutable(dir),
					cwd: join(dir, "ws"),
					sessionDir,
					spawn: peer.spawn,
					earlyForegroundReply: true,
					settlementRetryDelaysMs: [],
					settlementWait: () => Promise.resolve(),
				}),
		});
		const originKey = "discord/dm/200000000000000001";
		try {
			await router.route({
				platformMessageId: "m1",
				originKey,
				ownerVerified: true,
				text: "1번 작업",
				threadRef: "200000000000000001:m1",
			});
			const p1 = await peer.command((c) => c.type === "prompt");
			await router.route({
				platformMessageId: "m2",
				originKey,
				ownerVerified: true,
				text: "!followup 2번 요청",
				threadRef: "200000000000000001:m2",
			});
			const op1 = p1.id ?? "";
			peer.push(promptResult(op1, "completed", { sessionSettled: false }));
			const p2 = await peer.command((c) => c.type === "prompt" && c.id !== op1);
			peer.replies.set("get_last_assistant_text", () => ({ data: { text: "2번 요청 완료" } }));
			peer.push(promptResult(p2.id ?? "", "completed", { sessionSettled: true }));
			await untilSettled(2);
			await router.sweepIdle();
			const bodies = store.listDeliveries({ originKey }).map((d) => d.body);
			expect(bodies).toEqual(["백그라운드 진행 중 — 먼저 답합니다.", "2번 요청 완료"]);
		} finally {
			await router.close();
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("config validates boolean earlyForegroundReply and planReload treats it as live", () => {
		const home = makeHome("jabbu-early-cfg-");
		try {
			const baseRaw = JSON.parse(JSON.stringify(home.config)) as Record<string, unknown>;
			writeFileSync(
				home.config.configPath,
				JSON.stringify({
					schemaVersion: 1,
					channels: baseRaw.channels,
					ompExecutable: home.config.ompExecutable,
					workspaceDir: "workspace",
					timezone: "Asia/Seoul",
					earlyForegroundReply: true,
				}),
				{ mode: 0o600 },
			);
			const cfgTrue = loadConfig(home.dir, { checkTokens: false });
			expect(cfgTrue.earlyForegroundReply).toBe(true);

			const reload = planReload(home.config, cfgTrue);
			expect(reload.changed).toContain("earlyForegroundReply");
			expect(reload.restartRequired).not.toContain("earlyForegroundReply");

			writeFileSync(
				home.config.configPath,
				JSON.stringify({
					schemaVersion: 1,
					channels: baseRaw.channels,
					ompExecutable: home.config.ompExecutable,
					workspaceDir: "workspace",
					timezone: "Asia/Seoul",
					earlyForegroundReply: "yes",
				}),
				{ mode: 0o600 },
			);
			expect(() => loadConfig(home.dir, { checkTokens: false })).toThrow(/field=earlyForegroundReply/);
		} finally {
			home.remove();
		}
	});
});
