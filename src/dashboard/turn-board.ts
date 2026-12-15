import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AUTO_FOLLOWUP_PREFIX } from "../core/mailbox-types";
import { TOP_LEVEL_TS } from "../core/normalize";
import { MONITOR_ORIGIN_PREFIX } from "../core/origin-prefixes";
import { previewMemo } from "../core/preview-line";
import { COMMAND_TEXT, parseCommand } from "../core/types";
import { discordSentAt } from "../discord/backfill";
import { INBOUND_STARVATION_MS } from "../ops/gates";
import type { ContextLoad } from "./context-load";
import { readLaneTitleMap } from "./peer-work";
import type { PeerInstall } from "./peers";
import { readDb } from "./read-db";
import { cleanError } from "./section-cache";
import type { SessionModel } from "./session-model";

const TURN_LIMIT = 200;
/** A thread with no open turn stays on the board this long after its last activity. */
const THREAD_WINDOW_MS = 24 * 3_600_000;
const THREAD_LIMIT = 200;
const THREAD_RECENT = 20;

const TURN_COLUMNS = `inbound_id, platform_message_id, origin_key, text_ref, thread_ref, created_at, dispatched_at,
	last_event_at, CASE state WHEN 'sending' THEN 'dispatched' ELSE state END AS state`;

export interface TurnInfo {
	inboundId: number;
	originKey: string;
	threadRef: string | null;
	state: string;
	createdAt: string;
	ageMs: number;
	/** Dispatched turns: time since the last event, else since dispatch (`inbound_starved`'s measure); null for pending. */
	silentMs: number | null;
	/**
	 * `inbound_starved`'s rule for this turn: dispatched, silent past {@link INBOUND_STARVATION_MS}, and its origin is
	 * not waiting on a live approval card (pending, `expires_at` not passed).
	 */
	stalled: boolean;
	kind: TurnKind;
	/** The request in one masked line of at most `PREVIEW_CHARS` chars; null for monitor turns. */
	preview: string | null;
	/** Why a pending row waits; null once dispatched. */
	waitReason: TurnWaitReason | null;
	/** A dispatched turn a restart drain is waiting for. */
	blocksRestart: boolean;
	/** Posted at the top level of its conversation (thread ref `<channel>:-`), not inside a thread. */
	topLevel: boolean;
	/** Typed as a slash command (`slash:` platform message id). */
	slash: boolean;
	/** Peer install name (`dashboard.peerHomes`); absent for the dashboard's own turns. */
	install?: string;
}

export type TurnKind = "message" | "command" | "auto" | "monitor";
export type TurnWaitReason = "restart" | "frozen" | "followup" | "behind" | "queued";

/** A thread's turn-board column: someone should look · a turn is open · every turn has ended. */
type ThreadColumn = "attention" | "working" | "done";

/** One turn of a thread as its detail lists it. */
interface ThreadTurn {
	inboundId: number;
	state: string;
	createdAt: string;
	/** The request in one masked line of at most `PREVIEW_CHARS` chars; null for monitor turns. */
	preview: string | null;
}

/**
 * One conversation of the turn board (origin = chat thread = omp session): open turns or activity in the last
 * {@link THREAD_WINDOW_MS}. Of message bodies only masked one-line previews are here.
 */
