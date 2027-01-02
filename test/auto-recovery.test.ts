import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OriginMailbox } from "../src/core/mailbox";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import {
	proveToolFreeFailure,
	readLastAssistantEntry,
	readSessionEntriesSince,
	TOOL_FREE_OP_PREFIX,
} from "../src/core/tool-free-recovery";
import { composeTurnPrompt, type InboundRecord } from "../src/core/types";
import { recoverDispatched } from "../src/daemon/recovery";
import { createLogger, type Logger } from "../src/log";
import { parseResetAtMs } from "../src/monitors/reset-at";
import type { OmpEntry } from "../src/omp/driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { SendFaultDriver } from "./helpers/send-fault-driver";

const BASE_NOW = Date.parse("2026-11-27T01:00:00Z");

function writeJsonl(path: string, rows: readonly unknown[], brokenTail?: string): void {
	const lines = rows.map((row) => JSON.stringify(row));
	if (brokenTail !== undefined) lines.push(brokenTail);
	writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
}

describe("tool-free session journal proof", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "jabbu-toolfree-unit-"));
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	test("proves error/aborted/errorMessage tool-free failures including wrapped prompts and model_change entries", () => {
		const file = join(tmpDir, "session.jsonl");
		const wrapped = composeTurnPrompt(["[맥락] 이전 요약"], "배포 상태를 확인해 줘");
		writeJsonl(file, [
			{ id: "e1", parentId: null, type: "session", version: 3 },
			{ id: "e2", parentId: "e1", type: "model_change", model: "anthropic/claude-opus-5-5" },
			{
				id: "e3",
				parentId: "e2",
				type: "message",
				message: { role: "user", content: [{ type: "text", text: wrapped }] },
			},
			{
				id: "e4",
				parentId: "e3",
				type: "message",
				message: {
					role: "assistant",
					content: [],
					stopReason: "error",
					errorMessage: "429 usage limit exhausted. resets in 15m",
				},
			},
		]);

		const entries = readSessionEntriesSince(file, "e2");
		expect(entries).toBeDefined();
		const proof = proveToolFreeFailure(entries ?? [], "배포 상태를 확인해 줘");
		expect(proof).toEqual({
			reason: "429 usage limit exhausted. resets in 15m",
			failureKind: "provider_limit",
			assistantEntryId: "e4",
		});

		const abortedEntries: OmpEntry[] = [
			{ id: "u1", type: "message", message: { role: "user", content: "안녕" } },
			{ id: "s1", type: "thinking_level_change" },
			{ id: "a1", type: "message", message: { role: "assistant", content: [], stopReason: "aborted" } },
		];
		expect(proveToolFreeFailure(abortedEntries, "안녕")).toEqual({
			reason: "aborted",
			failureKind: "unknown",
			assistantEntryId: "a1",
		});
	});

	test("rejects toolCall, tool_use, toolResult, bashExecution, completed stop, missing/empty tail, and torn JSONL", () => {
		const cases: Array<{ name: string; entries: OmpEntry[] }> = [
			{
				name: "toolUse stopReason",
				entries: [
					{ id: "u1", type: "message", message: { role: "user", content: "run" } },
					{
						id: "a1",
						type: "message",
						message: {
							role: "assistant",
							content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }],
							stopReason: "toolUse",
						},
					},
				],
			},
			{
				name: "tool_use block even with stopReason error",
				entries: [
					{ id: "u1", type: "message", message: { role: "user", content: "run" } },
					{
						id: "a1",
						type: "message",
						message: {
							role: "assistant",
							content: [{ type: "tool_use", id: "c1", name: "bash" }],
							stopReason: "error",
							errorMessage: "429",
						} as OmpEntry["message"],
					},
				],
			},
			{
				name: "toolResult message",
				entries: [
					{ id: "u1", type: "message", message: { role: "user", content: "run" } },
					{ id: "r1", type: "message", message: { role: "toolResult", content: [] } },
					{ id: "a1", type: "message", message: { role: "assistant", content: [], stopReason: "error" } },
				],
			},
			{
				name: "non-whitelisted bashExecution entry",
				entries: [
					{ id: "u1", type: "message", message: { role: "user", content: "run" } },
					{ id: "b1", type: "bashExecution" },
					{ id: "a1", type: "message", message: { role: "assistant", content: [], stopReason: "error" } },
				],
			},
			{
				name: "completed stop answer",
				entries: [
					{ id: "u1", type: "message", message: { role: "user", content: "run" } },
					{
						id: "a1",
						type: "message",
						message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
					},
				],
			},
			{
				name: "empty tail after user prompt",
				entries: [{ id: "u1", type: "message", message: { role: "user", content: "run" } }],
			},
			{
				name: "missing prompt",
				entries: [{ id: "u1", type: "message", message: { role: "user", content: "other" } }],
			},
		];
		for (const item of cases) {
			expect(proveToolFreeFailure(item.entries, "run")).toBeUndefined();
		}

		// Unknown since cursor or torn tail fails closed.
		const file = join(tmpDir, "torn.jsonl");
		writeJsonl(
			file,
			[
				{ id: "e1", type: "session" },
				{ id: "e2", type: "message", message: { role: "user", content: "run" } },
				{ id: "e3", type: "message", message: { role: "assistant", content: [], stopReason: "error" } },
			],
			'{"id":"e4","type":"mess',
		);
		expect(readSessionEntriesSince(file, "e1")).toBeUndefined();
		expect(readSessionEntriesSince(file, "missing-cursor")).toBeUndefined();
	});

	test("reads only the tail on a large file: damage before the cursor is sliced away, damage after it fails closed", () => {
		// ~110 bytes per filler line: 2000 lines push the file well past the 64 KiB first tail window.
		const filler = (i: number): { id: string; type: string } => ({ id: `fill-${i}`, type: "session" });
		const fillers = Array.from({ length: 2000 }, (_, i) => filler(i));
		const turn = [
			{ id: "e1", type: "session" },
			{ id: "e2", type: "message", message: { role: "user", content: "run" } },
			{ id: "e3", type: "message", message: { role: "assistant", content: [], stopReason: "error" } },
		];

		// Cursor near the tail, with a torn line far before it: the damage is sliced away.
		const nearTail = join(tmpDir, "near-tail.jsonl");
		writeJsonl(nearTail, [...fillers, ...turn], undefined);
		const nearTailTorn = join(tmpDir, "near-tail-torn-before.jsonl");
		writeFileSync(
			nearTailTorn,
			`${[...fillers.map((row) => JSON.stringify(row)), '{"id":"broken","type":"mess', ...turn.map((row) => JSON.stringify(row))].join("\n")}\n`,
		);
		const entries = readSessionEntriesSince(nearTailTorn, "e1");
		expect(entries?.map((entry) => entry.id)).toEqual(["e2", "e3"]);
		expect(proveToolFreeFailure(entries ?? [], "run")).toEqual({
			reason: "error",
			failureKind: "unknown",
			assistantEntryId: "e3",
		});

		// Cursor deep in the file, past the first 64 KiB window: growth still finds it.
		const deep = join(tmpDir, "deep.jsonl");
		writeJsonl(deep, [{ id: "e1", type: "session" }, ...fillers, ...turn.slice(1)]);
		const deepEntries = readSessionEntriesSince(deep, "e1");
		expect(deepEntries?.length).toBe(2002);
		expect(deepEntries?.at(-1)?.id).toBe("e3");
		expect(proveToolFreeFailure(deepEntries ?? [], "run")).toBeDefined();

		// A torn line after the cursor fails closed, even on a large file.
		const tornAfter = join(tmpDir, "torn-after.jsonl");
		writeJsonl(tornAfter, [...fillers, ...turn], '{"id":"e4","type":"mess');
		expect(readSessionEntriesSince(tornAfter, "e1")).toBeUndefined();

		// Missing cursor on a large file fails closed after the window grows to the whole file.
		expect(readSessionEntriesSince(nearTail, "missing-cursor")).toBeUndefined();

		// An empty cursor keeps the full read: all entries come back.
		const small = join(tmpDir, "small.jsonl");
		writeJsonl(small, turn);
		expect(readSessionEntriesSince(small, "")?.map((entry) => entry.id)).toEqual(["e1", "e2", "e3"]);
		expect(readSessionEntriesSince(small)?.map((entry) => entry.id)).toEqual(["e1", "e2", "e3"]);
	});
});

