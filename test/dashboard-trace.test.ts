import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { closeReadDbs } from "../src/dashboard/read-db";
import type { DashboardSnapshot } from "../src/dashboard/snapshot";
import {
	readCwdTrace,
	readSessionTrace,
	readTurnTrace,
	type TraceError,
	type TraceSpan,
	type TurnTrace,
} from "../src/dashboard/trace";
import { readTranscript } from "../src/dashboard/trace-transcript";
import { ompSessionDirFor } from "../src/omp/session-dir";
import { openSeeded } from "./helpers/dashboard-db";
import { useDashboardServers } from "./helpers/dashboard-server";
import { jsonl, noticeEntry, skillEntry, withNotices } from "./helpers/skill-entries";
import { useTempDirs } from "./helpers/tracked-temp-dir";

afterEach(closeReadDbs);

const tempDir = useTempDirs();
const serve = useDashboardServers();

const T0 = Date.parse("2026-11-05T10:00:00Z");
const NOW = T0 + 60_000;
let home: string;
let sessionFile: string;
/** The omp session root `readCwdTrace` finds a worker's folder under. */
const where = () => ({ userHome: join(home, "user"), sessionsRoot: join(home, "omp-sessions") });

const iso = (offset: number): string => new Date(T0 + offset).toISOString();
const put = (file: string, entry: unknown): void => appendFileSync(file, `${JSON.stringify(entry)}\n`);
const assistant = (id: string, start: number, end: number, extra: Record<string, unknown>) => ({
	type: "message",
	id,
	timestamp: iso(end),
	message: { role: "assistant", model: "opus", timestamp: T0 + start, completedAt: T0 + end, ...extra },
});
const call = (id: string, name: string, intent: string) => ({ type: "toolCall", id, name, arguments: { i: intent } });
const result = (callId: string, at: number, isError = false, text = "ok") => ({
	type: "message",
	id: `r-${callId}`,
	timestamp: iso(at),
	message: { role: "toolResult", toolCallId: callId, isError, content: [{ type: "text", text }] },
});

/** One conversation with turn 1 dispatched at T0 (in `state`) and, when given, turn 2 dispatched at `nextAt`. */
function seed(state: string, nextAt?: number): void {
	const dbPath = join(home, "jabbu.db");
	const sessionDir = join(home, "sessions", "o", "e1");
	mkdirSync(sessionDir, { recursive: true });
	sessionFile = join(sessionDir, "s.jsonl");
	const db = openSeeded(dbPath, NOW);
	db.run(
		"INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES ('discord/dm/200000000000000001', 1, ?, ?)",
		[sessionDir, T0],
	);
	// A real turn leaves an omp cursor and its own op_ref (mailbox `#dispatch`); a steer shares the turn's op_ref.
	const add = (id: string, rowState: string, at: number | null) =>
		db.run(
			`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, op_ref, entry_cursor)
			 VALUES (?, 'discord/dm/200000000000000001', 1, 'x', ?, ?, ?, ?, ?)`,
			[id, rowState, T0 - 1000, at, at === null ? null : `op-${id}`, at === null ? null : `cursor-${id}`],
		);
	add("m1", state, T0);
	add("m2", "pending", null);
	if (nextAt !== undefined) add("m3", "dispatched", T0 + nextAt);
	db.close();
	put(sessionFile, { type: "session", timestamp: iso(-60_000) });
	put(sessionFile, { type: "model_change", timestamp: iso(-60_000), model: "anthropic/opus" });
	// The turn before: never part of this trace.
	put(sessionFile, assistant("old", -50_000, -40_000, { stopReason: "stop", content: [] }));
	put(sessionFile, { type: "message", id: "u1", timestamp: iso(200), message: { role: "user", content: [] } });
}

const shape = (span: TraceSpan) => [span.id, span.kind, span.status, span.start, span.end];
const traceOf = (now = NOW): Extract<TurnTrace, { ok: true }> => {
	const trace = readTurnTrace(home, 1, now);
	if (!trace.ok) throw new Error(trace.error);
	return trace;
};

