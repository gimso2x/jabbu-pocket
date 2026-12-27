import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { attempt, errorCode } from "../attempt";
import { pidAlive } from "../lock";
import { readTailJsonlRecordsSince, readTailJsonlRecordsUntil } from "../omp/jsonl";
import { ompSessionDirFor } from "../omp/session-dir";
import { newestSessionFile } from "../omp/session-heal";
import { defined } from "../omp/type-guards";
import type { LaneStatus } from "../store/lane-rows";
import { hostTimezone } from "../time";
import { hasSecretsSegment, isAllowedJobCwd, type JobInfo, jobAllowedRoots, readJobFile } from "./snapshot-jobs";
import { readApprovals } from "./trace-approvals";
import { laneActiveInWindow, laneTraceInfo, readTraceLanes } from "./trace-lanes";
import { lastUserAt, readBrief, readTranscript, type Transcript } from "./trace-transcript";

/**
 * Trace of one turn for the dashboard's waterfall: every model call, tool call and sub-agent of the turn's omp
 * session as a span on the turn's clock. Read-only (one `readonly` database handle, the session files read whole).
 */

export type SpanKind = "agent" | "subagent" | "llm" | "tool" | "compaction";
export type SpanStatus = "running" | "done" | "failed" | "paused" | "blocked";

export interface TraceSpan {
	id: string;
	name: string;
	kind: SpanKind;
	status: SpanStatus;
	/** Ms from the turn's dispatch; `end` is absent while the span runs. */
	start: number;
	end?: number;
	/** A few muted words after the name: the tool's intent, the tools a model call asked for, a sub-agent's model. */
	detail?: string;
	model?: string;
	/** The span's own numbers; agents add up their children on the page. */
	tokensIn?: number;
	tokensInput?: number;
	cacheRead?: number;
	cacheWrite?: number;
	tokensOut?: number;
	cost?: number;
	error?: string;
	argsPreview?: string;
	resultPreview?: string;
	children?: TraceSpan[];
	/** On the turn's root: the first prompt's blocks and the request (sizes and marks, no text). */
	inputs?: TraceInput[];
	/** On a tool: the size of its result, and what the tool cut from it. */
	resultBytes?: number;
	truncated?: { by: string; shownLines: number; totalLines: number };
	/** On the first model call after a compaction: how many of the turn's tool results it only has as a summary. */
	compactedTools?: number;
	/** On a sub-agent or worker: its first user message (the brief): size and masked first words. */
	briefBytes?: number;
	briefPreview?: string;
	/** Set on a lane's span (the workers the turn delegated to); absent on tools and in-turn sub-agents. */
	worker?: TraceWorker;
}

/** One part of a turn prompt: what it is (`회상`, `게시판`, `현재 요청`, `기타`…), its size, whether it carries an injection warning. */
export interface TraceInput {
	label: string;
	bytes: number;
	warned: boolean;
}

/** What the turn recorded about a worker's tier choice; each part is null when the row has none (or no such column). */
export interface TraceWorker {
	tier: string | null;
	tierReason: string | null;
	/** 0..1; a stored value that is not a number in that range reads null. */
	tierConfidence: number | null;
}

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "replied";

/** An owner approval the turn's conversation asked for inside the turn window (summary masked, one line). */
export interface TraceApproval {
	id: string;
	summary: string;
	status: ApprovalStatus;
	createdAt: number;
	decidedAt: number | null;
}

export type TraceError =
	| "no_database"
	| "unknown_turn"
	| "not_dispatched"
	| "no_session"
	| "unsupported_card"
	| "unknown_job";

export type TurnTrace =
	| {
			ok: true;
			/** Absent on a worker card's trace, which has no inbound row. */
			inboundId?: number;
			startedAt: number;
			now: number;
			live: boolean;
			truncated: boolean;
			/** Complete session lines dropped as unparseable in the turn's window (a torn last line is not counted). */
			droppedLines?: number;
			/** Lanes of the turn window left out because their stored `meta` or `history` was unreadable: the worker list may be incomplete. */
			skippedLanes?: number;
			root: TraceSpan;
			/** Only a turn trace has it: the approvals of the turn's origin created inside the turn window, oldest first. */
			approvals?: TraceApproval[];
	  }
	| { ok: false; error: TraceError };

