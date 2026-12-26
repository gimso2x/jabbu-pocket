import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownerFailureTail, toolFreeFailureTail } from "../src/core/failure-notice";
import { OriginMailbox } from "../src/core/mailbox";
import { newActiveTurn } from "../src/core/mailbox-active-turn";
import { collectTurnAnswer } from "../src/core/mailbox-answer";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { interimOf, turnAnswerParts } from "../src/omp/answers";
import type { OmpEntry } from "../src/omp/driver";
import {
	extractMessageChannels,
	guardRunawayAnswer,
	isRepetitionDominated,
	isRunawayRepetition,
	REPETITION_ABORT_PREFIX,
	REPETITION_LOOP_NOTICE,
	RepeatedToolCallWatch,
	RunawayStreamWatch,
	STOP_PATH_MIN_CHARS,
	TOOL_CALL_REPEAT_LIMIT,
} from "../src/omp/repetition-guard";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { ListeningDriver } from "./helpers/listening-driver";
import { within } from "./helpers/within";

function makeProse(chars: number): string {
	const out: string[] = [];
	let i = 0;
	while (out.join("\n").length < chars) {
		i += 1;
		out.push(`Section ${i}: unique analytical finding number ${i * 17} covering module delta ${i.toString(36)}.`);
	}
	return out.join("\n");
}

function makeBatchRows(count: number): string {
	const rows: string[] = [];
	for (let i = 1; i <= count; i += 1) {
		rows.push(`INSERT INTO audit_log (tenant, region, note, seq) VALUES ('org-a', ${i});`);
	}
	return rows.join("\n");
}

describe("repetition-guard detectors", () => {
	test("ignores short fragments below 400 chars and normal long prose", () => {
		const shortEcho = `${"Repeat this line exactly over and over again!\n".repeat(7)}`;
		expect(shortEcho.length).toBeLessThan(400);
		expect(isRepetitionDominated(shortEcho)).toBe(false);
		expect(isRunawayRepetition(shortEcho)).toBe(false);

		const prose = makeProse(22_000);
		expect(prose.length).toBeGreaterThanOrEqual(20_000);
		expect(isRepetitionDominated(prose)).toBe(false);
		expect(isRunawayRepetition(prose)).toBe(false);
	});

	test("allows legitimate batch SQL rows with shared long prefixes (>50% distinct lines)", () => {
		const batch = makeBatchRows(300);
		expect(batch.length).toBeGreaterThan(STOP_PATH_MIN_CHARS);
		// Window scan triggers on the long shared INSERT prefix, while distinct-line check keeps batch output intact.
		expect(isRepetitionDominated(batch)).toBe(true);
		expect(isRunawayRepetition(batch)).toBe(false);
	});

	test("detects single-line echo, counter-varying 60-char window, and multi-line periodic loops", () => {
		const lineEcho = "This degenerate assistant response keeps repeating the same exact sentence verbatim.\n".repeat(
			300,
		);
		expect(isRepetitionDominated(lineEcho)).toBe(true);
		expect(isRunawayRepetition(lineEcho)).toBe(true);

		const windowLoop = Array.from(
			{ length: 240 },
			(_, i) => `Common 64-character prefix repeated identically across lines in loop [${i}]`,
		).join("\n");
		// Wait: distinct counter per line makes lines unique -> window-dominated; identical multi-line block triggers runaway:
		expect(isRepetitionDominated(windowLoop)).toBe(true);

		const block = [
			"Step A: inspect the daemon mailbox queue and wait for settlement.",
			"Step B: verify the delivery state and retry cursor boundaries.",
			"Step C: confirm the chunked reply stays under the Discord limit.",
		].join("\n");
		const periodicLoop = `${block}\n`.repeat(120);
		expect(isRepetitionDominated(periodicLoop)).toBe(true);
		expect(isRunawayRepetition(periodicLoop)).toBe(true);
	});
});