beforeEach(() => {
	home = tempDir("jabbu-trace-");
});
describe("turn trace reader", () => {
	test("a live turn: model calls with tokens and cost, tool waits, a failed tool's masked error, the call being generated now", () => {
		seed("dispatched");
		put(
			sessionFile,
			assistant("a1", 1000, 3000, {
				stopReason: "toolUse",
				usage: { input: 2, cacheRead: 900, cacheWrite: 100, output: 50, cost: { total: 0.25 } },
				content: [call("t1", "read", "Reading the log"), call("t2", "bash", "Using sk-TESTKEY123 to probe")],
			}),
		);
		put(sessionFile, result("t1", 3500));
		put(sessionFile, result("t2", 8000, true, "exit 1 with xoxb-TEST-0\nmore"));
		const trace = traceOf();
		const [model, read, bash, pending] = trace.root.children ?? [];
		expect([trace.live, trace.root.status, trace.root.end]).toEqual([true, "running", undefined]);
		expect((trace.root.children ?? []).map(shape)).toEqual([
			["a1", "llm", "done", 1000, 3000],
			["t1", "tool", "done", 3000, 3500],
			["t2", "tool", "failed", 3000, 8000],
			["pending-model", "llm", "running", 8000, undefined],
		]);
		expect(model).toMatchObject({ tokensIn: 1002, tokensOut: 50, cost: 0.25, detail: "→ read · bash" });
		expect(read?.detail).toBe("Reading the log");
		expect([bash?.detail, bash?.error]).toEqual(["Using [REDACTED] to probe", "exit 1 with [REDACTED] more"]);
		expect(pending?.detail).toBe("응답 생성 중");
	});

	test("an uncertain turn stays live: its root runs and its unanswered tool is not failed (r67 F7)", () => {
		seed("uncertain");
		put(sessionFile, assistant("a1", 1000, 2000, { stopReason: "toolUse", content: [call("t1", "bash", "x")] }));
		const trace = traceOf();
		expect([trace.live, trace.root.status, trace.root.end]).toEqual([true, "running", undefined]);
		expect((trace.root.children ?? []).map(shape)).toEqual([
			["a1", "llm", "done", 1000, 2000],
			["t1", "tool", "running", 2000, undefined],
		]);
	});

	test("a finished turn stops at the next dispatch, fails a tool call never answered and ends with its last span", () => {
		seed("answered", 20_000);
		put(sessionFile, assistant("a1", 1000, 2000, { stopReason: "toolUse", content: [call("t1", "bash", "x")] }));
		put(sessionFile, { type: "custom", timestamp: iso(9000) });
		put(sessionFile, assistant("a2", 21_000, 25_000, { stopReason: "stop", content: [] }));
		const trace = traceOf();
		expect((trace.root.children ?? []).map(shape)).toEqual([
			["a1", "llm", "done", 1000, 2000],
			["t1", "tool", "failed", 2000, 2000],
		]);
		expect([trace.live, trace.root.status, trace.root.end]).toEqual([false, "done", 2000]);
	});

	test("sub-agents beside the session are children with ids of their own; a stopped one ends at its last message", () => {
		seed("dispatched");
		put(sessionFile, assistant("a1", 1000, 2000, { stopReason: "toolUse", content: [call("t1", "task", "Spawning")] }));
		put(sessionFile, result("t1", 2100));
		mkdirSync(sessionFile.replace(/\.jsonl$/, ""));
		const sub = join(sessionFile.replace(/\.jsonl$/, ""), "Scout.jsonl");
		put(sub, { type: "session", timestamp: iso(2050) });
		put(sub, { type: "model_change", timestamp: iso(2050), model: "anthropic/sonnet" });
		put(
			sub,
			assistant("a1", 2100, 5000, { stopReason: "stop", usage: { output: 9, cost: { total: 0.5 } }, content: [] }),
		);
		put(sub, { type: "custom", timestamp: iso(40_000) });
		const scout = (traceOf().root.children ?? []).find((span) => span.kind === "subagent");
		expect(scout && shape(scout)).toEqual(["agent:Scout", "subagent", "done", 2050, 5000]);
		expect(scout?.detail).toBe("anthropic/sonnet");
		expect((scout?.children ?? []).map(shape)).toEqual([["agent:Scout/a1", "llm", "done", 2100, 5000]]);
	});

	test.each<[number, TraceError]>([
		[2, "not_dispatched"],
		[99, "unknown_turn"],
	])("inbound %i has no trace: %s", (id, error) => {
		seed("dispatched");
		expect(readTurnTrace(home, id, NOW)).toEqual({ ok: false, error });
	});

	test("a turn in a large session file is traced from the tail, with no compaction count from the partial tail (r34 F7)", () => {
		seed("answered", 20_000);
		const pad = "x".repeat(100_000);
		for (let n = 0; n < 12; n += 1) put(sessionFile, { type: "custom", timestamp: iso(-1000 + n), pad });
		put(sessionFile, {
			type: "message",
			id: "u-turn",
			timestamp: iso(500),
			message: { role: "user", content: [{ type: "text", text: "do it" }] },
		});
		put(sessionFile, assistant("a1", 1000, 2000, { stopReason: "toolUse", content: [call("t1", "read", "Reading")] }));
		put(sessionFile, result("t1", 2500));
		put(sessionFile, {
			type: "compaction",
			id: "comp-1",
			timestamp: iso(3000),
			firstKeptEntryId: "u1",
			tokensBefore: 9000,
			tokensAfter: 1000,
		});
		put(sessionFile, assistant("a2", 4000, 5000, { stopReason: "stop", content: [] }));
		const trace = traceOf();
		const children = trace.root.children ?? [];
		expect(children.map(shape)).toEqual([
			["a1", "llm", "done", 1000, 2000],
			["t1", "tool", "done", 2000, 2500],
			["comp-1", "compaction", "done", 3000, 3000],
			["a2", "llm", "done", 4000, 5000],
		]);
		// The kept entry predates the tail, so the count is unknown here (a whole-file read would say 0).
		expect(children.find((span) => span.id === "a2")?.compactedTools).toBeUndefined();
	});

	test("a recorded session file that is gone falls back to the dir's live file, while an existing one stays preferred (r34 F5)", () => {
		seed("dispatched");
		put(sessionFile, assistant("a1", 1000, 2000, { stopReason: "stop", content: [] }));
		const live = join(dirname(sessionFile), "live.jsonl");
		put(live, assistant("aLive", 3000, 4000, { stopReason: "stop", content: [] }));
		utimesSync(sessionFile, new Date(T0 - 1000), new Date(T0 - 1000));
		utimesSync(live, new Date(T0 + 5000), new Date(T0 + 5000));
		withDb((db) =>
			db.run("UPDATE origins SET session_file = ? WHERE origin_key = 'discord/dm/200000000000000001'", [
				join(dirname(sessionFile), "gone.jsonl"),
			]),
		);
		expect((traceOf().root.children ?? []).map((span) => span.id)).toEqual(["aLive"]);
		withDb((db) =>
			db.run("UPDATE origins SET session_file = ? WHERE origin_key = 'discord/dm/200000000000000001'", [sessionFile]),
		);
		expect((traceOf().root.children ?? []).map((span) => span.id)).toEqual(["a1"]);
	});

	test("a session file that disappears mid-read reads as no_session, not a throw (r34 F8)", () => {
		seed("dispatched");
		// A plain file where the sub-agent dir should be stands in for the mid-read race: its listing throws
		// ENOTDIR on the same catch a file vanishing between the existence check and the parse takes.
		writeFileSync(sessionFile.replace(/\.jsonl$/, ""), "not a dir");
		expect(readTurnTrace(home, 1, NOW)).toEqual({ ok: false, error: "no_session" });
	});

	test("a session dir removed mid-read reads as no_session, not a throw (r34 F8)", () => {
		const cwd = join(home, "work");
		const dir = ompSessionDirFor(cwd, where().userHome, where().sessionsRoot);
		mkdirSync(join(dir, ".."), { recursive: true });
		writeFileSync(dir, "not a dir");
		expect(readCwdTrace(cwd, true, { ...where(), now: NOW })).toEqual({ ok: false, error: "no_session" });
	});
});