export interface ThreadInfo {
	originKey: string;
	threadRef: string | null;
	/** The last turn's kind. */
	kind: TurnKind;
	/** The thread's first turn as one masked line; a monitor's name for monitor threads. */
	title: string;
	/** attention: an open turn is stalled, or none is open and the last failed (not on a closed lane) · working: a turn is open · done. */
	column: ThreadColumn;
	latest: ThreadTurn & Pick<TurnInfo, "ageMs" | "silentMs" | "stalled" | "waitReason">;
	/** Turns open or active within {@link THREAD_WINDOW_MS}. */
	turnCount: number;
	/** pending + dispatched turns. */
	openCount: number;
	/**
	 * omp runs behind the dispatched turns: messages steered into a running turn share its `op_ref`, so three rows
	 * can be one run.
	 */
	runCount: number;
	/** Open turns still pending (not handed to omp yet). */
	pendingCount: number;
	/** Open turns {@link TurnInfo.stalled} marks. */
	stalledCount: number;
	/** Last activity: the newest `COALESCE(last_event_at, dispatched_at, created_at)` of its turns. */
	updatedAt: string;
	/** Newest first, at most {@link THREAD_RECENT}. */
	recent: ThreadTurn[];
	/** Active running job names (`ok` or `stale`) whose `thread` matches `threadRef`, newest `updatedAt` first. */
	jobs?: string[];
	/** The model and thinking its omp session runs with ({@link SessionModel}); absent when unknown (no chip). */
	model?: SessionModel;
	/** Its session's context use ({@link ContextLoad}); absent when unknown (no bar). */
	context?: ContextLoad;
	/** Peer install name (`dashboard.peerHomes`); absent for the dashboard's own threads. */
	install?: string;
}

export interface PeerTurnError {
	install: string;
	error: string;
}

interface TurnSql {
	inbound_id: number;
	platform_message_id: string;
	origin_key: string;
	text_ref: string;
	thread_ref: string | null;
	state: string;
	created_at: number;
	dispatched_at: number | null;
	last_event_at: number | null;
}

export interface ActiveJobRef {
	name: string;
	state: string | null;
	health: string;
	thread?: string;
	updatedAt: string;
}

export interface TurnsSectionDeps {
	now: number;
	iso: (ms: number) => string;
	draining: boolean;
	frozen: boolean;
	activeJobs: ActiveJobRef[];
	peers?: PeerInstall[];
	sessionModel: (origin: {
		sessionDir: string;
		sessionFile: string | null;
		model: string | null;
		thinking: string | null;
	}) => SessionModel | undefined;
}

/** Rows of a read-only query; a database that predates the table simply has none. */
export function rows<T>(db: Database, sql: string, ...params: Array<string | number>): T[] {
	try {
		return db.query(sql).all(...params) as T[];
	} catch (error) {
		if (error instanceof Error && /no such table/.test(error.message)) return [];
		throw error;
	}
}