describe("RunawayStreamWatch", () => {
	test("evaluates accumulated snapshots without tripping on normal 40k growth, trips on 16k+ runaway, and resets", () => {
		const watch = new RunawayStreamWatch();
		const prose = makeProse(40_000);
		for (let end = 2_000; end <= prose.length; end += 2_000) {
			expect(watch.observe(prose.slice(0, end))).toBe(false);
		}

		watch.reset();
		const unit = "Degenerate repeating stream chunk echoing the exact same diagnostic sentence.\n";
		let acc = "";
		let trippedAt = -1;
		while (acc.length < 24_000) {
			acc += unit;
			if (watch.observe(acc)) {
				trippedAt = acc.length;
				break;
			}
		}
		expect(trippedAt).toBeGreaterThanOrEqual(STOP_PATH_MIN_CHARS);

		watch.reset();
		expect(watch.observe("short fresh message")).toBe(false);
	});

	test("extractMessageChannels joins text and thinking parts", () => {
		expect(
			extractMessageChannels({
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "plan A " },
					{ type: "text", text: "hello " },
					{ type: "thinking", thinking: "plan B" },
					{ type: "text", text: "world" },
				],
			}),
		).toEqual({ text: "hello world", thinking: "plan A plan B" });
	});
});

describe("RepeatedToolCallWatch", () => {
	const callBlock = (name: string, args: unknown) => ({ type: "toolCall", name, arguments: args });

	test("stays quiet at 15 identical calls and fires at 16 across toolcall_end, next toolcall_start, and snapshots", () => {
		const watch = new RepeatedToolCallWatch();
		const fifteen = Array.from({ length: TOOL_CALL_REPEAT_LIMIT - 1 }, () => callBlock("read", { a: 1, b: 2 }));
		expect(
			watch.observe({ content: fifteen }, { type: "toolcall_end", contentIndex: fifteen.length - 1 }),
		).toBeUndefined();

		const sixteen = [...fifteen, callBlock("read", { b: 2, a: 1 })];
		expect(watch.observe({ content: sixteen }, { type: "toolcall_end", contentIndex: sixteen.length - 1 })).toEqual({
			toolName: "read",
			count: TOOL_CALL_REPEAT_LIMIT,
		});

		const startWatch = new RepeatedToolCallWatch();
		const seventeen = [...sixteen, callBlock("read", undefined)];
		expect(
			startWatch.observe({ content: seventeen }, { type: "toolcall_start", contentIndex: sixteen.length }),
		).toEqual({ toolName: "read", count: TOOL_CALL_REPEAT_LIMIT });

		const snapWatch = new RepeatedToolCallWatch();
		expect(snapWatch.observe({ content: sixteen })).toEqual({ toolName: "read", count: TOOL_CALL_REPEAT_LIMIT });
	});

	test("resets on changed args, different tool/text, undefined arguments, reset(), and disarms on interleaved deltas", () => {
		const watch = new RepeatedToolCallWatch();
		const mixed = [
			...Array.from({ length: 10 }, () => callBlock("read", { path: "a" })),
			callBlock("read", { path: "b" }),
			...Array.from({ length: 10 }, () => callBlock("read", { path: "a" })),
			{ type: "text", text: "note" },
			...Array.from({ length: 10 }, () => callBlock("read", { path: "a" })),
			callBlock("grep", { pattern: "a" }),
			...Array.from({ length: 10 }, () => callBlock("read", { path: "a" })),
			callBlock("read", undefined),
			...Array.from({ length: 15 }, () => callBlock("read", { path: "a" })),
		];
		expect(watch.observe({ content: mixed })).toBeUndefined();

		watch.reset();
		const fifteen = Array.from({ length: 15 }, () => callBlock("bash", { cmd: "ls" }));
		expect(watch.observe({ content: fifteen })).toBeUndefined();
		watch.reset();
		expect(watch.observe({ content: fifteen })).toBeUndefined();

		const interleaved = new RepeatedToolCallWatch();
		const flooded = Array.from({ length: TOOL_CALL_REPEAT_LIMIT + 1 }, () => callBlock("read", { path: "x" }));
		expect(
			interleaved.observe({ content: [callBlock("read", { path: "x" })] }, { type: "toolcall_start", contentIndex: 1 }),
		).toBeUndefined();
		expect(
			interleaved.observe({ content: flooded }, { type: "toolcall_delta", contentIndex: 0, delta: "a" }),
		).toBeUndefined();
		expect(interleaved.observe({ content: flooded })).toBeUndefined();
	});
});

