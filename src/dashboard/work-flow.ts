/*
 * The flow of each running piece of this install's work, for the dashboard: a lane's stage, the to-do list, the
 * sub-agents, the usual time and the last report. Read-only. The cache holds only what a session file says; what
 * depends on the present (running or done, masking) is worked out on every build.
 */
import type { Database } from "bun:sqlite";
import { closeSync, lstatSync, openSync, readdirSync, type Stats } from "node:fs";
import { join } from "node:path";
import { todoProgress } from "../core/mailbox-types";
import { isUserInput } from "../core/turn-entry";
import type { LaneRisk } from "../lane-meta-deps";
import { DEFAULT_LANE_RISK } from "../lanes/worktree";
import { messageOf, parseSessionLine } from "../omp/session-tail";
import { readFdRange, scanLinesBackward } from "../omp/tail-scan";
import { isRecord } from "../omp/type-guards";
import { laneClaimSamples } from "../store/lane-duration";
import type { LaneLandState, LaneStatus } from "../store/lane-rows";
import { TYPICAL_MIN_SAMPLES } from "../store/turn-duration";
import { ACTIVE_LAND_STATES } from "./peer-work";
import { rows } from "./read-db";
import { scanSessionDir } from "./session-dir-scan";
import { sessionFileOf } from "./session-model";
import { oneLineText, subEndingAfter, type Transcript } from "./trace-transcript";

type FlowStage = "work" | "check" | "land";
type FlowSubState = "running" | "done" | "aborted";
type FlowTodoStatus = "completed" | "in_progress" | "pending" | "blocked";
interface FlowSub {
	name: string;
	state: FlowSubState;
	ms: number;
}
interface FlowTodo {
	done: number;
	total: number;
	items: Array<{ text: string; status: FlowTodoStatus }>;
}

export interface WorkFlow {
	originKey: string;
	threadRef?: string;
	startedAt: string;
	pausedAt?: string;
	/** A dispatched turn is open. */
	live: boolean;
	/** Lanes only; absent for a conversation. */
	stage?: FlowStage;
	note?: string;
	usual?: { p20Ms: number; p80Ms: number; count: number };
	todo?: FlowTodo;
	subs: FlowSub[];
	subsTotal: number;
	subsRunning: number;
	report?: { text: string; at: string; asksOwner: boolean };
}

const FLOW_LIMIT = 12;
const SUB_LIMIT = 6;
const MAIN_TAIL_BYTES = 4 * 1024 * 1024;
const SUB_TAIL_BYTES = 1024 * 1024;
/** Enough for the session header, whose time is the file's start. */
const HEAD_BYTES = 4 * 1024;
/** Session bytes read per build; cached facts cost nothing. */
const BUILD_BYTES = 32 * 1024 * 1024;
const CACHE_ENTRIES = 2_000;
const TODO_CHARS = 80;
const NAME_CHARS = 60;
const REPORT_CHARS = 300;

/** A task of the last `todo` result, as the file holds it. */
interface RawTodo {
	done: number;
	total: number;
	items: FlowTodo["items"];
}
interface SubFacts {
	first?: number | undefined;
	/** Time of the last chat message; absent in a file without one. */
	lastAt?: number | undefined;
	ending?: Transcript["ending"];
}
/** Bytes left for this build. */
interface Meter {
	left: number;
}

const firstTimestamp = (text: string): number => Date.parse(/"timestamp":"([^"]*)"/.exec(text)?.[1] ?? "");

/** A regular, single-link file or nothing: links, hardlinks and special files are never opened. */
function plainFile(file: string): Stats | undefined {
	const stat = lstatSync(file, { throwIfNoEntry: false });
	return stat?.isFile() && stat.nlink === 1 ? stat : undefined;
}

function rawTodo(message: Record<string, unknown>): RawTodo | undefined {
	const progress = todoProgress(message);
	if (progress === undefined) return undefined;
	// `todoProgress` accepted the shape: `details.phases[].tasks[]` are objects with a status.
	const { phases } = message.details as { phases: Array<{ tasks: Array<{ content?: unknown; status: unknown }> }> };
	const items = phases
		.flatMap((phase) => phase.tasks)
		.filter((task) => task.status !== "abandoned" && typeof task.content === "string")
		.map((task) => ({
			text: task.content as string,
			status: (task.status === "completed" || task.status === "in_progress" || task.status === "blocked"
				? task.status
				: "pending") as FlowTodoStatus,
		}));
	return { done: progress.done, total: progress.total, items };
}