/** The turn's root span over its transcript's spans and the workers it delegated to. */
function turnRoot(main: Transcript, live: boolean, failed: boolean, workers: TraceSpan[] = []): TraceSpan {
	// The session goes on past the turn (memory notes, the next request): a finished turn ends with its last span
	// (or its latest worker's end, when that runs longer).
	const lastEnd = Math.max(0, ...[...main.spans, ...workers].map((span) => span.end ?? span.start));
	return defined<TraceSpan>({
		id: "turn",
		name: "턴",
		kind: "agent",
		status: live ? "running" : failed ? "failed" : "done",
		start: 0,
		end: live ? undefined : lastEnd,
		inputs: main.inputs,
		model: main.model,
		children: workers.length === 0 ? main.spans : [...main.spans, ...workers].sort((a, b) => a.start - b.start),
	});
}

const NO_SESSION = { ok: false, error: "no_session" } as const;

/** `no_session` for a session file or dir that vanished mid-read, instead of throwing; anything else still throws. */
function sessionTrace(read: () => TurnTrace): TurnTrace {
	return attempt(read, (error) => {
		const code = errorCode(error);
		if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
		return NO_SESSION;
	});
}

/** The spans of `file` inside `window`, from the `tail` read of it. */
function transcriptOf(
	file: string,
	window: { from: number; to: number; live: boolean },
	tail: SessionTail,
): Transcript {
	const main = readTranscript(file, { ...window, origin: window.from }, undefined, tail.records);
	// A partial tail cannot tell kept from summarised entries (ids may predate it): no count, not an inflated one.
	if (!tail.wholeFile) for (const span of main.spans) delete span.compactedTools;
	return main;
}

/**
 * The trace of a worker's session file: its last turn, from the last `user` message to the end. A session with no
 * `user` message has no turn (`no_session`).
 */
export function readSessionTrace(file: string, now: number, live: boolean): TurnTrace {
	return sessionTrace(() => {
		// Only the last turn is traced: widen the session's tail window until its last `user` message is covered.
		const tail = readTailJsonlRecordsUntil(file, (entries) => lastUserAt(entries) !== undefined);
		const startedAt = lastUserAt(tail.records);
		if (startedAt === undefined) return NO_SESSION;
		const main = transcriptOf(file, { from: startedAt, to: Number.POSITIVE_INFINITY, live }, tail);
		return defined({
			ok: true,
			startedAt,
			now,
			live,
			truncated: main.truncated,
			droppedLines: tail.droppedLines || undefined,
			root: turnRoot(main, live, main.ending === "failed"),
		});
	});
}

/** Trace of the newest omp session file in `cwd`'s session folder (its last turn). */
export function readCwdTrace(
	cwd: string | null | undefined,
	live: boolean,
	where: { userHome: string; sessionsRoot: string; now: number },
): TurnTrace {
	if (!cwd) return NO_SESSION;
	return sessionTrace(() => {
		const file = sessionOf(ompSessionDirFor(cwd, where.userHome, where.sessionsRoot));
		return file === undefined ? NO_SESSION : readSessionTrace(file, where.now, live);
	});
}

/**
 * A background job's trace: its omp session folder (by `cwd`) newest file.
 * Dead and finished jobs are traced as non-live; when `homeDir` is given, `cwd` must sit inside allowed job roots
 * without any `secrets` component.
 */
export function readJobTrace(
	job: Pick<JobInfo, "state" | "health"> & { cwd?: string | null },
	where: { userHome: string; sessionsRoot: string; now: number; homeDir?: string },
): TurnTrace {
	const { cwd } = job;
	if (!cwd || hasSecretsSegment(cwd)) return NO_SESSION;
	if (where.homeDir !== undefined && !isAllowedJobCwd(cwd, jobAllowedRoots(where.homeDir, where.userHome)))
		return NO_SESSION;
	const live = job.state === "running" && job.health !== "dead";
	return readCwdTrace(cwd, live, where);
}

/** Reads `<homeDir>/jobs/<name>.json` and returns its `cwd`-based omp trace, or `unknown_job` when absent. */
export function readJobTraceByName(
	homeDir: string,
	name: string,
	where: { userHome: string; sessionsRoot: string; now: number; isAlive?: (pid: number) => boolean; timezone?: string },
): TurnTrace {
	const found = readJobFile(homeDir, name, where.now, where.isAlive ?? pidAlive, where.timezone ?? hostTimezone());
	if (found === undefined) return { ok: false, error: "unknown_job" };
	return readJobTrace(
		{ state: found.job.state, health: found.job.health, cwd: found.rawCwd ?? found.job.cwd },
		{ ...where, homeDir },
	);
}