function readInstallTurns(
	handle: Database,
	opts: Omit<TurnsSectionDeps, "peers"> & { install?: string },
): { items: TurnInfo[]; threads: ThreadInfo[] } {
	const { now, iso, draining, frozen, activeJobs, sessionModel, install } = opts;
	const isPeer = install !== undefined;
	// `sending` (the write-ahead before a prompt or steer) counts as running: TURN_COLUMNS reads it as `dispatched`.
	const openStates = "('pending','sending','dispatched','uncertain')";
	const open = rows<TurnSql>(
		handle,
		`SELECT ${TURN_COLUMNS} FROM inbound WHERE state IN ${openStates} ORDER BY created_at, inbound_id LIMIT ?`,
		TURN_LIMIT,
	);
	// Origins waiting on a live approval card, as `inbound_starved` counts them.
	const approvalColumns = new Set(
		rows<{ name: string }>(handle, "PRAGMA table_info(approvals)").map((column) => column.name),
	);
	const waitingOnOwner = new Set(
		approvalColumns.has("origin_key")
			? rows<{ origin_key: string }>(
					handle,
					`SELECT DISTINCT origin_key FROM approvals WHERE status = 'pending' AND origin_key IS NOT NULL${
						approvalColumns.has("expires_at") ? " AND expires_at > ?" : ""
					}`,
					...(approvalColumns.has("expires_at") ? [now] : []),
				).map((r) => r.origin_key)
			: [],
	);
	// A done-claimed lane's open turn waits on the core's verdict (checks, or an integrity card stored without origin).
	const lanes = rows<{ origin_key: string; status: string }>(handle, "SELECT origin_key, status FROM lanes");
	const laneStatus = new Map(lanes.map((l) => [l.origin_key, l.status]));
	for (const l of lanes) if (l.status === "done-claimed") waitingOnOwner.add(l.origin_key);
	const running = new Set(open.filter((r) => r.state === "dispatched").map((r) => r.origin_key));
	const previewOf = previewMemo(); // one request is shown by several queries of a build
	const previewCache = new Map<string, string>(); // command and repeated request texts share one preview lookup
	const previewText = (text: string): string => {
		const hit = previewCache.get(text);
		if (hit !== undefined) return hit;
		const line = previewOf(text);
		previewCache.set(text, line);
		return line;
	};
	const turnCache = new Map<number, TurnInfo>(); // open, recent and first rows overlap; build each turn once
	const turnOf = (r: TurnSql): TurnInfo => {
		const cached = turnCache.get(r.inbound_id);
		if (cached !== undefined) return cached;
		const slash = r.platform_message_id.startsWith("slash:");
		// Every command word starts with `/` or `!`: skip parseCommand's word scan and 19-kind loop for plain requests.
		const head = r.text_ref.trimStart();
		const command = head.startsWith("/") || head.startsWith("!") ? parseCommand(r.text_ref) : undefined;
		const kind: TurnKind = r.origin_key.startsWith(MONITOR_ORIGIN_PREFIX)
			? "monitor"
			: command !== undefined || slash
				? "command"
				: head.startsWith(AUTO_FOLLOWUP_PREFIX)
					? "auto"
					: "message";
		const request =
			command === undefined
				? r.text_ref
				: `${COMMAND_TEXT[command.kind]}${command.arg === "" ? "" : ` ${command.arg}`}`;
		let waitReason: TurnWaitReason | null = null;
		if (r.state === "pending") {
			if (!isPeer && draining) waitReason = "restart";
			else if (!isPeer && frozen) waitReason = "frozen";
			else if (command?.kind === "followup") waitReason = "followup";
			else if (running.has(r.origin_key)) waitReason = "behind";
			else waitReason = "queued";
		}
		const lastSign = r.state === "dispatched" ? (r.last_event_at ?? r.dispatched_at) : null;
		const silentMs = lastSign === null ? null : now - lastSign;
		const sentAt = discordSentAt(r.platform_message_id) ?? r.created_at;
		const turn: TurnInfo = {
			inboundId: r.inbound_id,
			originKey: r.origin_key,
			threadRef: r.thread_ref,
			state: r.state,
			createdAt: iso(sentAt),
			ageMs: now - sentAt,
			silentMs,
			stalled:
				r.dispatched_at !== null &&
				silentMs !== null &&
				silentMs > INBOUND_STARVATION_MS &&
				!waitingOnOwner.has(r.origin_key),
			kind,
			preview: kind === "monitor" ? null : previewText(request),
			waitReason,
			blocksRestart: !isPeer && draining && r.state === "dispatched",
			topLevel: r.thread_ref?.endsWith(`:${TOP_LEVEL_TS}`) === true,
			slash,
			...(install === undefined ? {} : { install }),
		};
		turnCache.set(r.inbound_id, turn);
		return turn;
	};
	const brief = (turn: TurnInfo): ThreadTurn => ({
		inboundId: turn.inboundId,
		state: turn.state,
		createdAt: turn.createdAt,
		preview: turn.preview,
	});
	const since = now - THREAD_WINDOW_MS;
	const ACTIVE = "COALESCE(last_event_at, dispatched_at, created_at)";
	const activeThreads = [...new Set(activeJobs.map((job) => job.thread as string))];
	const jobSelect =
		activeThreads.length === 0
			? "0 AS has_job"
			: `MAX(CASE WHEN thread_ref IN (${activeThreads.map(() => "?").join(",")}) THEN 1 ELSE 0 END) AS has_job`;
	const having = "open > 0 OR active >= ? OR has_job > 0";
	const threadRows = rows<{
		origin_key: string;
		active: number;
		open: number;
		turn_count: number;
		pending_count: number;
		stalled_count: number;
		uncertain_count: number;
	}>(
		handle,
		`SELECT origin_key, MAX(${ACTIVE}) AS active, SUM(CASE WHEN state IN ${openStates} THEN 1 ELSE 0 END) AS open, ${jobSelect},
			SUM(CASE WHEN state IN ${openStates} OR ${ACTIVE} >= ? THEN 1 ELSE 0 END) AS turn_count,
			SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END) AS pending_count,
			SUM(CASE WHEN state IN ('sending', 'dispatched') AND dispatched_at IS NOT NULL
				AND ? - COALESCE(last_event_at, dispatched_at) > ? THEN 1 ELSE 0 END) AS stalled_count,
			SUM(CASE WHEN state = 'uncertain' THEN 1 ELSE 0 END) AS uncertain_count
			FROM inbound GROUP BY origin_key HAVING ${having} ORDER BY (open > 0 OR has_job > 0) DESC, active DESC LIMIT ?`,
		...activeThreads,
		since,
		now,
		INBOUND_STARVATION_MS,
		since,
		isPeer ? 40 : THREAD_LIMIT,
	);
	if (threadRows.length === 0) return { items: open.map(turnOf), threads: [] };
	const monitorNames = new Map(
		rows<{ id: string; name: string }>(handle, "SELECT id, name FROM monitors").map((m) => [m.id, m.name]),
	);
	const laneTitles = readLaneTitleMap(handle);
	const threadKeys = threadRows.map((t) => t.origin_key);
	const placeholders = threadKeys.map(() => "?").join(",");
	const runs = new Map(
		rows<{ origin_key: string; run_count: number }>(
			handle,
			`SELECT origin_key, COUNT(DISTINCT COALESCE(op_ref, 'row:' || inbound_id)) AS run_count
				FROM inbound WHERE origin_key IN (${placeholders}) AND state = 'dispatched' GROUP BY origin_key`,
			...threadKeys,
		).map((r) => [r.origin_key, r.run_count]),
	);
	// One index-limited lookup per key: a window over all rows of the keys would read every row of a thread with
	// thousands of turns, while the index stops after 20 (or 1) rows per key.
	const keyRows = rows<{ origin_key: string; recent_ids: string | null; first_id: number | null }>(
		handle,
		`SELECT k.value AS origin_key,
			(SELECT json_group_array(id) FROM (
				SELECT inbound_id AS id FROM inbound WHERE origin_key = k.value
				ORDER BY created_at DESC, inbound_id DESC LIMIT ?
			)) AS recent_ids,
			(SELECT inbound_id FROM inbound WHERE origin_key = k.value
				ORDER BY created_at ASC, inbound_id ASC LIMIT 1) AS first_id
			FROM json_each(?) k`,
		THREAD_RECENT,
		JSON.stringify(threadKeys),
	);
	const recentIdsByKey = new Map<string, number[]>();
	const firstIdByKey = new Map<string, number>();
	const wantedIds = new Set<number>();
	for (const row of keyRows) {
		const ids = row.recent_ids === null ? [] : (JSON.parse(row.recent_ids) as number[]);
		recentIdsByKey.set(row.origin_key, ids);
		for (const id of ids) wantedIds.add(id);
		if (row.first_id !== null) {
			firstIdByKey.set(row.origin_key, row.first_id);
			wantedIds.add(row.first_id);
		}
	}
	const turnsById = new Map<number, TurnSql>();
	const ids = [...wantedIds];
	if (ids.length > 0) {
		for (const turn of rows<TurnSql>(
			handle,
			`SELECT ${TURN_COLUMNS} FROM inbound WHERE inbound_id IN (${ids.map(() => "?").join(",")})`,
			...ids,
		)) {
			turnsById.set(turn.inbound_id, turn);
		}
	}
	const originsByKey = new Map<string, Parameters<typeof sessionModel>[0]>();
	try {
		for (const origin of rows<Parameters<typeof sessionModel>[0] & { origin_key: string }>(
			handle,
			`SELECT origin_key, session_dir AS sessionDir, session_file AS sessionFile, model, thinking FROM origins
				WHERE origin_key IN (${placeholders})`,
			...threadKeys,
		)) {
			if (!originsByKey.has(origin.origin_key)) originsByKey.set(origin.origin_key, origin);
		}
	} catch {
		// catch-ok: an older ledger has no origins.model/session_file columns; those threads show no model chip.
	}
	const modelOf = (key: string): SessionModel | undefined => {
		const origin = originsByKey.get(key);
		if (origin === undefined) return undefined;
		try {
			return sessionModel(origin);
		} catch {
			// catch-ok: one thread's unreadable session model must not drop the board.
			return undefined;
		}
	};
	const threads = threadRows.flatMap((thread): ThreadInfo[] => {
		const key = thread.origin_key;
		const recent = (recentIdsByKey.get(key) ?? [])
			.map((id) => turnsById.get(id))
			.filter((row): row is TurnSql => row !== undefined)
			.sort((a, b) => b.created_at - a.created_at || b.inbound_id - a.inbound_id)
			.map(turnOf);
		const firstId = firstIdByKey.get(key);
		const firstRow = firstId === undefined ? undefined : turnsById.get(firstId);
		const first = firstRow === undefined ? undefined : turnOf(firstRow);
		const latest = recent[0];
		if (latest === undefined || first === undefined) return [];
		const openCount = thread.open;
		const pendingCount = thread.pending_count;
		const stalledCount = waitingOnOwner.has(key) ? 0 : thread.stalled_count;
		const hasUncertain = thread.uncertain_count > 0;
		const threadRef = latest.threadRef ?? first.threadRef;
		const threadJobs =
			threadRef === null ? [] : activeJobs.filter((job) => job.thread === threadRef).map((job) => job.name);
		const column: ThreadColumn =
			stalledCount > 0 ||
			hasUncertain ||
			(openCount === 0 && latest.state === "failed_notified" && laneStatus.get(key) !== "closed")
				? "attention"
				: openCount > 0 || threadJobs.length > 0
					? "working"
					: "done";
		const monitor = key.startsWith(MONITOR_ORIGIN_PREFIX)
			? (monitorNames.get(key.slice(MONITOR_ORIGIN_PREFIX.length)) ?? key)
			: undefined;
		const model = modelOf(key);
		return [
			{
				originKey: install === undefined ? key : `${install}:${key}`,
				threadRef,
				kind: latest.kind,
				title: `${install === undefined ? "" : `${install} · `}${monitor ?? laneTitles.get(key) ?? first.preview ?? key}`,
				column,
				latest: {
					...brief(latest),
					ageMs: latest.ageMs,
					silentMs: latest.silentMs,
					stalled: latest.stalled,
					waitReason: latest.waitReason,
				},
				turnCount: thread.turn_count,
				openCount,
				runCount: runs.get(key) ?? 0,
				pendingCount,
				stalledCount,
				updatedAt: iso(thread.active),
				recent: recent.map(brief),
				...(threadJobs.length === 0 ? {} : { jobs: threadJobs }),
				...(model === undefined ? {} : { model }),
				...(install === undefined ? {} : { install }),
			},
		];
	});
	return { items: open.map(turnOf), threads };
}