describe("stop-path answer guards", () => {
	test("turnAnswerParts and guardRunawayAnswer replace >=16k runaway answers and keep <16k repeats", () => {
		const smallRepeat = "Asked repeat line that is completely intentional and stays under 16k.\n".repeat(40);
		expect(smallRepeat.length).toBeLessThan(STOP_PATH_MIN_CHARS);
		expect(guardRunawayAnswer(smallRepeat)).toBe(smallRepeat);

		const runaway = "Runaway completed message repeating the same long line past 16k limit.\n".repeat(300);
		expect(runaway.length).toBeGreaterThanOrEqual(STOP_PATH_MIN_CHARS);
		const entries: OmpEntry[] = [
			{
				id: "e1",
				type: "message",
				message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: runaway }] },
			},
		];
		let warned = 0;
		const parts = turnAnswerParts(entries, undefined, (chars) => {
			warned = chars;
		});
		expect(parts).toEqual([REPETITION_LOOP_NOTICE]);
		expect(warned).toBe(runaway.length);

		expect(interimOf({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: runaway }] })).toEqual({
			kind: "answer",
			text: REPETITION_LOOP_NOTICE,
		});
	});

	test("collectTurnAnswer logs once and emits REPETITION_LOOP_NOTICE", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-rep-answer-"));
		const clock = new FakeClock(Date.UTC(2026, 11, 15));
		const store = openBotStore(join(dir, "jabbu.db"), clock);
		const logs: string[] = [];
		try {
			const originKey = "discord/dm/200000000000000001";
			store.ensureOrigin(originKey, sessionDirFor(join(dir, "sessions"), originKey, 1));
			const driver = new FakeOmpDriver({ sessionDir: join(dir, "sessions"), store: new FakeSessionStore() });
			store.recordInbound({
				originKey,
				platformMessageId: "m1",
				textRef: "hi",
				threadRef: "t1",
			});
			const row = store.getInbound("m1");
			if (!row) throw new Error("missing inbound row");
			const turn = newActiveTurn(clock, row, { opRef: "op-1", entryCursor: null });
			const runaway = "Looping settled text repeating identically past the stop path minimum.\n".repeat(300);
			const res = await collectTurnAnswer(
				{ store, log: createLogger({ sink: (line) => logs.push(line), clock, redact }), originKey },
				driver,
				turn,
				runaway,
				true,
			);
			expect(res).toEqual({ body: REPETITION_LOOP_NOTICE, whole: REPETITION_LOOP_NOTICE });
			expect(logs.some((line) => line.includes("answer_repetition_loop"))).toBe(true);
		} finally {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("failure-notice formats repetition-loop prefix cleanly without double period", () => {
		const reason = `${REPETITION_ABORT_PREFIX} text (17000 chars)`;
		expect(ownerFailureTail(reason)).toBe(REPETITION_LOOP_NOTICE.replace(/\.$/, ""));
		expect(toolFreeFailureTail(reason)).toBe(` ${REPETITION_LOOP_NOTICE}`);
	});
});