/** Rows the delegated workers leave: lanes and the omp session files they wrote. */
const ORIGIN = "discord/dm/200000000000000001";
const withDb = (fn: (db: Database) => void): void => {
	const db = new Database(join(home, "jabbu.db"), { strict: true });
	try {
		fn(db);
	} finally {
		db.close();
	}
};
function addLane(
	name: string,
	at: number,
	extra: { parent?: string; status?: string; closed?: number; model?: string } = {},
): string {
	const sessionDir = join(home, "lane-sessions", name);
	const meta = {
		startedAt: T0 + at,
		lastProgressAt: T0 + at,
		steerSeq: 0,
		laneId: `L-${name}`,
		workerModel: extra.model ?? "zai/glm-5.3",
		...(extra.parent === undefined ? {} : { parentOrigin: extra.parent }),
	};
	const history = [
		{ at: T0 + at, event: "created" },
		...(extra.closed === undefined ? [] : [{ at: T0 + extra.closed, event: "closed" }]),
	];
	withDb((db) =>
		db.run(
			`INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at)
			 VALUES (?, 't', ?, ?, '/r', ?, ?, ?, ?, ?, ?)`,
			[
				name,
				`D1:${name}`,
				`jabbu/work/${name}`,
				sessionDir,
				extra.status ?? "closed",
				JSON.stringify(history),
				JSON.stringify(meta),
				T0 + at,
				T0 + at,
			],
		),
	);
	return sessionDir;
}
/** A worker session with one model call (`start`..`end`) and an optional model_change; written into `dir`. */
function writeWorker(dir: string, model: string, calls: Array<[number, number]>): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "w.jsonl");
	put(file, { type: "session", timestamp: iso(-90_000) });
	put(file, { type: "model_change", timestamp: iso(-90_000), model });
	for (const [start, end] of calls) {
		put(
			file,
			assistant(`w${start}`, start, end, {
				stopReason: "stop",
				model,
				usage: { output: 5, cost: { total: 0.1 } },
				content: [],
			}),
		);
	}
	return file;
}
const byId = (trace: Extract<TurnTrace, { ok: true }>, id: string) =>
	trace.root.children?.find((span) => span.id === id);