interface LaneFlowRow {
	origin_key: string;
	thread_ref: string;
	session_dir: string;
	session_file: string | null;
	status: LaneStatus;
	history: string;
	meta: string;
	created_at: number;
}
interface TurnRow {
	origin_key: string;
	since: number;
	thread_ref: string | null;
	session_dir: string | null;
	session_file: string | null;
}
interface LaneFacts {
	pausedFrom?: LaneStatus;
	pausedAt?: number;
	risk?: LaneRisk;
	land?: { state?: LaneLandState; requestedBy?: string };
}

interface Stage {
	stage: FlowStage;
	note?: string;
}

function workStage(status: Exclude<LaneStatus, "paused">, meta: LaneFacts): Stage {
	switch (status) {
		case "working":
			return { stage: "work" };
		case "not-done":
			return { stage: "work", note: "고칠 것 있음" };
		case "done-claimed":
			return { stage: "check" };
		case "closed": {
			// The query lets only the active land states through.
			const state = meta.land?.state as Exclude<LaneLandState, "landed" | "discarded">;
			switch (state) {
				case "pending":
					return { stage: "land", note: meta.land?.requestedBy === undefined ? "머지 기다림" : "반영 중" };
				case "pr-open":
					return { stage: "land", note: "PR 검사·머지 기다림" };
				case "blocked":
					return { stage: "land", note: "머지 확인 필요" };
				case "merged-not-pushed":
					return { stage: "land", note: "확인 필요" };
				default:
					return state satisfies never;
			}
		}
		default:
			return status satisfies never;
	}
}

function laneStage(status: LaneStatus, meta: LaneFacts): Stage {
	if (status !== "paused") return workStage(status, meta);
	const from = meta.pausedFrom;
	return { stage: from === "done-claimed" ? "check" : "work", note: "멈춰 둠" };
}

/** Flow order: lanes with an open turn, then by how far the lane is, then conversations. */
function rank(lane: LaneFlowRow | undefined, live: boolean): number {
	if (lane === undefined) return 5;
	if (live) return 0;
	const order: Record<LaneStatus, number> = {
		working: 1,
		"not-done": 1,
		"done-claimed": 2,
		closed: 3,
		paused: 4,
	};
	return order[lane.status];
}

interface Candidate {
	originKey: string;
	startedAt: number;
	live: boolean;
	lane?: LaneFlowRow;
	turn?: TurnRow;
}

function candidates(db: Database): Candidate[] {
	const open = new Map(
		rows<TurnRow>(
			db,
			// With a single MIN(), SQLite takes `thread_ref` from that earliest row.
			`SELECT t.origin_key, t.since, t.thread_ref, o.session_dir, o.session_file FROM
			(SELECT origin_key, thread_ref, MIN(dispatched_at) AS since FROM inbound
			 WHERE state IN ('sending','dispatched') AND dispatched_at IS NOT NULL GROUP BY origin_key) AS t
			LEFT JOIN origins o ON o.origin_key = t.origin_key`,
		).map((turn) => [turn.origin_key, turn]),
	);
	const out: Candidate[] = rows<LaneFlowRow>(
		db,
		`SELECT l.origin_key, l.thread_ref, COALESCE(o.session_dir, l.session_dir) AS session_dir, o.session_file,
		l.status, l.history, l.meta, l.created_at
		FROM lanes l LEFT JOIN origins o ON o.origin_key = l.origin_key
		WHERE l.status != 'closed'
		   OR (json_valid(l.meta) AND json_extract(l.meta, '$.land.state') IN (${ACTIVE_LAND_STATES}))`,
	).map((lane) => {
		const live = open.delete(lane.origin_key);
		return { originKey: lane.origin_key, startedAt: lane.created_at, live, lane };
	});
	for (const turn of open.values()) {
		out.push({ originKey: turn.origin_key, startedAt: turn.since, live: true, turn });
	}
	return out.sort((a, b) => rank(a.lane, a.live) - rank(b.lane, b.live) || b.startedAt - a.startedAt);
}

function lastReport(history: string, iso: (ms: number) => string): WorkFlow["report"] {
	let entries: unknown;
	try {
		entries = JSON.parse(history);
	} catch {
		return undefined;
	}
	if (!Array.isArray(entries)) return undefined;
	const entry = entries.findLast(
		(item): item is { at: number; event: string; detail: string } =>
			isRecord(item) &&
			(item.event === "progress" || item.event === "needs_owner") &&
			typeof item.at === "number" &&
			typeof item.detail === "string",
	);
	const text = oneLineText(entry?.detail, REPORT_CHARS);
	if (entry === undefined || text === undefined) return undefined;
	return { text, at: iso(entry.at), asksOwner: entry.event === "needs_owner" };
}

