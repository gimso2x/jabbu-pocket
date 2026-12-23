import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import { monitorOrigin } from "../src/core/origin-prefixes";
import { recoverDispatched } from "../src/daemon/recovery";
import { createLogger } from "../src/log";
import { OmpDriverError, type OmpEntry } from "../src/omp/driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("restart recovery of a cut monitor turn", () => {
	const clock = { now: () => 1_000_000 };
	const tempDir = useTempDirs();
	let store: Store;
	let sessions: FakeSessionStore;
	let sessionDir: string;

	beforeEach(() => {
		const dir = tempDir("jabbu-monitor-recovery-");
		sessionDir = tempDir("jabbu-monitor-session-");
		store = openBotStore(join(dir, "jabbu.db"), clock);
		sessions = new FakeSessionStore();
	});

	afterEach(() => {
		store.close();
	});

	const user: OmpEntry = { id: "u1", type: "message", message: { role: "user", content: "run" } };
	const toolTurn: OmpEntry[] = [
		user,
		{
			id: "a1",
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "./send-invoice.sh" } }],
				stopReason: "toolUse",
			},
		},
		{ id: "r1", type: "message", message: { role: "toolResult", content: [{ type: "text", text: "sent" }] } },
	];
	const quietTurn: OmpEntry[] = [
		user,
		{
			id: "a1",
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: "thinking" }], stopReason: "length" },
		},
	];

	/** A session file as omp writes it: a title slot without an id, the session header, then the entries. */
	function writeSessionFile(entries: readonly OmpEntry[]): void {
		const lines = [{ type: "title", v: 1, title: "" }, { type: "session", id: "s1" }, ...entries];
		writeFileSync(join(sessionDir, "session.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
	}

	/** The daemon died with one monitor run dispatched; boot recovery settles it. */
	async function recover(entryCursor: string | null, startError?: OmpDriverError, onStart?: () => void) {
		const ledger = store.monitors;
		const monitor = ledger.addMonitor({
			name: "deploy",
			trigger: { kind: "cron", schedule: "0 0 1 1 *", timezone: "UTC" },
			instruction: "run",
			overlap: "queue",
			enabled: true,
			channel: "300000000000000001",
		});
		const event = ledger.admitManual(monitor.id);
		const originKey = monitorOrigin(monitor.id);
		store.ensureOrigin(originKey, sessionDir);
		const id = `monitor:${monitor.id}:${event.eventId}:1`;
		store.recordInbound({ originKey, platformMessageId: id, textRef: "run", threadRef: "300000000000000001:-" });
		ledger.markDispatched(event.eventId, id);
		store.markDispatched(id, { opRef: "op-1", entryCursor });
		await recoverDispatched({
			store,
			log: createLogger({ sink: () => {}, clock, redact }),
			driverFactory: (_origin, dir) => {
				onStart?.();
				return new FakeOmpDriver({ sessionDir: dir, store: sessions, ...(startError ? { startError } : {}) });
			},
		});
		const settled = ledger.getEvent(event.eventId);
		return { stage: settled?.stage, retryAt: settled?.nextAttemptAt ?? undefined };
	}

	const failedForGood = { stage: "failed_no_retry", retryAt: undefined } as const;
	const retried = { stage: "failed" as const, retryAt: expect.any(Number) };

	test("a run that called a tool is not run again", async () => {
		sessions.open(sessionDir).entries.push(...toolTurn);
		expect(await recover("e2")).toEqual(failedForGood);
	});

	test("a run that called no tool is retried", async () => {
		sessions.open(sessionDir).entries.push(...quietTurn);
		expect(await recover("e2")).toEqual(retried);
	});

	test("tool calls of an earlier turn do not stop the retry", async () => {
		sessions.open(sessionDir).entries.push(...toolTurn, { ...user, id: "u2" });
		expect(await recover("r1")).toEqual(retried);
	});

	test("a cursor the session file does not hold leaves the run failed", async () => {
		writeSessionFile(quietTurn);
		expect(await recover("gone")).toEqual(failedForGood);
	});

	test("a session that cannot be opened leaves the run failed", async () => {
		writeSessionFile(quietTurn);
		expect(await recover("u1", new OmpDriverError("rpc_error", "spawn failed"))).toEqual(failedForGood);
	});

	test("a run with no session record is retried", async () => {
		expect(await recover("e2", new OmpDriverError("rpc_error", "spawn failed"))).toEqual(retried);
	});

	test("an empty starting cursor with no session file is retried", async () => {
		expect(await recover(null)).toEqual(retried);
	});

	test("a run from an empty session that called a tool is not run again", async () => {
		writeSessionFile(toolTurn);
		expect(await recover(null)).toEqual(failedForGood);
	});

	test("a new empty session file of the recovery child does not hide the run's tool calls", async () => {
		writeSessionFile(toolTurn);
		utimesSync(join(sessionDir, "session.jsonl"), 1_000, 1_000);
		const openEmpty = () => writeFileSync(join(sessionDir, "z-new.jsonl"), '{"type":"session","id":"s2"}\n');
		expect(await recover(null, undefined, openEmpty)).toEqual(failedForGood);
	});

	test("a run from an empty session that called no tool is retried", async () => {
		writeSessionFile(quietTurn);
		expect(await recover(null)).toEqual(retried);
	});

	test("an agy conversation, whose record a new process cannot read, leaves the run failed", async () => {
		writeFileSync(join(sessionDir, "agy-conversation.json"), "{}");
		expect(await recover(null)).toEqual(failedForGood);
	});

	test("a conversation turn that called a tool still gets the interrupted notice", async () => {
		const originKey = "discord/dm/200000000000000001";
		store.ensureOrigin(originKey, sessionDir);
		sessions.open(sessionDir).entries.push(...toolTurn);
		store.recordInbound({
			originKey,
			platformMessageId: "m1",
			textRef: "run",
			threadRef: "200000000000000001:m1",
		});
		store.markDispatched("m1", { opRef: "op-dm", entryCursor: "e2" });
		const result = await recoverDispatched({
			store,
			log: createLogger({ sink: () => {}, clock, redact }),
			driverFactory: (_origin, dir) => new FakeOmpDriver({ sessionDir: dir, store: sessions }),
		});
		expect(result).toEqual({ answered: 0, interrupted: 1, continued: 0 });
		expect(store.getInbound("m1")?.state).toBe("failed_notified");
	});
});