const ids = (span: TraceSpan): string[] => [span.id, ...(span.children ?? []).flatMap(ids)];

describe("delegated workers in the turn trace", () => {
	test("lanes the turn started hang under the turn root with their session calls; a lane without a session is a bar", () => {
		seed("answered", 20_000);
		writeWorker(addLane("lane-a", 4000, { parent: ORIGIN, closed: 12_000 }), "anthropic/sonnet", [[5000, 8000]]);
		addLane("lane-bar", 3000, { parent: ORIGIN, status: "working", model: "agy:gemini-3.8-flash" });
		const trace = traceOf();
		const workers = (trace.root.children ?? []).filter((span) => span.kind === "subagent");
		expect(workers.map((span) => span.id)).toEqual(["L-lane-bar", "L-lane-a"]);
		const lane = byId(trace, "L-lane-a");
		expect([lane && shape(lane), lane?.children?.[0]?.id]).toEqual([
			["L-lane-a", "subagent", "done", 4000, 8000],
			"L-lane-a/w5000",
		]);
		expect(lane?.children?.[0]?.model).toBe("anthropic/sonnet");
		const bar = byId(trace, "L-lane-bar");
		expect([bar && shape(bar), bar?.model, bar?.children]).toEqual([
			["L-lane-bar", "subagent", "running", 3000, undefined],
			"agy:gemini-3.8-flash",
			undefined,
		]);
		expect(trace.root.children?.map((span) => span.start)).toEqual(
			[...(trace.root.children ?? []).map((span) => span.start)].sort((a, b) => a - b),
		);
	});

	test("a paused lane reads as 멈춤, not 실패, and stays out of the 실패 count", () => {
		seed("answered", 20_000);
		writeWorker(addLane("lane-p", 4000, { parent: ORIGIN, status: "paused" }), "anthropic/sonnet", [[5000, 8000]]);
		const trace = traceOf();
		const workers = (trace.root.children ?? []).filter((span) => span.kind === "subagent");
		expect(workers.map((span) => [span.id, span.status])).toEqual([["L-lane-p", "paused"]]);
	});

	test("a finished lane without a closed event ends its bar at its last history event, not now (r67 F5)", () => {
		seed("answered", 20_000);
		// No session file: the span is bar-only and its end is
		// the bar end.
		addLane("lane-done", 4000, { parent: ORIGIN, status: "done-claimed" });
		withDb((db) =>
			db.run("UPDATE lanes SET history = ? WHERE name = 'lane-done'", [
				JSON.stringify([
					{ at: T0 + 4000, event: "created" },
					{ at: T0 + 12_000, event: "claim" },
				]),
			]),
		);
		const trace = traceOf();
		expect(byId(trace, "L-lane-done") && shape(byId(trace, "L-lane-done") as TraceSpan)).toEqual([
			"L-lane-done",
			"subagent",
			"done",
			4000,
			12_000,
		]);
	});

	test("only this turn's workers: another window, a lane without or with another parentOrigin stay out", () => {
		seed("answered", 20_000);
		addLane("lane-before", -5000, { parent: ORIGIN, closed: -1000 });
		addLane("lane-later", 25_000, { parent: ORIGIN });
		writeWorker(addLane("lane-none", 3000), "zai/glm-5.3", [[3500, 4000]]);
		writeWorker(addLane("lane-other", 3000, { parent: "discord/dm/200000000000000002" }), "zai/glm-5.3", [
			[3500, 4000],
		]);
		addLane("lane-in", 2000, { parent: ORIGIN, closed: 9000 });
		expect((traceOf().root.children ?? []).map((span) => span.id)).toEqual(["L-lane-in"]);
	});

	test("a working lane created before the turn joins when it worked inside the window; a quiet one stays out (r34 F6)", () => {
		seed("answered", 20_000);
		writeWorker(addLane("lane-old", -100_000, { parent: ORIGIN, status: "working" }), "zai/glm-5.3", [[3000, 5000]]);
		withDb((db) =>
			db.run("UPDATE lanes SET history = ? WHERE name = 'lane-old'", [
				JSON.stringify([
					{ at: T0 - 100_000, event: "created" },
					{ at: T0 + 2000, event: "reopened" },
				]),
			]),
		);
		writeWorker(addLane("lane-new", 1500, { parent: ORIGIN, closed: 12_000 }), "anthropic/sonnet", [[5000, 8000]]);
		writeWorker(addLane("lane-quiet", -100_000, { parent: ORIGIN, status: "working" }), "zai/glm-5.3", [[3000, 5000]]);
		const trace = traceOf();
		expect((trace.root.children ?? []).filter((span) => span.kind === "subagent").map((span) => span.id)).toEqual([
			"L-lane-old",
			"L-lane-new",
		]);
		expect(byId(trace, "L-lane-old")?.children?.map((child) => child.id)).toEqual(["L-lane-old/w3000"]);
	});

	test("an answered turn is live while a lane works (no root end) and ends with the latest lane once it is done", () => {
		seed("answered", 20_000);
		addLane("lane-w", 3000, { parent: ORIGIN, status: "working" });
		const live = traceOf();
		expect([live.live, live.root.status, live.root.end]).toEqual([true, "running", undefined]);
		withDb((db) =>
			db.run("UPDATE lanes SET status = 'closed', history = ? WHERE name = 'lane-w'", [
				JSON.stringify([
					{ at: T0 + 3000, event: "created" },
					{ at: T0 + 14_000, event: "closed" },
				]),
			]),
		);
		const done = traceOf();
		expect([done.live, done.root.status, done.root.end, byId(done, "L-lane-w")?.end]).toEqual([
			false,
			"done",
			14_000,
			14_000,
		]);
	});

	test("span ids stay unique across the turn and its workers, a pending model call included", () => {
		seed("dispatched");
		const dir = addLane("lane-run", 1000, { parent: ORIGIN, status: "working" });
		const file = writeWorker(dir, "zai/glm-5.3", []);
		put(file, { type: "message", id: "wu", timestamp: iso(3000), message: { role: "user", content: [] } });
		const trace = traceOf();
		const all = ids(trace.root);
		expect(all.filter((id) => id.endsWith("pending-model")).sort()).toEqual([
			"L-lane-run/pending-model",
			"pending-model",
		]);
		expect(new Set(all).size).toBe(all.length);
		expect(byId(trace, "L-lane-run")?.end).toBeUndefined();
	});

	test("a steer row of the same op_ref does not cut the turn; the next real turn does", () => {
		seed("answered", 20_000);
		withDb((db) =>
			db.run(
				`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, op_ref, entry_cursor)
				 VALUES ('steer', ?, 1, 'x', 'answered', ?, ?, 'op-m1', 'cursor-steer')`,
				[ORIGIN, T0 + 4000, T0 + 4000],
			),
		);
		put(sessionFile, assistant("a1", 1000, 2000, { stopReason: "stop", content: [] }));
		put(sessionFile, assistant("after-steer", 6000, 7000, { stopReason: "stop", content: [] }));
		put(sessionFile, assistant("next-turn", 21_000, 22_000, { stopReason: "stop", content: [] }));
		expect((traceOf().root.children ?? []).map((span) => span.id)).toEqual(["a1", "after-steer"]);
	});

	test("a main model call that began before dispatch starts at 0, like a worker call (r34 F2)", () => {
		seed("dispatched");
		put(sessionFile, assistant("a1", -3000, 7000, { stopReason: "stop", content: [] }));
		const trace = traceOf();
		expect((trace.root.children ?? []).map(shape)).toEqual([["a1", "llm", "done", 0, 7000]]);
	});
});