function usualOf(samplesMs: readonly number[] | undefined): WorkFlow["usual"] {
	if (samplesMs === undefined || samplesMs.length < TYPICAL_MIN_SAMPLES) return undefined;
	const sorted = [...samplesMs].sort((a, b) => a - b);
	const at = (p: number): number => sorted[Math.ceil(p * sorted.length) - 1] as number;
	return { p20Ms: at(0.2), p80Ms: at(0.8), count: sorted.length };
}

export interface FlowResult {
	items: WorkFlow[];
	flowsTotal: number;
	/** The running work past the limit, so the screen does not count it a second time. */
	cut: Array<{ originKey: string; threadRef?: string }>;
}

export interface FlowInput {
	db: Database;
	now: number;
	iso: (ms: number) => string;
}

/**
 * A builder of the flows that reads a session file again only when its (path, inode, size, mtime) changed. `read`
 * reads every session byte (tests count it). A piece of work that fails to read is left out of the result.
 */
export function createFlowReader(read: typeof readFdRange = readFdRange): (input: FlowInput) => FlowResult {
	const cache = new Map<string, { ino: number; size: number; mtimeMs: number; floor: number; value: unknown }>();

	const metered =
		(meter: Meter): typeof readFdRange =>
		(fd, from, to) => {
			const bytes = read(fd, from, to);
			meter.left -= bytes.length;
			return bytes;
		};

	/** `load` says `keep: false` when the byte budget cut it short of what it looks for. */
	function cached<T>(key: string, stat: Stats, floor: number, load: () => { value: T; keep: boolean }): T {
		const hit = cache.get(key);
		if (
			hit !== undefined &&
			hit.ino === stat.ino &&
			hit.size === stat.size &&
			hit.mtimeMs === stat.mtimeMs &&
			hit.floor === floor
		) {
			return hit.value as T;
		}
		const { value, keep } = load();
		if (keep) {
			if (hit === undefined && cache.size >= CACHE_ENTRIES) cache.clear();
			cache.set(key, { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, floor, value });
		}
		return value;
	}

	/** The last `todo` result of the main session, looking no further back than lines written at `floor`. */
	function mainTodo(file: string, stat: Stats, floor: number, meter: Meter): RawTodo | undefined {
		return cached(`main:${file}`, stat, floor, () => {
			const cap = Math.max(0, Math.min(MAIN_TAIL_BYTES, meter.left));
			let value: RawTodo | undefined;
			let reachedFloor = false;
			scanLinesBackward(
				file,
				(line) => {
					if (floor > 0 && firstTimestamp(line) < floor) {
						reachedFloor = true;
						return false;
					}
					if (!line.includes('"toolName":"todo"')) return true;
					const message = messageOf(parseSessionLine(line));
					if (message?.role !== "toolResult" || message.toolName !== "todo" || message.isError === true) return true;
					value = rawTodo(message);
					return value === undefined;
				},
				cap,
				metered(meter),
			);
			return { value, keep: value !== undefined || reachedFloor || cap === MAIN_TAIL_BYTES || stat.size <= cap };
		});
	}

	function subFacts(file: string, stat: Stats, meter: Meter): SubFacts {
		return cached(`sub:${file}`, stat, 0, () => {
			const cap = Math.max(0, Math.min(SUB_TAIL_BYTES, meter.left));
			const value: SubFacts = {};
			const newestFirst: Record<string, unknown>[] = [];
			let answered = false;
			scanLinesBackward(
				file,
				(line) => {
					const entry = parseSessionLine(line);
					if (entry === undefined) return true;
					const role = messageOf(entry)?.role;
					if (role !== "user" && role !== "assistant" && role !== "toolResult" && !isUserInput(entry)) return true;
					const at = Date.parse(typeof entry.timestamp === "string" ? entry.timestamp : "");
					if (!Number.isNaN(at)) value.lastAt ??= at;
					newestFirst.push(entry);
					answered = role === "assistant";
					return !answered;
				},
				cap,
				metered(meter),
			);
			value.ending = newestFirst.reverse().reduce<Transcript["ending"]>(subEndingAfter, undefined);
			let keep = answered || cap === SUB_TAIL_BYTES || stat.size <= cap;
			if (value.lastAt !== undefined) {
				const length = Math.max(0, Math.min(HEAD_BYTES, meter.left, stat.size));
				const fd = openSync(file, "r");
				try {
					const first = firstTimestamp(metered(meter)(fd, 0, length).toString("utf8"));
					if (!Number.isNaN(first)) value.first = first;
				} finally {
					closeSync(fd);
				}
				keep &&= value.first !== undefined || length === Math.min(HEAD_BYTES, stat.size);
			}
			return { value, keep };
		});
	}

	/** The direct sub-agents of a session (`<stem>/<name>.jsonl`) that wrote a chat message at or after `floor`. */
	function subsOf(
		file: string,
		floor: number,
		live: boolean,
		now: number,
		meter: Meter,
	): Pick<WorkFlow, "subs" | "subsTotal" | "subsRunning"> {
		const dir = file.replace(/\.jsonl$/, "");
		const found: Array<FlowSub & { lastAt: number }> = [];
		if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
			for (const entry of readdirSync(dir).sort()) {
				if (!entry.endsWith(".jsonl")) continue;
				const path = join(dir, entry);
				const stat = plainFile(path);
				if (stat === undefined) continue;
				const { first, lastAt, ending } = subFacts(path, stat, meter);
				if (lastAt === undefined || lastAt < floor) continue;
				const state: FlowSubState = ending === "failed" ? "aborted" : ending === "stop" || !live ? "done" : "running";
				const end = state === "running" ? now : lastAt;
				found.push({
					name: oneLineText(entry.slice(0, -".jsonl".length), NAME_CHARS) ?? "",
					state,
					ms: Math.max(0, end - (first ?? lastAt)),
					lastAt,
				});
			}
		}
		found.sort((a, b) => Number(b.state === "running") - Number(a.state === "running") || b.lastAt - a.lastAt);
		return {
			subs: found.slice(0, SUB_LIMIT).map(({ name, state, ms }) => ({ name, state, ms })),
			subsTotal: found.length,
			subsRunning: found.filter((item) => item.state === "running").length,
		};
	}

	/** What the session file adds to a flow; nothing for a worker without one (agy, a missing file). */
	function session(
		origin: { sessionDir: string; sessionFile: string | null },
		floor: number,
		live: boolean,
		now: number,
		meter: Meter,
	): Pick<WorkFlow, "todo" | "subs" | "subsTotal" | "subsRunning"> {
		const none = { subs: [], subsTotal: 0, subsRunning: 0 };
		const scanned = scanSessionDir(origin.sessionDir);
		if (scanned.agy) return none;
		const file = sessionFileOf(origin, scanned);
		const stat = file === undefined ? undefined : plainFile(file);
		if (file === undefined || stat === undefined) return none;
		const todo = mainTodo(file, stat, floor, meter);
		return {
			...(todo === undefined || todo.total === 0
				? {}
				: {
						todo: {
							done: todo.done,
							total: todo.total,
							items: todo.items.map((item) => ({
								text: oneLineText(item.text, TODO_CHARS) ?? "",
								status: item.status,
							})),
						},
					}),
			...subsOf(file, floor, live, now, meter),
		};
	}

	return ({ db, now, iso }) => {
		const all = candidates(db);
		const meter: Meter = { left: BUILD_BYTES };
		let samples: Map<LaneRisk, number[]> | undefined;
		const items: WorkFlow[] = [];
		let failed = 0;
		for (const { originKey, startedAt, live, lane, turn } of all.slice(0, FLOW_LIMIT)) {
			try {
				const base = { originKey, startedAt: iso(startedAt), live };
				if (lane === undefined) {
					const sessionDir = turn?.session_dir;
					items.push({
						...base,
						...(turn?.thread_ref ? { threadRef: turn.thread_ref } : {}),
						...(sessionDir
							? session({ sessionDir, sessionFile: turn?.session_file ?? null }, startedAt, live, now, meter)
							: { subs: [], subsTotal: 0, subsRunning: 0 }),
					});
					continue;
				}
				const meta = JSON.parse(lane.meta) as LaneFacts;
				const stage = laneStage(lane.status, meta);
				let usual: WorkFlow["usual"];
				if (stage.stage === "work") {
					samples ??= laneClaimSamples(db, now, DEFAULT_LANE_RISK);
					usual = usualOf(samples.get(meta.risk ?? DEFAULT_LANE_RISK));
				}
				const report = lastReport(lane.history, iso);
				items.push({
					...base,
					threadRef: lane.thread_ref,
					...(lane.status === "paused" && meta.pausedAt !== undefined ? { pausedAt: iso(meta.pausedAt) } : {}),
					...stage,
					...(usual === undefined ? {} : { usual }),
					...(report === undefined ? {} : { report }),
					...session({ sessionDir: lane.session_dir, sessionFile: lane.session_file }, 0, live, now, meter),
				});
			} catch {
				// One unreadable piece of work drops only its own flow.
				failed += 1;
			}
		}
		const cut = all.slice(FLOW_LIMIT).map(({ originKey, lane, turn }) => {
			const threadRef = lane?.thread_ref ?? turn?.thread_ref;
			return { originKey, ...(threadRef ? { threadRef } : {}) };
		});
		return { items, flowsTotal: all.length - failed, cut };
	};
}
