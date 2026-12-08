import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pidAlive } from "../daemon/lock";
import type { LaneStatus } from "../lanes/status";
import { ompSessionDirFor } from "../omp/session-dir";
import { newestSessionFile } from "../omp/session-heal";
import { readTierConfidence } from "../tasks/docs";
import type { TaskStatus } from "../tasks/ledger";
import { agyModelOf } from "../tasks/worker-tier";
import { hostTimezone } from "../time";
import type { BoardCard } from "./board";
import { readTailJsonlRecordsSince, readTailJsonlRecordsUntil } from "./jsonl";
import { hasSecretsSegment, isAllowedJobCwd, type JobInfo, jobAllowedRoots, readJobFile } from "./snapshot-jobs";
import { columnsOf, readApprovals } from "./trace-approvals";
import { laneActiveInWindow, laneTraceInfo, readTraceLanes } from "./trace-lanes";
import {
	BRIEF_PREVIEW_CHARS,
	lastUserAt,
	maskText,
	oneLineText,
	readBrief,
	readTranscript,
	type Transcript,
} from "./trace-transcript";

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
	/** Only the preview of the brief is known (a remote or agy TASK has no session file; `herdr_prompts` keeps 120 chars). */
	briefPartial?: true;
	/** Set on a TASK's or lane's span (the workers the turn delegated to); absent on tools and in-turn sub-agents. */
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
	source: "task" | "lane";
	tier: string | null;
	tierReason: string | null;
	/** 0..1; a stored value that is not a number in that range reads null. */
	tierConfidence: number | null;
	/** `dispatchHosts` host of a remote lane worker; absent on a local one. */
	host?: string;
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

/**
 * The turn's root span over its transcript's spans and the workers it delegated to.
 */
function turnRoot(main: Transcript, live: boolean, failed: boolean, workers: TraceSpan[] = []): TraceSpan {
	// The session goes on past the turn (memory notes, the next request): a finished turn ends with its last span
	// (or its latest worker's end, when that runs longer).
	const lastEnd = Math.max(0, ...[...main.spans, ...workers].map((span) => span.end ?? span.start));
	return {
		id: "turn",
		name: "턴",
		kind: "agent",
		status: live ? "running" : failed ? "failed" : "done",
		start: 0,
		...(live ? {} : { end: lastEnd }),
		...(main.inputs === undefined ? {} : { inputs: main.inputs }),
		...(main.model === undefined ? {} : { model: main.model }),
		children: workers.length === 0 ? main.spans : [...main.spans, ...workers].sort((a, b) => a.start - b.start),
	};
}

/** A session file or dir that vanished mid-read: `gone` instead of throwing (the caller answers `no_session`); anything else still throws. */
function readOrGone<T>(read: () => T): { value: T } | { gone: true } {
	try {
		return { value: read() };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
		return { gone: true };
	}
}

/**
 * The trace of a worker's session file: its last turn, from the last `user` message to the end. A session with no
 * `user` message has no turn (`no_session`).
 */
export function readSessionTrace(file: string, now: number, live: boolean): TurnTrace {
	// Only the last turn is traced: widen the session's tail window until its last `user` message is covered.
	const tail = readOrGone(() => readTailJsonlRecordsUntil(file, (entries) => lastUserAt(entries) !== undefined));
	if ("gone" in tail) return { ok: false, error: "no_session" };
	const { records, wholeFile, droppedLines } = tail.value;
	const startedAt = lastUserAt(records);
	if (startedAt === undefined) return { ok: false, error: "no_session" };
	const window = { from: startedAt, to: Number.POSITIVE_INFINITY, live, origin: startedAt };
	const mainRead = readOrGone(() => readTranscript(file, window, undefined, records));
	if ("gone" in mainRead) return { ok: false, error: "no_session" };
	const main = mainRead.value;
	// A partial tail cannot tell kept from summarised entries (ids may predate it): no count, not an inflated one.
	if (!wholeFile) for (const span of main.spans) delete span.compactedTools;
	return {
		ok: true,
		startedAt,
		now,
		live,
		truncated: main.truncated,
		...(droppedLines > 0 ? { droppedLines } : {}),
		root: turnRoot(main, live, main.ending === "failed"),
	};
}

/** Trace of the newest omp session file in `cwd`'s session folder (its last turn). */
export function readCwdTrace(
	cwd: string | null | undefined,
	live: boolean,
	where: { userHome: string; sessionsRoot: string; now: number },
): TurnTrace {
	if (cwd === null || cwd === undefined || cwd === "") return { ok: false, error: "no_session" };
	const dir = ompSessionDirFor(cwd, where.userHome, where.sessionsRoot);
	const fileRead = readOrGone(() => (existsSync(dir) ? newestSessionFile(dir) : undefined));
	if ("gone" in fileRead) return { ok: false, error: "no_session" };
	const file = fileRead.value;
	if (file === undefined) return { ok: false, error: "no_session" };
	return readSessionTrace(file, where.now, live);
}