/** Own open turns and recent threads, plus each peer install's open (`pending`/`dispatched`) turns read-only. */
export function buildTurnsSection(
	handle: Database,
	opts: TurnsSectionDeps,
): { items: TurnInfo[]; threads: ThreadInfo[]; peerErrors?: PeerTurnError[] } {
	const own = readInstallTurns(handle, opts);
	const items = [...own.items];
	const threads = [...own.threads];
	const peerErrors: PeerTurnError[] = [];
	for (const peer of opts.peers ?? []) {
		// A remote peer's jabbu.db is not on this host's filesystem; its turns arrive through the ssh peer view.
		if (peer.ssh !== undefined) continue;
		const peerDbPath = join(peer.home, "jabbu.db");
		if (!existsSync(peerDbPath)) {
			peerErrors.push({ install: peer.name, error: "jabbu.db가 없음" });
			continue;
		}
		try {
			const peerTurns = readInstallTurns(readDb(peerDbPath), {
				...opts,
				draining: false,
				frozen: false,
				activeJobs: [],
				install: peer.name,
			});
			items.push(...peerTurns.items);
			threads.push(...peerTurns.threads);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			const detail = cleanError(msg);
			peerErrors.push({ install: peer.name, error: `db를 읽지 못함: ${detail}` });
		}
	}
	return { items, threads, ...(peerErrors.length === 0 ? {} : { peerErrors }) };
}