/**
 * The dispatch times of the conversation's real turns, oldest first. Not every dispatched row starts a turn: a steer
 * (mailbox.ts `#steer`, `markDispatched` with the running turn's `opRef`) and a dialog answer (the same `opRef`) join
 * the turn already running, and an inline command (`!stop`, `!home`: mailbox.ts `markDispatched(…, entryCursor:
 * null)`) or a failed dispatch (`failed:` op_ref, `entryCursor: null`) never reaches omp. Only `#dispatch`'s
 * `markDispatched(row, { opRef, entryCursor })` (driver.prompt) leaves a cursor and a fresh `op_ref`.
 */
function turnStarts(db: Database, originKey: string): number[] {
	return db
		.query<{ at: number }, [string]>(
			`SELECT i.dispatched_at AS at FROM inbound i
			 WHERE i.origin_key = ? AND i.dispatched_at IS NOT NULL AND i.entry_cursor IS NOT NULL
			   AND NOT EXISTS (SELECT 1 FROM inbound e WHERE e.origin_key = i.origin_key AND e.op_ref = i.op_ref AND e.inbound_id < i.inbound_id)
			 ORDER BY i.dispatched_at`,
		)
		.all(originKey)
		.map((row) => row.at);
}

const LANE_SPAN_STATUS: Record<LaneStatus, SpanStatus> = {
	working: "running",
	"done-claimed": "done",
	closed: "done",
	"not-done": "failed",
	paused: "paused",
};

/** One worker found for the turn, before its span is built. */
interface Worker {
	id: string;
	status: SpanStatus;
	/** The worker's own start (before the clamp to the turn's dispatch) and its window end. */
	start: number;
	windowEnd: number;
	model: string | undefined;
	/** The newest omp session file; absent for agy, remote and session-less workers (a bar only). */
	file: string | undefined;
	info: TraceWorker;
	/** What the worker was told: the session's first user message. */
	brief: ReturnType<typeof readBrief>;
}

const sessionOf = (dir: string): string | undefined => (existsSync(dir) ? newestSessionFile(dir) : undefined);

/** Lanes whose `meta.parentOrigin` matches the origin and that were created or worked in `[from, to)`. */
function findWorkers(
	db: Database,
	originKey: string,
	window: { from: number; to: number },
	now: number,
): { workers: Worker[]; skippedLanes: number } {
	const { from, to } = window;
	const workers: Worker[] = [];
	const { lanes, skipped: skippedLanes } = readTraceLanes(db, from, to);
	for (const lane of lanes) {
		const { meta, history } = lane;
		if (meta.parentOrigin !== originKey) continue;
		// Most finished lanes have no `closed` event: end the bar (and the window) at the last history event, not now.
		const closed =
			lane.status === "working"
				? undefined
				: (history.findLast((entry) => entry.event === "closed")?.at ?? history.at(-1)?.at);
		const file = sessionOf(lane.session_dir);
		// A lane created before the turn joins only when it worked inside the window.
		if (lane.created_at < from && !laneActiveInWindow(lane, from, to, file)) continue;
		workers.push({
			id: meta.laneId ?? lane.name,
			status: LANE_SPAN_STATUS[lane.status],
			start: lane.created_at,
			windowEnd: closed ?? now,
			model: meta.workerModel ?? undefined,
			file,
			brief: file === undefined ? undefined : readBrief(file),
			info: laneTraceInfo(meta),
		});
	}
	return { workers, skippedLanes };
}

/** A worker's spans start and end on the turn's clock, never before its dispatch (the model call that began earlier). */
function clampSpan(span: TraceSpan): TraceSpan {
	const start = Math.max(0, span.start);
	return defined({
		...span,
		start,
		end: span.end === undefined ? undefined : Math.max(start, span.end),
		children: span.children?.map(clampSpan),
	});
}

/** A worker as a child span of the turn (omp session spans inside its window; agy/remote/session-less = bar only). */
function workerSpan(worker: Worker, turnStart: number): { span: TraceSpan; truncated: boolean } {
	const { id, status, model, brief, file, windowEnd } = worker;
	const from = Math.max(worker.start, turnStart);
	const start = from - turnStart;
	const live = status === "running";
	const session =
		file === undefined
			? undefined
			: readTranscript(file, { from, to: windowEnd, live, origin: turnStart }, { depth: 0, prefix: `${id}/` });
	const children = session?.spans.map(clampSpan);
	const lastEnd = Math.max(start, ...(children ?? []).map((child) => child.end ?? child.start));
	const shown = model ?? session?.model;
	const span: TraceSpan = {
		id,
		name: id,
		kind: "subagent",
		status,
		start,
		end: live ? undefined : Math.max(lastEnd, (session?.lastIn ?? windowEnd) - turnStart),
		detail: session === undefined ? `${shown ?? "모델 미상"} · 단계 기록 없음` : shown,
		model: shown,
		children,
		worker: worker.info,
		briefBytes: brief?.bytes,
		briefPreview: brief?.preview,
	};
	return { truncated: session?.truncated === true, span: defined(span) };
}