describe("cross-window tool calls (r34 F1)", () => {
	test("a tool asked before dispatch whose result lands inside the window is shown done, not dropped", () => {
		seed("answered", 20_000);
		put(
			sessionFile,
			assistant("pre", -2000, -1000, { stopReason: "toolUse", content: [call("c1", "read", "Reading before")] }),
		);
		put(sessionFile, result("c1", 2000));
		const trace = traceOf();
		expect((trace.root.children ?? []).map(shape)).toEqual([["c1", "tool", "done", 0, 2000]]);
		const tool = (trace.root.children ?? [])[0];
		expect([tool?.detail, tool?.resultBytes]).toEqual(["Reading before", 2]);
	});

	test("a tool answered after the next dispatch reads done (clamped to the window end), not failed", () => {
		seed("answered", 10_000);
		put(sessionFile, assistant("a1", 1000, 2000, { stopReason: "toolUse", content: [call("c2", "bash", "x")] }));
		put(sessionFile, result("c2", 15_000));
		const trace = traceOf();
		expect((trace.root.children ?? []).map(shape)).toEqual([
			["a1", "llm", "done", 1000, 2000],
			["c2", "tool", "done", 2000, 10_000],
		]);
		expect((trace.root.children ?? [])[1]?.resultBytes).toBe(2);
	});

	test("a tool with no result anywhere still fails on a finished turn (pinned behaviour kept)", () => {
		seed("answered", 10_000);
		put(sessionFile, assistant("a1", 1000, 2000, { stopReason: "toolUse", content: [call("c3", "bash", "x")] }));
		put(sessionFile, result("c3", 15_000, true, "boom"));
		const trace = traceOf();
		expect((trace.root.children ?? []).map(shape)).toEqual([
			["a1", "llm", "done", 1000, 2000],
			["c3", "tool", "failed", 2000, 10_000],
		]);
	});
});