describe("mailbox live stream repetition abort", () => {
	let dir: string;
	let clock: FakeClock;
	let store: Store;
	let mailbox: OriginMailbox | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-rep-mailbox-"));
		clock = new FakeClock(Date.UTC(2026, 11, 15));
		store = openBotStore(join(dir, "jabbu.db"), clock);
	});

	afterEach(async () => {
		await mailbox?.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("aborts live message_update loop at 16k+ and delivers failure notice instead of chunks", async () => {
		const originKey = "discord/dm/200000000000000099";
		const logs: string[] = [];
		const drivers: ListeningDriver[] = [];
		const settled = Promise.withResolvers<void>();
		const sessionStore = new FakeSessionStore();
		mailbox = new OriginMailbox({
			timezone: "Asia/Seoul",
			originKey,
			store,
			clock,
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			statusProvider: () => "ok",
			sessionDirFor: (key, epoch) => sessionDirFor(join(dir, "sessions"), key, epoch),
			driverFactory: (_origin, sessionDir) => {
				const d = new ListeningDriver({ holdTurns: true, sessionDir, store: sessionStore });
				drivers.push(d);
				return d;
			},
			onTurnSettled: () => settled.resolve(),
		});

		const row: InboundRecord = {
			platformMessageId: "rep-1",
			originKey,
			ownerVerified: true,
			text: "analyze",
			threadRef: "rep-thread-1",
		};
		await mailbox.enqueue(row);
		const driver = drivers[0] as ListeningDriver;
		expect(driver).toBeDefined();

		const unit = "Streaming runaway repetition line that keeps echoing verbatim over and over.\n";
		let acc = "";
		for (let i = 0; i < 6; i += 1) {
			acc += unit.repeat(50);
			driver.emitEvent({
				type: "message_update",
				message: { role: "assistant", content: [{ type: "text", text: acc }] },
			});
		}
		expect(acc.length).toBeGreaterThanOrEqual(STOP_PATH_MIN_CHARS);

		await within(settled.promise, 2000, "repetition loop turn settled");
		expect(driver.calls).toContain("abort");
		expect(store.getInbound("rep-1")?.state).toBe("failed_notified");
		const deliveries = store.listDeliveries({ originKey }).map((d) => d.body);
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]).toContain("[turn failed] repetition-loop: text");
		expect(deliveries[0]).toContain(REPETITION_LOOP_NOTICE.replace(/\.$/, ""));
		expect(logs.some((line) => line.includes("repetition_loop_abort"))).toBe(true);
	});

	test("aborts live message_update repeated toolCall flood without waiting for tool_execution_end", async () => {
		const originKey = "discord/dm/200000000000000098";
		const logs: string[] = [];
		const drivers: ListeningDriver[] = [];
		const settled = Promise.withResolvers<void>();
		const sessionStore = new FakeSessionStore();
		mailbox = new OriginMailbox({
			timezone: "Asia/Seoul",
			originKey,
			store,
			clock,
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			statusProvider: () => "ok",
			sessionDirFor: (key, epoch) => sessionDirFor(join(dir, "sessions"), key, epoch),
			driverFactory: (_origin, sessionDir) => {
				const d = new ListeningDriver({ holdTurns: true, sessionDir, store: sessionStore });
				drivers.push(d);
				return d;
			},
			onTurnSettled: () => settled.resolve(),
		});

		await mailbox.enqueue({
			platformMessageId: "rep-tool-1",
			originKey,
			ownerVerified: true,
			text: "loop",
			threadRef: "rep-tool-thread-1",
		});
		const driver = drivers[0] as ListeningDriver;
		const content = Array.from({ length: TOOL_CALL_REPEAT_LIMIT }, () => ({
			type: "toolCall",
			name: "read",
			arguments: { path: "same.ts" },
		}));
		driver.emitEvent({
			type: "message_update",
			message: { role: "assistant", content },
			assistantMessageEvent: { type: "toolcall_end", contentIndex: TOOL_CALL_REPEAT_LIMIT - 1 },
		});

		await within(settled.promise, 2000, "repeated toolCall turn settled");
		expect(driver.calls).toContain("abort");
		expect(store.getInbound("rep-tool-1")?.state).toBe("failed_notified");
		const deliveries = store.listDeliveries({ originKey }).map((d) => d.body);
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]).toContain("[turn failed] repetition-loop: toolCall (read x16)");
		expect(
			logs.some(
				(line) =>
					line.includes("event=repetition_loop_abort") &&
					line.includes("channel=toolCall") &&
					line.includes("tool=read") &&
					line.includes(`count=${TOOL_CALL_REPEAT_LIMIT}`),
			),
		).toBe(true);
	});
});