describe("parseResetAtMs", () => {
	test("parses relative, ISO, and local reset timestamps", () => {
		expect(parseResetAtMs("3h51m29s 뒤", BASE_NOW, "Asia/Seoul")).toBe(BASE_NOW + (3 * 3600 + 51 * 60 + 29) * 1000);
		expect(parseResetAtMs("15m 뒤", BASE_NOW, "Asia/Seoul")).toBe(BASE_NOW + 15 * 60_000);
		expect(parseResetAtMs("2026-11-27T04:30:00Z", BASE_NOW, "Asia/Seoul")).toBe(Date.parse("2026-11-27T04:30:00Z"));
		// Asia/Seoul is UTC+9: 2026-11-27 12:00:00 KST == 2026-11-27 03:00:00Z
		expect(parseResetAtMs("2026-11-27 12:00:00", BASE_NOW, "Asia/Seoul")).toBe(Date.parse("2026-11-27T03:00:00Z"));
		// BASE_NOW is 10:00 KST; "14:00" resolves to today 14:00 KST (05:00Z); "09:00" rolls to tomorrow 09:00 KST
		expect(parseResetAtMs("14:00", BASE_NOW, "Asia/Seoul")).toBe(Date.parse("2026-11-27T05:00:00Z"));
		expect(parseResetAtMs("09:00", BASE_NOW, "Asia/Seoul")).toBe(Date.parse("2026-11-28T00:00:00Z"));

		// Out-of-range wall times are not reset times (Date.UTC would silently normalize them).
		// Impossible calendar dates must be rejected, not normalized by Date.UTC (2월 31일 → 3월 3일) (a292).
		const FEB_NOW = Date.UTC(2026, 1, 20);
		expect(parseResetAtMs("2026-02-31 10:00", FEB_NOW, "UTC")).toBeUndefined();
		expect(parseResetAtMs("2026-02-30 10:00", FEB_NOW, "UTC")).toBeUndefined();
		expect(parseResetAtMs("2026-02-29 10:00", FEB_NOW, "UTC")).toBeUndefined();
		expect(parseResetAtMs("2024-02-30 10:00", Date.UTC(2024, 1, 20), "UTC")).toBeUndefined();
		expect(parseResetAtMs("2026-02-28 10:00", FEB_NOW, "UTC")).toBe(Date.UTC(2026, 1, 28, 10));
		expect(parseResetAtMs("2024-02-29 10:00", Date.UTC(2024, 1, 20), "UTC")).toBe(Date.UTC(2024, 1, 29, 10));
		expect(parseResetAtMs("25:00", BASE_NOW, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("14:60", BASE_NOW, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("23:59:60", BASE_NOW, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("2026-11-27 25:00:00", BASE_NOW, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("2026-13-01 12:00:00", BASE_NOW, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("23:59", BASE_NOW, "Asia/Seoul")).toBe(Date.parse("2026-11-27T14:59:00Z"));
		expect(parseResetAtMs("9:00", BASE_NOW, "Asia/Seoul")).toBe(Date.parse("2026-11-28T00:00:00Z"));

		// Month names, 12-hour clock, explicit IANA zones, year rollover, and invalid shapes.
		const nov19 = Date.parse("2026-11-19T00:00:00Z");
		expect(parseResetAtMs("Nov 20, 12am (Asia/Tokyo)", nov19, "UTC")).toBe(Date.parse("2026-11-19T15:00:00Z"));
		expect(parseResetAtMs("Nov 20, 12pm (Asia/Tokyo)", nov19, "UTC")).toBe(Date.parse("2026-11-20T03:00:00Z"));
		expect(parseResetAtMs("Nov 20, 3pm (Asia/Tokyo)", nov19, "UTC")).toBe(Date.parse("2026-11-20T06:00:00Z"));
		expect(parseResetAtMs("Nov 20, 3:30am (UTC)", nov19, "Asia/Seoul")).toBe(Date.parse("2026-11-20T03:30:00Z"));
		expect(parseResetAtMs("Nov 20, 11:05am (UTC)", nov19, "Asia/Seoul")).toBe(Date.parse("2026-11-20T11:05:00Z"));
		expect(parseResetAtMs("Nov 20, 3pm (Not/AZone)", nov19, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("Nov 12, 3pm (Asia/Tokyo)", nov19, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("Dec 30, 3pm (Asia/Tokyo)", nov19, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("Nov 31, 3pm (Asia/Tokyo)", nov19, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("Nov 20, 25pm (Asia/Tokyo)", nov19, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("Feb 29, 3pm (UTC)", Date.UTC(2026, 1, 20), "UTC")).toBeUndefined();
		expect(parseResetAtMs("Jan 2, 3pm (Asia/Tokyo)", Date.parse("2026-12-31T00:00:00Z"), "UTC")).toBe(
			Date.parse("2027-01-02T06:00:00Z"),
		);
		// Time-only 12h with explicit zone rolls over to the next day when already passed.
		expect(parseResetAtMs("5pm (Asia/Seoul)", Date.parse("2026-11-19T05:00:00Z"), "UTC")).toBe(
			Date.parse("2026-11-19T08:00:00Z"),
		);
		expect(parseResetAtMs("5pm (Asia/Seoul)", Date.parse("2026-11-19T09:00:00Z"), "UTC")).toBe(
			Date.parse("2026-11-20T08:00:00Z"),
		);
	});
});

describe("mailbox & recovery tool-free auto-closure", () => {
	const ORIGIN = "discord/ch/300000000000000001/t/100000000000000001";
	let dir: string;
	let clock: { now(): number };
	let store: Store;
	let log: Logger;
	let logs: string[];
	let counter = 0;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-toolfree-mb-"));
		clock = { now: () => BASE_NOW };
		store = openBotStore(join(dir, "jabbu.db"), clock);
		logs = [];
		log = createLogger({ sink: (line) => logs.push(line), clock, redact });
		counter = 0;
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function msg(text: string): InboundRecord {
		const id = `tf-${++counter}`;
		return {
			platformMessageId: id,
			originKey: ORIGIN,
			ownerVerified: true,
			text,
			threadRef: `300000000000000001:${id}`,
		};
	}

	/** A fresh message for `text`, already recorded as inbound in the store. */
	function recordedMsg(text: string): InboundRecord {
		const record = msg(text);
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: record.platformMessageId,
			textRef: record.text,
			threadRef: record.threadRef,
		});
		return record;
	}

	/** The journal file of ORIGIN's first session, its directory created and bound in the store. */
	function bootSessionFile(): string {
		const sDir = sessionDirFor(join(dir, "sessions"), ORIGIN, 1);
		mkdirSync(sDir, { recursive: true });
		store.ensureOrigin(ORIGIN, sDir);
		return join(sDir, "boot.jsonl");
	}

	/** Boot recovery over the store with fake drivers on `sessions` (a fresh store per driver when omitted). */
	const recover = (sessions?: FakeSessionStore) =>
		recoverDispatched({
			store,
			driverFactory: (_o, sd) => new FakeOmpDriver({ sessionDir: sd, store: sessions ?? new FakeSessionStore() }),
			log,
		});

	/** The mailbox options every ORIGIN mailbox here shares. */
	const mailboxBase = () => ({
		timezone: "Asia/Seoul",
		originKey: ORIGIN,
		store,
		clock,
		log,
		statusProvider: () => "ok" as const,
		sessionDirFor: (k: string, e: number) => sessionDirFor(join(dir, "sessions"), k, e),
	});

	/** An assistant entry that stopped on `errorMessage` before any tool ran. */
	const failedEntry = (id: string, errorMessage: string) => ({
		id,
		type: "message",
		message: { role: "assistant", content: [], stopReason: "error", errorMessage },
	});

	test("runtime prompt_timeout closes tool-free failure as failed_notified without uncertain, while toolCall stays uncertain", async () => {
		const sessions = new FakeSessionStore();
		const sDir = sessionDirFor(join(dir, "sessions"), ORIGIN, 1);
		mkdirSync(sDir, { recursive: true });
		const sessionFile = join(sDir, "2026-11-27.jsonl");

		class FileTimeoutDriver extends SendFaultDriver {
			toolCallOnTimeout = false;
			override async prompt(text: string): Promise<string> {
				writeJsonl(sessionFile, [
					{ id: "e1", parentId: null, type: "model_change" },
					{ id: "e2", parentId: "e1", type: "thinking_level_change" },
					{ id: "e3", parentId: "e2", type: "message", message: { role: "user", content: [{ type: "text", text }] } },
					{
						id: "e4",
						parentId: "e3",
						type: "message",
						message: this.toolCallOnTimeout
							? {
									role: "assistant",
									content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: {} }],
									stopReason: "toolUse",
								}
							: { role: "assistant", content: [], stopReason: "error", errorMessage: "429 usage limit exhausted" },
					},
				]);
				this.timeoutAfterDelivery = true;
				return super.prompt(text);
			}
		}

		let nextHasToolCall = false;
		const mailbox = new OriginMailbox({
			...mailboxBase(),
			driverFactory: (_o, sd) => {
				const drv = new FileTimeoutDriver({ holdTurns: true, sessionDir: sd, store: sessions });
				drv.toolCallOnTimeout = nextHasToolCall;
				return drv;
			},
		});

		const first = msg("실패할 요청");
		await mailbox.enqueue(first);
		expect(store.getInbound(first.platformMessageId)?.state).toBe("failed_notified");
		expect(store.listInbound({ state: "uncertain" })).toHaveLength(0);
		expect(store.listDeliveries({ originKey: ORIGIN }).at(-1)?.body).toContain("도구 실행 전 실패로 안전 종료");

		nextHasToolCall = true;
		const second = msg("도구 쓴 요청");
		await mailbox.enqueue(second);
		expect(store.getInbound(second.platformMessageId)).toMatchObject({
			state: "uncertain",
			uncertainReason: "prompt_timeout",
		});
		await mailbox.close();
	});

	test("boot recovery settles tool-free sending rows from .jsonl and FakeOmpDriver without resending", async () => {
		const sessionFile = bootSessionFile();

		const r1 = recordedMsg("부팅 전 도구 미호출 실패");
		store.claimSending(r1.platformMessageId, "e2");
		const r2 = recordedMsg("부팅 전 미확인");
		store.claimSending(r2.platformMessageId, "e4");

		const journal = [
			{ id: "e1", type: "model_change" },
			{ id: "e2", type: "thinking_level_change" },
			{ id: "e3", type: "message", message: { role: "user", content: [{ type: "text", text: r1.text }] } },
			failedEntry("e4", "rate_limit"),
			{ id: "e5", type: "message", message: { role: "user", content: [{ type: "text", text: r2.text }] } },
		];
		// r2's entry is not in the file yet: nothing proves its send either way (no lease check here), so it stays uncertain.
		writeJsonl(sessionFile, journal.slice(0, -1));

		const res1 = await recover();
		expect(res1).toEqual({ answered: 0, interrupted: 0, continued: 0, toolFreeClosed: 1 });
		expect(store.getInbound(r1.platformMessageId)).toMatchObject({
			state: "failed_notified",
			opRef: `${TOOL_FREE_OP_PREFIX}${r1.platformMessageId}`,
		});
		expect(store.getInbound(r2.platformMessageId)).toMatchObject({
			state: "uncertain",
			uncertainReason: "send_interrupted",
		});

		// Also verify in-memory FakeOmpDriver fallback (no .jsonl on disk) + post-turn uncertain auto-close.
		const memOrigin = "discord/dm/200000000000000099";
		const memDir = sessionDirFor(join(dir, "sessions"), memOrigin, 1);
		store.ensureOrigin(memOrigin, memDir);
		const memRow = {
			platformMessageId: "mem-1",
			originKey: memOrigin,
			textRef: "메모리 실패",
			threadRef: "200000000000000099:mem-1",
		};
		store.recordInbound(memRow);
		store.claimSending("mem-1", "e2");

		const memSessions = new FakeSessionStore();
		const opened = memSessions.open(memDir);
		opened.entries.push(
			{
				id: "e3",
				parentId: "e2",
				type: "message",
				message: { role: "user", content: [{ type: "text", text: "메모리 실패" }] },
			},
			{ id: "e4", parentId: "e3", type: "message", message: { role: "assistant", content: [], stopReason: "aborted" } },
		);
		const res2 = await recover(memSessions);
		expect(res2.toolFreeClosed).toBe(1);
		expect(store.getInbound("mem-1")?.state).toBe("failed_notified");

		// Post-turn uncertain row proven tool-free on disk auto-closes as discarded after next turn settles.
		writeJsonl(sessionFile, [...journal, failedEntry("e6", "late failure")]);
		const settled = Promise.withResolvers<void>();
		const mb = new OriginMailbox({
			...mailboxBase(),
			driverFactory: (_o, sd) => new FakeOmpDriver({ sessionDir: sd, store: new FakeSessionStore() }),
			onTurnSettled: () => settled.resolve(),
		});
		await mb.enqueue(msg("후속 턴"));
		await settled.promise;
		await mb.close();
		expect(store.getInbound(r2.platformMessageId)?.state).toBe("discarded");
	});

	test("boot recovery closes a null-cursor uncertain row proven tool-free from the journal (r57 F-3)", async () => {
		const sessionFile = bootSessionFile();

		const row = recordedMsg("커서 없는 도구 미호출 실패");
		store.markUncertain(row.platformMessageId, "send_interrupted");
		expect(store.getInbound(row.platformMessageId)?.entryCursor).toBeNull();

		writeJsonl(sessionFile, [
			{ id: "e1", type: "model_change" },
			{ id: "e2", type: "message", message: { role: "user", content: [{ type: "text", text: row.text }] } },
			failedEntry("e3", "rate_limit"),
		]);

		const res = await recover();
		expect(res).toEqual({ answered: 0, interrupted: 0, continued: 0, toolFreeClosed: 1 });
		expect(store.getInbound(row.platformMessageId)).toMatchObject({
			state: "discarded",
			opRef: `${TOOL_FREE_OP_PREFIX}${row.platformMessageId}`,
		});
	});
});

const assistant = (id: string, usage: unknown, timestamp = "2026-11-27T10:00:00.000Z"): Record<string, unknown> => ({
	id,
	parentId: null,
	type: "message",
	timestamp,
	message: {
		role: "assistant",
		content: [{ type: "text", text: "old answer" }],
		usage,
		provider: "anthropic",
		model: "claude-sonnet-4",
	},
});

const usage = { input: 1000, cacheRead: 300000, cacheWrite: 5000, cost: { cacheWrite: 0.5 } };

describe("readLastAssistantEntry", () => {
	test("returns the last assistant entry with usage from the tail", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-seed-tail-"));
		try {
			const file = join(dir, "session.jsonl");
			writeFileSync(
				file,
				[
					JSON.stringify({ id: "e1", parentId: null, type: "model_change" }),
					JSON.stringify(assistant("e2", usage)),
					JSON.stringify(assistant("e3", undefined)),
					JSON.stringify({ id: "e4", parentId: "e3", type: "session_info" }),
				].join("\n"),
			);
			expect(readLastAssistantEntry(file)?.id).toBe("e2");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("returns undefined for a missing file and for a tail with no assistant usage", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-seed-tail-"));
		try {
			expect(readLastAssistantEntry(join(dir, "nope.jsonl"))).toBeUndefined();
			const file = join(dir, "session.jsonl");
			writeFileSync(
				file,
				[JSON.stringify(assistant("e2", undefined)), JSON.stringify({ id: "e3", type: "model_change" })].join("\n"),
			);
			expect(readLastAssistantEntry(file)).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("tolerates a truncated line at the tail boundary", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-seed-tail-"));
		try {
			const file = join(dir, "session.jsonl");
			writeFileSync(file, `${JSON.stringify(assistant("e2", usage))}\n{"id":"e3","type":"mess`);
			expect(readLastAssistantEntry(file)?.id).toBe("e2");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("does not look past the 64 KiB tail window", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-seed-tail-"));
		try {
			const file = join(dir, "session.jsonl");
			const filler = Array.from({ length: 1400 }, (_, i) =>
				JSON.stringify({
					id: `f${i}`,
					type: "message",
					message: { role: "user", content: [{ type: "text", text: "x".repeat(50) }] },
				}),
			);
			writeFileSync(file, [JSON.stringify(assistant("e2", usage)), ...filler].join("\n"));
			expect(readLastAssistantEntry(file)).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