describe("a damaged lanes row in the turn trace", () => {
	const damage = (name: string, column: "meta" | "history", value: string): void => {
		addLane(name, 5000, { parent: ORIGIN });
		withDb((db) => db.run(`UPDATE lanes SET ${column} = ? WHERE name = ?`, [value, name]));
	};
	const workerIds = (trace: Extract<TurnTrace, { ok: true }>): string[] =>
		(trace.root.children ?? []).filter((span) => span.kind === "subagent").map((span) => span.id);

	test("not-JSON and wrong-shaped meta or history on some lanes do not fail the trace; the intact lane shows and the skipped count is reported (defensive hardening of hand-damaged rows)", () => {
		seed("answered", 20_000);
		addLane("lane-ok", 4000, { parent: ORIGIN, closed: 12_000 });
		damage("lane-bad-meta", "meta", "{not json");
		damage("lane-null-meta", "meta", "null");
		damage("lane-array-meta", "meta", "[]");
		damage("lane-bad-history", "history", "[oops");
		damage("lane-obj-history", "history", "{}");
		damage("lane-null-element", "history", "[null]");
		damage("lane-string-at", "history", '[{"at":"x","event":"closed"}]');
		damage("lane-number-reason", "meta", `{"parentOrigin":"${ORIGIN}","tierReason":5}`);
		const trace = traceOf();
		expect(workerIds(trace)).toEqual(["L-lane-ok"]);
		expect(trace.skippedLanes).toBe(8);
	});

	test("an intact trace carries no skipped count and no note; valid history elements with extra fields still count as intact", () => {
		seed("answered", 20_000);
		addLane("lane-ok", 4000, { parent: ORIGIN, closed: 12_000 });
		withDb((db) =>
			db.run("UPDATE lanes SET history = ? WHERE name = 'lane-ok'", [
				JSON.stringify([
					{ at: T0 + 4000, event: "created", detail: "d" },
					{ at: T0 + 12_000, event: "closed", sha: "abc" },
				]),
			]),
		);
		const trace = traceOf();
		expect(workerIds(trace)).toEqual(["L-lane-ok"]);
		expect(trace.skippedLanes).toBeUndefined();
	});
});

describe("worker tier info and approvals in the turn trace", () => {
	const TOKEN = "xoxb-TEST-0";
	const setLaneTier = (name: string, tier: string | null, reason: string | null, conf: unknown): void =>
		withDb((db) => {
			const row = db.query<{ meta: string }, [string]>("SELECT meta FROM lanes WHERE name = ?").get(name);
			const meta = { ...JSON.parse(row?.meta ?? "{}"), tier, tierReason: reason, tierConfidence: conf };
			db.run("UPDATE lanes SET meta = ? WHERE name = ?", [JSON.stringify(meta), name]);
		});
	const addApproval = (id: string, at: number, expires: number, status = "pending", origin = ORIGIN): void =>
		withDb((db) =>
			db.run(
				`INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at, origin_key)
				 VALUES (?, 'C1', ?, ?, ?, ?, ?, ?)`,
				[id, `1.${id}`, `승인 요청 ${TOKEN}\n두 번째 줄`, status, T0 + at, T0 + expires, origin],
			),
		);

	function fixture(): void {
		seed("answered", 20_000);
		addLane("lane-a", 4000, { parent: ORIGIN, status: "working" });
		addLane("lane-b", 3000, { parent: ORIGIN, status: "working" });
		setLaneTier("lane-a", "low", "기계적", 0.7);
		addApproval("A-PEND", 5000, 600_000);
		addApproval("A-EXPIRED", 6000, 30_000);
		addApproval("A-OUTSIDE", 25_000, 600_000);
		addApproval("A-OTHER", 7000, 600_000, "pending", "discord/dm/200000000000000002");
	}

	test("workers carry tier, reason and confidence; approvals inside the window come masked, with a lapsed pending one expired", () => {
		fixture();
		const trace = traceOf();
		expect(byId(trace, "L-lane-b")?.worker).toEqual({ tier: null, tierReason: null, tierConfidence: null });
		expect(byId(trace, "L-lane-a")?.worker).toEqual({ tier: "low", tierReason: "기계적", tierConfidence: 0.7 });
		expect((trace.approvals ?? []).map((a) => [a.id, a.status])).toEqual([
			["A-PEND", "pending"],
			["A-EXPIRED", "expired"],
		]);
		expect(trace.approvals?.every((a) => !a.summary.includes(TOKEN) && !a.summary.includes("\n"))).toBe(true);
		expect(trace.root.children?.filter((span) => span.worker === undefined)).toEqual([]);
	});

	test("an unreadable stored confidence reads null", () => {
		fixture();
		for (const bad of ["", " ", "abc", "1.5", "-0.2", "Infinity"]) {
			setLaneTier("lane-a", "low", "r", bad);
			expect(byId(traceOf(), "L-lane-a")?.worker?.tierConfidence).toBeNull();
		}
	});

	test("a database without the approvals table still reads ok", () => {
		fixture();
		withDb((db) => db.run("DROP TABLE approvals"));
		const trace = traceOf();
		expect(trace.approvals).toEqual([]);
		expect(byId(trace, "L-lane-a")?.worker).toEqual({ tier: "low", tierReason: "기계적", tierConfidence: 0.7 });
	});
});