/** A worker card's trace: its omp session folder (by cwd) newest file. Only local omp cards. */
export function readCardTrace(
	card: Pick<BoardCard, "local" | "agent" | "cwd" | "status">,
	where: { userHome: string; sessionsRoot: string; now: number },
): TurnTrace {
	if (!card.local || card.agent !== "omp") return { ok: false, error: "unsupported_card" };
	return readCwdTrace(card.cwd, card.status === "working", where);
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
	const cwd = job.cwd;
	if (cwd === null || cwd === undefined || cwd === "" || hasSecretsSegment(cwd))
		return { ok: false, error: "no_session" };
	if (where.homeDir !== undefined) {
		const roots = jobAllowedRoots(where.homeDir, where.userHome);
		if (!isAllowedJobCwd(cwd, roots)) return { ok: false, error: "no_session" };
	}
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

export interface TraceWhere {
	userHome: string;
	sessionsRoot: string;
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

/** What a worker's status shows: only `working` runs; `review` waits for a verdict, the worker itself is finished; `blocked` waits on the owner and `paused` is the owner's hold — neither is a failure. */
const TASK_SPAN_STATUS: Record<TaskStatus, SpanStatus> = {
	working: "running",
	review: "done",
	done: "done",
	blocked: "blocked",
	cancelled: "failed",
};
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
	model: string | null;
	/** The newest omp session file; absent for agy, remote and session-less workers (a bar only). */
	file: string | undefined;
	/** The bar's end when there is no session to read: absent while it runs. */
	barEnd: number | undefined;
	info: TraceWorker;
	/** What the worker was told: the session's first user message, or a TASK's start preview alone (`partial`). */
	brief: WorkerBrief | undefined;
}

export interface WorkerBrief {
	/** Absent when only the preview is known. */
	text?: string;
	bytes?: number;
	preview: string;
	partial?: true;
}

interface TaskRow {
	task_id: string;
	agent: string;
	host: string | null;
	status: TaskStatus;
	worktree: string;
	created_at: number;
	updated_at: number;
	closed_at: number | null;
	worker_model: string | null;
	tier: string | null;
	tier_reason: string | null;
	tier_confidence: string | null;
}

const sessionOf = (dir: string): string | undefined => (existsSync(dir) ? newestSessionFile(dir) : undefined);

/** TASKs of the origin created or prompted in `[from, to)`, plus lanes whose `meta.parentOrigin` matches. */
function findWorkers(
	db: Database,
	originKey: string,
	window: { from: number; to: number },
	starts: number[],
	now: number,
	where: TraceWhere,
): { workers: Worker[]; skippedLanes: number } {
	const { from, to } = window;
	const workers: Worker[] = [];
	const startPreview = db.query<{ preview: string }, [string, string, number]>(
		"SELECT preview FROM herdr_prompts WHERE origin_key = ? AND agent = ? AND kind = 'start' AND at >= ? ORDER BY at LIMIT 1",
	);
	const prompts = db.query<{ at: number }, [string, string, number]>(
		"SELECT at FROM herdr_prompts WHERE origin_key = ? AND agent = ? AND kind IN ('start','followup') AND at >= ? ORDER BY at",
	);
	const taskColumns = columnsOf(db, "tasks");
	const optional = (column: string): string => (taskColumns.has(column) ? column : `NULL AS ${column}`);
	const tasks = db
		.query<TaskRow, [string]>(
			`SELECT task_id, agent, host, status, worktree, created_at, updated_at, closed_at, worker_model, ${optional("tier")}, ${optional("tier_reason")}, ${optional("tier_confidence")} FROM tasks WHERE origin_key = ?`,
		)
		.all(originKey);
	for (const task of tasks) {
		const calls = prompts.all(originKey, task.agent, from).map((row) => row.at);
		const inWindow = calls.find((at) => at < to);
		const registered = task.created_at >= from && task.created_at < to;
		if (!registered && inWindow === undefined) continue;
		// The next turn that called this worker again ends the window (the turn that dispatched before that call).
		const again = calls.find((at) => at >= to);
		const nextCall = again === undefined ? undefined : starts.findLast((at) => at <= again);
		const status = TASK_SPAN_STATUS[task.status];
		const agy = agyModelOf(task.worker_model) !== undefined;
		const local = task.host === null || task.host === "";
		const file =
			!agy && local ? sessionOf(ompSessionDirFor(task.worktree, where.userHome, where.sessionsRoot)) : undefined;
		const first = file === undefined ? undefined : readBrief(file);
		const preview =
			file === undefined
				? oneLineText(startPreview.get(originKey, task.agent, task.created_at - 60_000)?.preview, BRIEF_PREVIEW_CHARS)
				: undefined;
		const finished = task.status === "review" ? task.updated_at : (task.closed_at ?? task.updated_at);
		workers.push({
			id: task.task_id,
			status,
			start: registered ? task.created_at : (inWindow ?? from),
			windowEnd: nextCall ?? task.closed_at ?? now,
			model: task.worker_model,
			file,
			barEnd: status === "running" ? undefined : finished,
			brief:
				first !== undefined
					? { text: first.text, bytes: first.bytes, preview: first.preview }
					: preview === undefined
						? undefined
						: { preview, partial: true },
			info: {
				source: "task",
				tier: task.tier,
				tierReason: task.tier_reason === null ? null : maskText(task.tier_reason),
				tierConfidence: readTierConfidence(task.tier_confidence),
			},
		});
	}
	const { lanes, skipped: skippedLanes } = readTraceLanes(db, from, to);
	for (const lane of lanes) {
		const { meta, history } = lane;
		if (meta.parentOrigin !== originKey) continue;
		// Most finished lanes have no `closed` event: end the bar (and the window) at the last history event, not now.
		const closed =
			lane.status === "working"
				? undefined
				: (history.findLast((entry) => entry.event === "closed")?.at ?? history.at(-1)?.at);
		const status = LANE_SPAN_STATUS[lane.status];
		const laneFile = sessionOf(lane.session_dir);
		// A lane created before the turn joins only when it worked inside the window, like a TASK prompted here.
		if (lane.created_at < from && !laneActiveInWindow(lane, from, to, laneFile)) continue;
		const laneBrief = laneFile === undefined ? undefined : readBrief(laneFile);
		workers.push({
			id: meta.laneId ?? lane.name,
			status,
			start: lane.created_at,
			windowEnd: closed ?? now,
			model: meta.workerModel ?? null,
			file: laneFile,
			barEnd: status === "running" ? undefined : (closed ?? now),
			brief:
				laneBrief === undefined
					? undefined
					: { text: laneBrief.text, bytes: laneBrief.bytes, preview: laneBrief.preview },
			info: { source: "lane", ...laneTraceInfo(meta) },
		});
	}
	return { workers, skippedLanes };
}

/** A worker's spans start and end on the turn's clock, never before its dispatch (the model call that began earlier). */
function clampSpan(span: TraceSpan): TraceSpan {
	const start = Math.max(0, span.start);
	return {
		...span,
		start,
		...(span.end === undefined ? {} : { end: Math.max(start, span.end) }),
		...(span.children === undefined ? {} : { children: span.children.map(clampSpan) }),
	};
}

/** A worker as a child span of the turn (omp session spans inside its window; agy/remote/session-less = bar only). */
function workerSpan(worker: Worker, turnStart: number): { span: TraceSpan; truncated: boolean } {
	const start = Math.max(worker.start, turnStart);
	const running = worker.status === "running";
	const model = (worker.model ?? undefined) as string | undefined;
	const brief = worker.brief;
	const briefFields: Partial<TraceSpan> =
		brief === undefined
			? {}
			: {
					...(brief.bytes === undefined ? {} : { briefBytes: brief.bytes }),
					briefPreview: brief.preview,
					...(brief.partial === true ? { briefPartial: true as const } : {}),
				};
	if (worker.file === undefined) {
		const end = worker.barEnd === undefined ? undefined : Math.max(start, worker.barEnd) - turnStart;
		return {
			truncated: false,
			span: {
				id: worker.id,
				name: worker.id,
				kind: "subagent",
				status: worker.status,
				start: start - turnStart,
				...(end === undefined ? {} : { end }),
				detail: `${model ?? "모델 미상"} · 단계 기록 없음`,
				...(model === undefined ? {} : { model }),
				worker: worker.info,
				...briefFields,
			},
		};
	}
	const transcript = readTranscript(
		worker.file,
		{ from: start, to: worker.windowEnd, live: running, origin: turnStart },
		{ depth: 0, prefix: `${worker.id}/` },
	);
	const children = transcript.spans.map(clampSpan);
	const shown = model ?? transcript.model;
	const last = Math.max(0, ...children.map((child) => child.end ?? child.start));
	const lastIn = transcript.lastIn === undefined ? (worker.barEnd ?? start) - turnStart : transcript.lastIn - turnStart;
	const end = running ? undefined : Math.max(start - turnStart, lastIn, last);
	return {
		truncated: transcript.truncated,
		span: {
			id: worker.id,
			name: worker.id,
			kind: "subagent",
			status: worker.status,
			start: start - turnStart,
			...(end === undefined ? {} : { end }),
			...(shown === undefined ? {} : { detail: shown, model: shown }),
			children,
			worker: worker.info,
			...briefFields,
		},
	};
}

/** Where inbound row `inboundId`'s turn lives: its session file and window, found on an open read-only handle. */
function locateTurn(
	db: Database,
	inboundId: number,
):
	| { ok: true; originKey: string; state: string; startedAt: number; to: number; starts: number[]; file: string }
	| { ok: false; error: TraceError } {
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
	if (file === undefined || !existsSync(file)) return { ok: false, error: "no_session" };
	return { ok: true, originKey: turn.origin_key, state: turn.state, startedAt, to, starts, file };
}

/**
 * The trace of inbound row `inboundId`: its origin's current session file, from the row's dispatch to the next real
 * turn's dispatch of the same conversation (or now), with the TASKs and lanes that turn delegated to as child spans.
 * A pending row has no trace yet.
 */
export function readTurnTrace(homeDir: string, inboundId: number, now: number, where: TraceWhere): TurnTrace {
	const dbPath = join(homeDir, "jabbu.db");
	if (!existsSync(dbPath)) return { ok: false, error: "no_database" };
	const db = new Database(dbPath, { readonly: true, strict: true });
	try {
		const turn = locateTurn(db, inboundId);
		if (!turn.ok) return turn;
		const { startedAt, to } = turn;
		// `uncertain` is live too: the delivery result is unknown (parked, never replayed), so the turn may still be
		// running — like the turn board, which counts it open. A parked steer sharing the turn's op_ref must not
		// freeze this trace as done while omp may still be working on it.
		const turnLive = turn.state === "dispatched" || turn.state === "uncertain";
		// The live poll re-reads this every few seconds: trace from the tail reaching back to the dispatch.
		const tail = readOrGone(() => readTailJsonlRecordsSince(turn.file, startedAt));
		if ("gone" in tail) return { ok: false, error: "no_session" };
		const { records, wholeFile, droppedLines } = tail.value;
		const window = { from: startedAt, to, live: turnLive, origin: startedAt };
		const mainRead = readOrGone(() => readTranscript(turn.file, window, undefined, records));
		if ("gone" in mainRead) return { ok: false, error: "no_session" };
		const main = mainRead.value;
		// A partial tail cannot tell a kept entry from a summarised one: report no count (see readSessionTrace).
		if (!wholeFile) for (const span of main.spans) delete span.compactedTools;
		const foundRead = readOrGone(() =>
			findWorkers(db, turn.originKey, { from: startedAt, to }, turn.starts, now, where),
		);
		if ("gone" in foundRead) return { ok: false, error: "no_session" };
		const found = foundRead.value;
		const builtRead = readOrGone(() => found.workers.map((worker) => workerSpan(worker, startedAt)));
		if ("gone" in builtRead) return { ok: false, error: "no_session" };
		const built = builtRead.value;
		const workers = built.map((entry) => entry.span);
		const live = turnLive || workers.some((span) => span.status === "running");
		return {
			ok: true,
			inboundId,
			startedAt,
			now,
			live,
			truncated: main.truncated || built.some((entry) => entry.truncated),
			...(droppedLines > 0 ? { droppedLines } : {}),
			...(found.skippedLanes > 0 ? { skippedLanes: found.skippedLanes } : {}),
			root: turnRoot(main, live, turn.state === "failed_notified", workers),
			approvals: readApprovals(db, turn.originKey, { from: startedAt, to }, now),
		};
	} finally {
		db.close();
	}
}

/** What `jabbu-pocket trace-inputs` reads of a turn: the session file and window, and the workers it delegated to. */
export type TurnSource =
	| {
			ok: true;
			file: string;
			from: number;
			to: number;
			workers: Array<{ id: string; start: number; brief: WorkerBrief | undefined }>;
	  }
	| { ok: false; error: TraceError };

export function readTurnSource(homeDir: string, inboundId: number, now: number, where: TraceWhere): TurnSource {
	const dbPath = join(homeDir, "jabbu.db");
	if (!existsSync(dbPath)) return { ok: false, error: "no_database" };
	const db = new Database(dbPath, { readonly: true, strict: true });
	try {
		const turnRead = readOrGone(() => locateTurn(db, inboundId));
		if ("gone" in turnRead) return { ok: false, error: "no_session" };
		const turn = turnRead.value;
		if (!turn.ok) return turn;
		const foundRead = readOrGone(() =>
			findWorkers(db, turn.originKey, { from: turn.startedAt, to: turn.to }, turn.starts, now, where),
		);
		if ("gone" in foundRead) return { ok: false, error: "no_session" };
		const { workers } = foundRead.value;
		return {
			ok: true,
			file: turn.file,
			from: turn.startedAt,
			to: turn.to,
			workers: workers.map((worker) => ({ id: worker.id, start: worker.start, brief: worker.brief })),
		};
	} finally {
		db.close();
	}
}