type SessionTail = Pick<ReturnType<typeof readTailJsonlRecordsSince>, "records" | "wholeFile">;

interface LocatedTurn {
	ok: true;
	originKey: string;
	state: string;
	startedAt: number;
	to: number;
	file: string;
}

/** Where inbound row `inboundId`'s turn lives: its session file and window, found on an open read-only handle. */
function locateTurn(db: Database, inboundId: number): LocatedTurn | { ok: false; error: TraceError } {
	if (!db.query("SELECT 1 FROM sqlite_master WHERE name='inbound'").get()) return { ok: false, error: "unknown_turn" };
	const turn = db
		.query<{ origin_key: string; state: string; dispatched_at: number | null }, [number]>(
			"SELECT origin_key, state, dispatched_at FROM inbound WHERE inbound_id = ?",
		)
		.get(inboundId);
	if (turn === null) return { ok: false, error: "unknown_turn" };
	if (turn.dispatched_at === null) return { ok: false, error: "not_dispatched" };
	const startedAt = turn.dispatched_at;
	const starts = turnStarts(db, turn.origin_key);
	const to = starts.find((at) => at > startedAt) ?? Number.POSITIVE_INFINITY;
	const origin = db
		.query<{ session_dir: string; session_file: string | null }, [string]>(
			"SELECT session_dir, session_file FROM origins WHERE origin_key = ?",
		)
		.get(turn.origin_key);
	let file = origin === null ? undefined : (origin.session_file ?? sessionOf(origin.session_dir));
	// A recorded file that is gone (rotation, heal, gc) must not hide the live file in the same dir.
	if (origin !== null && file !== undefined && !existsSync(file)) file = sessionOf(origin.session_dir);
	if (file === undefined || !existsSync(file)) return NO_SESSION;
	return { ok: true, originKey: turn.origin_key, state: turn.state, startedAt, to, file };
}

/**
 * The trace of inbound row `inboundId`: its origin's current session file, from the row's dispatch to the next real
 * turn's dispatch of the same conversation (or now), with the lanes that turn delegated to as child spans.
 * A pending row has no trace yet.
 */
export function readTurnTrace(homeDir: string, inboundId: number, now: number): TurnTrace {
	const dbPath = join(homeDir, "jabbu.db");
	if (!existsSync(dbPath)) return { ok: false, error: "no_database" };
	const db = new Database(dbPath, { readonly: true, strict: true });
	try {
		const turn = locateTurn(db, inboundId);
		if (!turn.ok) return turn;
		return sessionTrace(() => turnTrace(db, inboundId, turn, now));
	} finally {
		db.close();
	}
}

function turnTrace(db: Database, inboundId: number, turn: LocatedTurn, now: number): TurnTrace {
	const { originKey, state, startedAt, to } = turn;
	// `uncertain` is live too: its delivery result is unknown (parked, never replayed), so the turn may still be
	// running — like the turn board. A parked steer sharing the turn's op_ref must not freeze this trace as done.
	const turnLive = state === "dispatched" || state === "uncertain";
	// The live poll re-reads this every few seconds: trace from the tail reaching back to the dispatch.
	const tail = readTailJsonlRecordsSince(turn.file, startedAt);
	const main = transcriptOf(turn.file, { from: startedAt, to, live: turnLive }, tail);
	const found = findWorkers(db, originKey, { from: startedAt, to }, now);
	const built = found.workers.map((worker) => workerSpan(worker, startedAt));
	const workers = built.map(({ span }) => span);
	const live = turnLive || workers.some((span) => span.status === "running");
	return defined({
		ok: true,
		inboundId,
		startedAt,
		now,
		live,
		truncated: main.truncated || built.some(({ truncated }) => truncated),
		droppedLines: tail.droppedLines || undefined,
		skippedLanes: found.skippedLanes || undefined,
		root: turnRoot(main, live, state === "failed_notified", workers),
		approvals: readApprovals(db, originKey, { from: startedAt, to }, now),
	});
}