describe("api/turn/<id>/trace", () => {
	test("answers the reader under a prefix, 404 for a turn without a trace and trace_disabled without a reader", async () => {
		seed("dispatched");
		const snapshot = async (): Promise<DashboardSnapshot> => {
			throw new Error("not asked");
		};
		const { base } = serve({ snapshot, trace: (id) => readTurnTrace(home, id, NOW) });
		const ok = await fetch(`${base}/x/api/turn/1/trace`);
		expect(ok.status).toBe(200);
		expect(await ok.json()).toMatchObject({ ok: true, inboundId: 1, live: true });
		const pending = await fetch(`${base}/api/turn/2/trace`);
		expect([pending.status, await pending.json()]).toEqual([404, { ok: false, error: "not_dispatched" }]);
		const off = await fetch(`${serve({ snapshot }).base}/api/turn/1/trace`);
		expect([off.status, await off.json()]).toEqual([404, { error: "trace_disabled" }]);
	});
});

describe("a /skill: request in the trace", () => {
	const window = { from: T0, to: Number.POSITIVE_INFINITY, live: true, origin: T0 };
	const plain = (prompt: string) => ({
		type: "message",
		id: "u1",
		timestamp: iso(200),
		message: { role: "user", content: [{ type: "text", text: prompt }] },
	});
	const step = assistant("a1", 1000, 2000, { stopReason: "toolUse", content: [call("t1", "bash", "x")] });
	const write = (records: unknown[]): string => {
		const file = join(tempDir("jabbu-trace-skill-"), "s.jsonl");
		writeFileSync(file, jsonl(records));
		return file;
	};

	test("its sent text is the turn's input and the spans are those of a plain request; notices change nothing", () => {
		const prompt = "/skill:deploy 운영";
		for (const tail of [[], [step], [step, result("t1", 3000)]]) {
			const expected = readTranscript(write([plain(prompt), ...tail]), window);
			const skill = skillEntry("s1", prompt, iso(200));
			for (const records of [[skill], withNotices([skill], () => true)]) {
				const got = readTranscript(write([...records, ...tail]), window);
				expect(got).toEqual(expected);
			}
		}
		expect(readTranscript(write([skillEntry("s1", prompt, iso(200))]), window)).toMatchObject({
			lastIn: T0 + 200,
			inputs: [{ label: "현재 요청", bytes: Buffer.byteLength(prompt), warned: false }],
			spans: [{ id: "pending-model", start: 200 }],
		});
	});

	test("a request without its sent text leaves the inputs to the next one with text", () => {
		const records = [skillEntry("s1", undefined, iso(100)), plain("다음 요청")];
		expect(readTranscript(write(records), window).inputs?.map((input) => input.bytes)).toEqual([
			Buffer.byteLength("다음 요청"),
		]);
	});

	test("a worker's last turn starts at its last request, a /skill: one included, and not at a notice", () => {
		const records = [
			plain("첫 요청"),
			assistant("a0", 500, 900, { stopReason: "stop", content: [] }),
			skillEntry("s1", "/skill:deploy 운영", iso(5000)),
			noticeEntry("n1", "omp-super:directive", iso(5500)),
			assistant("a1", 6000, 7000, { stopReason: "stop", content: [] }),
		];
		const trace = readSessionTrace(write(records), NOW, false);
		if (!trace.ok) throw new Error(trace.error);
		expect(trace.startedAt).toBe(T0 + 5000);
		expect((trace.root.children ?? []).map((span) => span.id)).toEqual(["a1"]);
	});
});

describe("trace transcript previews", () => {
	test("P2 trace-transcript: records cache tokens and masks argsPreview/resultPreview", () => {
		const file = join(tempDir("jabbu-transcript-"), "s.jsonl");
		const lines = [
			{ type: "session", timestamp: "2026-11-26T02:00:00Z" },
			{
				type: "message",
				id: "u1",
				timestamp: "2026-11-26T02:00:01Z",
				message: { role: "user", content: [{ type: "text", text: "점검" }] },
			},
			{
				type: "message",
				id: "m1",
				timestamp: "2026-11-26T02:00:03Z",
				message: {
					role: "assistant",
					model: "opus",
					timestamp: Date.parse("2026-11-26T02:00:01Z"),
					completedAt: Date.parse("2026-11-26T02:00:03Z"),
					stopReason: "toolUse",
					usage: { input: 100, cacheRead: 800, cacheWrite: 100, output: 50, cost: { total: 0.4 } },
					content: [
						{ type: "toolCall", id: "c1", name: "bash", arguments: { i: "run probe", cmd: "echo sk-TESTKEY123" } },
					],
				},
			},
			{
				type: "message",
				id: "r1",
				timestamp: "2026-11-26T02:00:05Z",
				message: {
					role: "toolResult",
					toolCallId: "c1",
					isError: false,
					content: [{ type: "text", text: "ok xoxb-TEST-0 done" }],
				},
			},
		];
		writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
		const tr = readTranscript(file, {
			from: Date.parse("2026-11-26T02:00:00Z"),
			to: Number.POSITIVE_INFINITY,
			live: false,
			origin: Date.parse("2026-11-26T02:00:00Z"),
		});
		const llm = tr.spans[0];
		const tool = tr.spans[1];
		expect(llm).toMatchObject({ tokensIn: 1000, tokensInput: 100, cacheRead: 800, cacheWrite: 100, tokensOut: 50 });
		expect(tool?.argsPreview).toBe("cmd: echo [REDACTED]");
		expect(tool?.resultPreview).toBe("ok [REDACTED] done");
		expect(`${tool?.argsPreview} ${tool?.resultPreview}`).not.toContain("sk-TESTKEY123");
		expect(`${tool?.argsPreview} ${tool?.resultPreview}`).not.toContain("xoxb-TEST-0");
	});
});

describe("dashboard request log", () => {
	test("hears each detail read once and the snapshot poll; the index, health, other polls and streams are not", async () => {
		seed("dispatched");
		const heard: string[] = [];
		const { base } = serve({
			snapshot: async () => {
				throw new Error("not built");
			},
			onError: () => {},
			onRequest: (kind, detail) => heard.push(detail === undefined ? kind : `${kind}:${detail}`),
			trace: (id) => readTurnTrace(home, id, NOW),
			conversation: () => ({ ok: false, error: "unknown_origin" }),
			monitorDetail: () => ({ ok: false, error: "unknown_monitor" }),
			live: async () => null,
		});
		for (const path of [
			"/?view=turns&origin=discord/dm/200000000000000003",
			"/x/",
			"/api/turn/1/trace",
			"/api/thread/conversation?origin=discord/dm/200000000000000003",
			"/api/monitor/detail?id=m1",
			"/healthz",
			"/api/snapshot",
			"/api/thread/live?origin=discord/dm/200000000000000003",
		]) {
			await (await fetch(`${base}${path}`)).arrayBuffer();
		}
		for (const path of ["/api/thread/live/events?origin=discord/dm/200000000000000003"]) {
			await fetch(`${base}${path}`, { method: "HEAD" });
		}
		expect(heard).toEqual(["trace", "conversation", "monitor_detail", "snapshot"]);
	});

	test("a request log that throws leaves the answer as it was", async () => {
		seed("dispatched");
		const { base } = serve({
			snapshot: async () => {
				throw new Error("not asked");
			},
			onRequest: () => {
				throw new Error("log unwritable");
			},
			trace: (id) => readTurnTrace(home, id, NOW),
		});
		const ok = await fetch(`${base}/api/turn/1/trace`);
		expect(ok.status).toBe(200);
		expect(await ok.json()).toMatchObject({ ok: true, inboundId: 1 });
	});
});
