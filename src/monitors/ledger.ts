import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { type CronSchedule, parseCron } from "../cron";
import { JumpGuardedClock } from "../ops/heartbeat-clock";
import { redact } from "../redact";
import { prepareOwnerOnlySqlite } from "../sqlite-mode";
import { countIncident, resolveIncidents } from "../store/incidents";
import {
	CHECK_ERROR_ALERT_STREAK,
	type CheckErrorAlert,
	isSilentAnswer,
	type MonitorSettlement,
} from "../store/monitor-settlement";
import { checkSchemaVersion } from "../store/schema-version";
import { monitorRetryDelayMs } from "./retry-policy";
import {
	MAX_MONITORS,
	MONITOR_BACKLOG_MAX,
	type MonitorDeliver,
	type MonitorOverlap,
	type MonitorSpec,
	MonitorSpecError,
	type MonitorThinking,
	type MonitorTrigger,
} from "./spec";
import { parseStoredTrigger, type UnsupportedTrigger } from "./stored-trigger";

/** Pure row presentation lives in `./monitor-describe` (ledger.ts is at its LOC limit); re-exported here so callers keep one import. */
export { describeMonitorTrigger, monitorOptionSuffixes, nextFireOf } from "./monitor-describe";

/** The same monitor failing with the same normalized error re-alerts after this long, not on every fire. */
export const MONITOR_INCIDENT_REPEAT_MS = 24 * 60 * 60_000;
/** Delay before retry n (1-based) of a failed event: 10 minutes, 1 hour, 4 hours. A 4th failure is final. */
export const RETRY_BACKOFF_MS: readonly number[] = [10 * 60_000, 60 * 60_000, 4 * 60 * 60_000];

export type EventStage =
	| "admitted"
	| "dispatched"
	| "authored"
	| "delivered"
	| "failed"
	| "failed_no_retry"
	| "skipped"
	| "no_report";

export interface MonitorClock {
	now(): number;
}

export type ScriptState = "met" | "unmet";

export interface MonitorRow {
	id: string;
	name: string;
	trigger: MonitorTrigger | UnsupportedTrigger;
	instruction: string;
	overlap: MonitorOverlap;
	enabled: boolean;
	/** Discord channel the answer goes to (top level); null = the owner DM. */
	channel: string | null;
	/** Discord channel that also gets a top-level copy of every settled event; null = no copy. */
	copyChannel: string | null;
	/** omp model id pinned to this monitor's session; null = no pin. */
	model: string | null;
	/** omp thinking level pinned to this monitor's session; null = no pin. */
	thinking: MonitorThinking | null;
	/** `turn`: each fire runs an omp turn; `verbatim` (script only): the payload is posted as the answer, no turn. */
	deliver: MonitorDeliver;
	/** Files (inside workspaceDir or the scripts root) re-read into every fire's prompt. */
	procedureFiles: string[];
	/** `verbatim` only: the monitor's posted answer carries an owner-only 🔄 새로고침 button that fires it by hand. */
	refreshButton: boolean;
	/** Every cron slot at or before the cursor has been claimed or skipped; for scripts, the start of the last check. */
	cursorAt: number;
	/** Script monitors: the result of the last definitive check (exit 0 = met), or null before the first one. */
	lastScriptState: ScriptState | null;
	/** Script monitors: sha256 of the last met check's stdout — `suppressUnchanged` compares against it. */
	lastOutputHash: string | null;
	/** Script monitors: the last check error, cleared by the next good one. */
	lastCheckError: string | null;
	lastCheckErrorAt: number | null;
	/** Check errors in a row; the owner is told once when it reaches `CHECK_ERROR_ALERT_STREAK`. */
	checkErrorStreak: number;
	createdAt: number;
	updatedAt: number;
}

/** The stored spec of a row without its trigger; a row whose trigger kind is no longer supported has only this. */
export function specBaseOfRow(row: MonitorRow): Omit<MonitorSpec, "trigger"> {
	return {
		name: row.name,
		instruction: row.instruction,
		overlap: row.overlap,
		enabled: row.enabled,
		...(row.channel === null ? {} : { channel: row.channel }),
		...(row.copyChannel === null ? {} : { copyChannel: row.copyChannel }),
		...(row.model === null ? {} : { model: row.model }),
		...(row.thinking === null ? {} : { thinking: row.thinking }),
		...(row.deliver === "turn" ? {} : { deliver: row.deliver }),
		...(row.procedureFiles.length === 0 ? {} : { procedureFiles: row.procedureFiles }),
		...(row.refreshButton ? { refreshButton: true } : {}),
	};
}

/** The stored spec of a row, in the shape `parseMonitorSpec` returns; a row of an unsupported trigger kind has none. */
export function specOfRow(row: MonitorRow): MonitorSpec {
	if (row.trigger.kind === "unsupported") throw new Error(`monitor ${row.id} has an unsupported trigger`);
	return { ...specBaseOfRow(row), trigger: row.trigger };
}

export interface MonitorEventRow {
	eventId: number;
	monitorId: string;
	slotAt: number;
	stage: EventStage;
	payload: string | null;
	/** Failed attempts so far. */
	attempts: number;
	nextAttemptAt: number | null;
	inboundId: string | null;
	answer: string | null;
	error: string | null;
	deliveryId: number | null;
	skippedBy: number | null;
	manual: boolean;
	/** A manual fire from the 새로고침 button: the script or command runs with `JABBU_MONITOR_REFRESH=1`. */
	refresh: boolean;
	createdAt: number;
	updatedAt: number;
}

export type ClaimResult =
	| { status: "admitted" | "skipped_overlap"; event: MonitorEventRow; overlapSkipped: boolean }
	/** `held`: `holdOnOverlap` left the slot unclaimed. `unroutable`: recorded as a skipped slot, no event. */
	| { status: "duplicate" | "missing" | "disabled" | "held" | "unroutable" };

/** What became of a manual script check: dropped as `changed`, recorded without an event (`quiet`), or queued. */
type ManualCheckResult = { status: "changed" } | { status: "quiet" } | { status: "admitted"; event: MonitorEventRow };

export const MONITOR_SCHEMA = `
CREATE TABLE IF NOT EXISTS monitors (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL UNIQUE,
	trigger_json TEXT NOT NULL,
	instruction TEXT NOT NULL,
	overlap TEXT NOT NULL DEFAULT 'queue' CHECK (overlap IN ('skip','queue')),
	enabled INTEGER NOT NULL DEFAULT 1,
	channel TEXT,
	copy_channel TEXT,
	model TEXT,
	thinking TEXT,
	deliver TEXT NOT NULL DEFAULT 'turn' CHECK (deliver IN ('turn','verbatim')),
	procedure_files TEXT,
	refresh_button INTEGER NOT NULL DEFAULT 0,
	cursor_at INTEGER NOT NULL,
	last_script_state TEXT CHECK (last_script_state IN ('met','unmet')),
	last_check_error TEXT,
	last_check_error_at INTEGER,
	check_error_streak INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS monitor_slots (
	slot_id INTEGER PRIMARY KEY AUTOINCREMENT,
	monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
	slot_at INTEGER NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('claimed','skipped')),
	reason TEXT,
	created_at INTEGER NOT NULL,
	UNIQUE (monitor_id, slot_at)
);
CREATE TABLE IF NOT EXISTS monitor_events (
	event_id INTEGER PRIMARY KEY AUTOINCREMENT,
	monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
	slot_at INTEGER NOT NULL,
	stage TEXT NOT NULL CHECK (stage IN ('admitted','dispatched','authored','delivered','failed','failed_no_retry','skipped','no_report')),
	payload TEXT,
	attempts INTEGER NOT NULL DEFAULT 0,
	next_attempt_at INTEGER,
	inbound_id TEXT,
	answer TEXT,
	error TEXT,
	delivery_id INTEGER,
	skipped_by INTEGER,
	manual INTEGER NOT NULL DEFAULT 0,
	refresh INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS monitor_events_monitor_stage ON monitor_events(monitor_id, stage);
CREATE INDEX IF NOT EXISTS monitor_events_stage ON monitor_events(stage);
CREATE INDEX IF NOT EXISTS monitor_events_monitor_event ON monitor_events(monitor_id, event_id);
CREATE TABLE IF NOT EXISTS monitor_incidents (
	incident_id INTEGER PRIMARY KEY AUTOINCREMENT,
	monitor_id TEXT NOT NULL,
	signature TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'alerted' CHECK (status IN ('alerted','resolved')),
	count INTEGER NOT NULL DEFAULT 1,
	first_at INTEGER NOT NULL,
	last_at INTEGER NOT NULL,
	alerted_at INTEGER NOT NULL,
	UNIQUE (monitor_id, signature)
);
`;

/** Columns added after the first `monitors` schema, as `[name, ddl]`; rows that predate them read null. Rows that
 * predate edge triggering start with no observation (null); monitors that predate verbatim delivery keep running turns. */
const LATER_MONITOR_COLUMNS: Array<readonly [string, string]> = [
	["last_script_state", "TEXT CHECK (last_script_state IN ('met','unmet'))"],
	["last_output_hash", "TEXT"],
	["channel", "TEXT"],
	["copy_channel", "TEXT"],
	["model", "TEXT"],
	["thinking", "TEXT"],
	["deliver", "TEXT NOT NULL DEFAULT 'turn' CHECK (deliver IN ('turn','verbatim'))"],
	["procedure_files", "TEXT"],
	["last_check_error", "TEXT"],
	["last_check_error_at", "INTEGER"],
	["check_error_streak", "INTEGER NOT NULL DEFAULT 0"],
	["refresh_button", "INTEGER NOT NULL DEFAULT 0"],
];
/** Columns added to `monitor_events` after its first schema; rows that predate them read 0 (not a refresh fire). */
const LATER_EVENT_COLUMNS: Array<readonly [string, string]> = [["refresh", "INTEGER NOT NULL DEFAULT 0"]];

/** Creates the monitor tables in a database that may predate them (every statement is idempotent, so opening an old
 * ledger only adds what is missing and never touches its rows). */
export function migrateMonitorSchema(db: Database): void {
	db.run(MONITOR_SCHEMA);
	// BEGIN IMMEDIATE, then re-read the columns inside it: two openers on an unmigrated ledger used to race their
	// ADD COLUMNs (`duplicate column name`); now the second waits on the write lock and re-reads, so its adds are no-ops.
	db.transaction(() => {
		for (const [table, later] of [
			["monitors", LATER_MONITOR_COLUMNS],
			["monitor_events", LATER_EVENT_COLUMNS],
		] as const) {
			const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
			for (const [column, ddl] of later)
				if (!columns.some((existing) => existing.name === column))
					db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
		}
	}).immediate();
}

export interface MonitorSql {
	id: string;
	name: string;
	trigger_json: string;
	instruction: string;
	overlap: MonitorOverlap;
	enabled: number;
	channel: string | null;
	copy_channel: string | null;
	model: string | null;
	thinking: MonitorThinking | null;
	deliver: MonitorDeliver;
	procedure_files: string | null;
	refresh_button: number;
	cursor_at: number;
	created_at: number;
	last_script_state: ScriptState | null;
	last_output_hash: string | null;
	last_check_error: string | null;
	last_check_error_at: number | null;
	check_error_streak: number;
	updated_at: number;
}

interface EventSql {
	event_id: number;
	monitor_id: string;
	slot_at: number;
	stage: EventStage;
	payload: string | null;
	attempts: number;
	next_attempt_at: number | null;
	inbound_id: string | null;
	answer: string | null;
	error: string | null;
	delivery_id: number | null;
	skipped_by: number | null;
	manual: number;
	refresh: number;
	created_at: number;
	updated_at: number;
}

export const toMonitor = (r: MonitorSql): MonitorRow => ({
	id: r.id,
	name: r.name,
	trigger: parseStoredTrigger(r.trigger_json),
	instruction: r.instruction,
	overlap: r.overlap,
	enabled: r.enabled === 1,
	channel: r.channel,
	copyChannel: r.copy_channel,
	model: r.model,
	thinking: r.thinking,
	deliver: r.deliver,
	procedureFiles: r.procedure_files ? (JSON.parse(r.procedure_files) as string[]) : [],
	refreshButton: r.refresh_button === 1,
	cursorAt: r.cursor_at,
	lastScriptState: r.last_script_state,
	lastOutputHash: r.last_output_hash,
	lastCheckError: r.last_check_error,
	lastCheckErrorAt: r.last_check_error_at,
	checkErrorStreak: r.check_error_streak,
	createdAt: r.created_at,
	updatedAt: r.updated_at,
});

const toEvent = (r: EventSql): MonitorEventRow => ({
	eventId: r.event_id,
	monitorId: r.monitor_id,
	slotAt: r.slot_at,
	stage: r.stage,
	payload: r.payload,
	attempts: r.attempts,
	nextAttemptAt: r.next_attempt_at,
	inboundId: r.inbound_id,
	answer: r.answer,
	error: r.error,
	deliveryId: r.delivery_id,
	skippedBy: r.skipped_by,
	manual: r.manual === 1,
	refresh: r.refresh === 1,
	createdAt: r.created_at,
	updatedAt: r.updated_at,
});

/** Events that still owe an authoring turn: a new fire behind them is queued (or skipped, per `overlap`). */
const OWING = "('admitted','dispatched','failed')";
export const HEAD_STAGE_SQL = `SELECT event_id, stage FROM monitor_events WHERE monitor_id = ? AND stage IN ${OWING} ORDER BY event_id LIMIT 1`;
export const PENDING_COUNT_SQL = `SELECT COUNT(*) AS n FROM monitor_events WHERE monitor_id = ? AND stage IN ${OWING}`;
/** `error` of an event the owner turned its monitor off under: it is never run again. No failure text equals it. */
export const DISABLED_MARK = "disabled";
const DISPATCHABLE_SQL = `SELECT * FROM monitor_events e WHERE stage IN ${OWING} AND event_id = (SELECT MIN(event_id) FROM monitor_events WHERE monitor_id = e.monitor_id AND stage IN ${OWING}) ORDER BY event_id`;
const SKIP_EVENT_SQL =
	"UPDATE monitor_events SET stage = 'skipped', next_attempt_at = NULL, error = ?, updated_at = ? WHERE event_id = ? AND stage IN ('admitted','failed')";
const MARK_DISPATCHED_SQL =
	"UPDATE monitor_events SET stage = 'dispatched', inbound_id = ?, next_attempt_at = NULL, updated_at = ? WHERE event_id = ? AND stage IN ('admitted','failed')";
const CLOSE_CHECK_ERROR_SQL =
	"UPDATE monitors SET last_check_error = NULL, last_check_error_at = NULL, check_error_streak = 0 WHERE id = ?";
const CLEAR_CHECK_ERROR_SQL = `${CLOSE_CHECK_ERROR_SQL} AND check_error_streak > 0`;
/** Newest-first `(stage, attempts)` of one monitor since its last completed success: only what the failure streak reads. */
const STREAK_EVENTS_SQL = `SELECT stage, attempts FROM monitor_events WHERE monitor_id = ? AND stage IN ('failed','failed_no_retry') AND event_id > (SELECT COALESCE(MAX(event_id), 0) FROM monitor_events WHERE monitor_id = ? AND stage IN ('authored','delivered','no_report')) ORDER BY event_id DESC LIMIT ?`;

const procedureJson = (spec: MonitorSpec): string | null =>
	spec.procedureFiles === undefined || spec.procedureFiles.length === 0 ? null : JSON.stringify(spec.procedureFiles);

/** The spec's bound columns, from `name` through `refresh_button`, in the order both monitor writes bind them. */
const specColumns = (spec: MonitorSpec, triggerJson: string): Array<string | number | null> => [
	spec.name,
	triggerJson,
	spec.instruction,
	spec.overlap,
	spec.enabled ? 1 : 0,
	spec.channel ?? null,
	spec.copyChannel ?? null,
	spec.model ?? null,
	spec.thinking ?? null,
	spec.deliver ?? "turn",
	procedureJson(spec),
	spec.refreshButton === true ? 1 : 0,
];

export interface SettleFailure {
	event: MonitorEventRow;
	monitorName: string;
	/** The retry budget is spent: the owner gets one notice. */
	terminal: boolean;
}

export interface SettleAnswer {
	event: MonitorEventRow;
	monitorName: string;
	/** True when the answer is a report that must be delivered. */
	report: boolean;
}

/** Durable monitor state (definitions, claimed slots, event pipeline) on any handle: the CLI's own needs no `Store`. */
export class MonitorLedger implements MonitorSettlement {
	readonly #db: Database;
	readonly #clock: MonitorClock;
	#guard = new JumpGuardedClock(); // time really passed since a failure, for the backoff gate (r50 F3b)
	readonly #redact: (text: string) => string;
	readonly #listeners = new Set<(event: MonitorEventRow) => void>();
	readonly #cronCache = new Map<string, CronSchedule>();
	readonly #onCheckErrorAlert: ((alert: CheckErrorAlert) => void) | undefined;
	readonly #canAlert: ((monitorId: string) => boolean) | undefined;

	constructor(
		db: Database,
		options: {
			clock: MonitorClock;
			redact?: (text: string) => string;
			/** Called inside the recording transaction when a check error streak should reach the owner. */
			onCheckErrorAlert?: (alert: CheckErrorAlert) => void;
			/** False while an alert for `monitorId` has nowhere to go: the incident is then not consumed (default: always true). */
			canAlert?: (monitorId: string) => boolean;
		},
	) {
		this.#db = db;
		this.#clock = options.clock;
		this.#redact = options.redact ?? ((text) => text);
		this.#onCheckErrorAlert = options.onCheckErrorAlert;
		this.#canAlert = options.canAlert;
		checkSchemaVersion(db);
		migrateMonitorSchema(db);
	}

	/** Observes every event row after it changed (tests await stages through this; never throws into the ledger). */
	subscribe(listener: (event: MonitorEventRow) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	cron(schedule: string): CronSchedule {
		if (!this.#cronCache.has(schedule)) this.#cronCache.set(schedule, parseCron(schedule));
		return this.#cronCache.get(schedule) as CronSchedule;
	}

	#emit(eventId: number): void {
		const event = this.getEvent(eventId);
		if (!event) return;
		for (const listener of this.#listeners)
			try {
				listener(event);
			} catch {
				// observers only
			}
	}

	// ---- monitors ----

	/** Runs `fn` in one transaction: a throw rolls back every monitor write it made. */
	transaction<T>(fn: () => T): T {
		return this.#db.transaction(fn)();
	}

	addMonitor(spec: MonitorSpec): MonitorRow {
		if (this.listMonitors().length >= MAX_MONITORS)
			throw new MonitorSpecError(`monitors are capped at ${MAX_MONITORS}; remove one first`);
		if (this.getMonitor(spec.name) !== undefined)
			throw new MonitorSpecError(`monitor name already exists: ${spec.name}`);
		const now = this.#clock.now();
		const id = `m${randomBytes(4).toString("hex")}`;
		this.#db
			.query(
				"INSERT INTO monitors (id, name, trigger_json, instruction, overlap, enabled, channel, copy_channel, model, thinking, deliver, procedure_files, refresh_button, cursor_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(id, ...specColumns(spec, JSON.stringify(spec.trigger)), now, now, now);
		return this.requireMonitor(id);
	}

	/** By id or exact name. */
	getMonitor(idOrName: string): MonitorRow | undefined {
		const row = this.#db
			.query("SELECT * FROM monitors WHERE id = ?1 OR name = ?1 ORDER BY id = ?1 DESC LIMIT 1")
			.get(idOrName) as MonitorSql | null;
		return row ? toMonitor(row) : undefined;
	}

	/** Raw monitor rows for the live status report: one bad row must not kill `!status` (each row is parsed by the caller). */
	listMonitorRows(): MonitorSql[] {
		return this.#db.query("SELECT * FROM monitors ORDER BY created_at, id").all() as MonitorSql[];
	}

	listMonitors(): MonitorRow[] {
		return this.listMonitorRows().map(toMonitor);
	}

	/**
	 * Replaces the stored spec. The cursor moves to now when the trigger changed or the monitor was just re-enabled, so a
	 * schedule edit or a pause never replays the time in between.
	 */
	updateMonitor(id: string, spec: MonitorSpec): MonitorRow {
		// One write transaction: the daemon (another process than the CLI) cannot dispatch an event in between.
		const skipped = this.#db.transaction(() => this.#writeMonitor(id, spec)).immediate();
		for (const eventId of skipped) this.#emit(eventId);
		return this.requireMonitor(id);
	}

	/** `updateMonitor`'s writes; returns the events it skipped. */
	#writeMonitor(id: string, spec: MonitorSpec): number[] {
		const current = this.requireMonitor(id);
		if (spec.name !== current.name && this.getMonitor(spec.name) !== undefined)
			throw new MonitorSpecError(`monitor name already exists: ${spec.name}`);
		const now = this.#clock.now();
		const triggerJson = JSON.stringify(spec.trigger);
		const resetCursor = triggerJson !== JSON.stringify(current.trigger) || (spec.enabled && !current.enabled);
		const cursor = resetCursor ? now : current.cursorAt;
		const scriptState = resetCursor ? null : current.lastScriptState;
		const outputHash = resetCursor ? null : current.lastOutputHash;
		this.#db
			.query(
				"UPDATE monitors SET name = ?, trigger_json = ?, instruction = ?, overlap = ?, enabled = ?, channel = ?, copy_channel = ?, model = ?, thinking = ?, deliver = ?, procedure_files = ?, refresh_button = ?, cursor_at = ?, last_script_state = ?, last_output_hash = ?, updated_at = ? WHERE id = ?",
			)
			.run(...specColumns(spec, triggerJson), cursor, scriptState, outputHash, now, id);
		// Open incidents and check error streak end when a monitor is turned off or on or its trigger changes: a turn that
		// failed while the monitor was off must not silence the first failure after it is back on.
		if (!spec.enabled || !current.enabled || triggerJson !== JSON.stringify(current.trigger)) this.#closeIncidents(id);
		// Only the owner turning it off drops work: a spent one-shot (already off) keeps its retry through later edits.
		if (spec.enabled || !current.enabled) return [];
		// Fires already queued must not run later (one-shot disables go through setEnabled).
		const queued = this.#db
			.query("SELECT event_id FROM monitor_events WHERE monitor_id = ? AND stage IN ('admitted','failed')")
			.all(id) as Array<{ event_id: number }>;
		for (const { event_id } of queued) this.#db.query(SKIP_EVENT_SQL).run(DISABLED_MARK, now, event_id);
		// A run already started finishes, but is not run again after a failure or restart.
		this.#db
			.query("UPDATE monitor_events SET error = ? WHERE monitor_id = ? AND stage IN ('dispatched','authored')")
			.run(DISABLED_MARK, id);
		// A prompt recorded but not sent would still run once its hold, freeze or drain ends.
		const unsent = this.#discardUnsentPrompts(id).flatMap(
			(inboundId) =>
				this.#db
					.query(
						"UPDATE monitor_events SET stage = 'skipped', updated_at = ? WHERE monitor_id = ? AND inbound_id = ? AND stage = 'dispatched' RETURNING event_id",
					)
					.all(now, id, inboundId) as Array<{ event_id: number }>,
		);
		return [...queued, ...unsent].map((row) => row.event_id);
	}

	/** Discards the monitor's prompts still `pending` in the message ledger (a sent one is left); returns their ids. */
	#discardUnsentPrompts(monitorId: string): string[] {
		// A database only the CLI has opened so far holds no message ledger, hence no prompt.
		if (this.#db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inbound'").get() === null)
			return [];
		const rows = this.#db
			.query(
				"UPDATE inbound SET state = 'discarded' WHERE state = 'pending' AND platform_message_id IN (SELECT inbound_id FROM monitor_events WHERE monitor_id = ?) RETURNING platform_message_id",
			)
			.all(monitorId) as Array<{ platform_message_id: string }>;
		return rows.map((row) => row.platform_message_id);
	}

	/** Deletes the monitor with its slots, events and incidents; its unsent prompts are discarded, never run. */
	removeMonitor(id: string): boolean {
		const remove = this.#db.transaction((): boolean => {
			this.#discardUnsentPrompts(id);
			// `changes` also counts cascaded slot/event rows, so the deleted monitor row itself is what is counted.
			const removed = this.#db.query("DELETE FROM monitors WHERE id = ? RETURNING id").all(id).length === 1;
			// monitor_incidents has no FK (the table predates cascades), so it is cleaned here.
			if (removed) this.#db.query("DELETE FROM monitor_incidents WHERE monitor_id = ?").run(id);
			return removed;
		});
		return remove.immediate();
	}

	/** With `ifStillAt`, the cursor advances only when the stored one still equals it — a concurrent edit's reset wins. */
	setCursor(id: string, at: number, ifStillAt?: number): void {
		if (ifStillAt === undefined) this.#db.query("UPDATE monitors SET cursor_at = ? WHERE id = ?").run(at, id);
		else this.#db.query("UPDATE monitors SET cursor_at = ? WHERE id = ? AND cursor_at = ?").run(at, id, ifStillAt);
	}

	setEnabled(id: string, enabled: boolean): void {
		this.#db
			.query("UPDATE monitors SET enabled = ?, updated_at = ? WHERE id = ?")
			.run(enabled ? 1 : 0, this.#clock.now(), id);
		// Like `updateMonitor`: turning a monitor off or on closes its open incidents.
		this.#closeIncidents(id);
	}

	#closeIncidents(id: string): void {
		this.#db.query(CLOSE_CHECK_ERROR_SQL).run(id);
		resolveIncidents(this.#db, "monitor_incidents", id, this.#clock.now());
	}

	private requireMonitor(id: string): MonitorRow {
		const row = this.getMonitor(id);
		if (!row) throw new Error(`monitor not found: ${id}`);
		return row;
	}

	// ---- slots ----

	/** Events of one monitor that still owe an authoring turn (waiting, running, or retrying); `authored` reports do not count. */
	pendingEventCount(monitorId: string): number {
		return (this.#db.query(PENDING_COUNT_SQL).get(monitorId) as { n: number }).n;
	}

	/** Stage of the oldest event that still owes an authoring turn (`failed` = waiting for its retry); `undefined` when none does. */
	owedHeadStage(monitorId: string): string | undefined {
		return (this.#db.query(HEAD_STAGE_SQL).get(monitorId) as { stage: string } | null)?.stage;
	}

	/** Running cron commands (`commands`, opRef `…:verbatim`) or running turns: each has its own dispatch cap. */
	countDispatched(commands: boolean): number {
		const sql = `SELECT COUNT(*) AS n FROM monitor_events WHERE stage = 'dispatched' AND (COALESCE(inbound_id, '') LIKE '%:verbatim') = ?`;
		return this.#db.query<{ n: number }, [number]>(sql).get(commands ? 1 : 0)?.n ?? 0;
	}

	/**
	 * Claims `(monitorId, slotAt)` exactly once: slot row, event and overlap decision are one transaction (the UNIQUE slot
	 * key makes a second claim a `duplicate`), and a monitor disabled since the caller's snapshot answers `disabled`.
	 */
	claimSlot(input: {
		monitorId: string;
		slotAt: number;
		payload?: string | undefined;
		manual?: boolean;
		/** A manual fire from the 새로고침 button (implies `manual`). */
		refresh?: boolean;
		/** Records the event as skipped with this reason prefix — a fired check that must not wake the agent. */
		forceSkipReason?: string | undefined;
		/** Answers `held` and leaves the slot unclaimed where the overlap rule would skip it: a one-shot has no next slot. */
		holdOnOverlap?: boolean;
	}): ClaimResult {
		// Whether the overlap rule itself skipped this claim — set inside the transaction, read by the caller below.
		let overlapSkip = false;
		const eventId = this.#db.transaction((): ClaimResult | number => {
			const monitor = this.getMonitor(input.monitorId);
			if (!monitor) return { status: "missing" };
			if (!monitor.enabled && input.manual !== true) return { status: "disabled" };
			const now = this.#clock.now();
			const inserted = this.#db
				.query(
					"INSERT INTO monitor_slots (monitor_id, slot_at, state, created_at) VALUES (?, ?, 'claimed', ?) ON CONFLICT DO NOTHING",
				)
				.run(monitor.id, input.slotAt, now);
			if (inserted.changes === 0) return { status: "duplicate" };
			const predecessor = this.#db.query(HEAD_STAGE_SQL).get(monitor.id) as {
				event_id: number;
				stage: string;
			} | null;
			const skipBlocked =
				predecessor !== null &&
				(predecessor.stage !== "failed" || this.pendingEventCount(monitor.id) >= MONITOR_BACKLOG_MAX);
			// The overlap rule apart from a forced skip, so a caller can tell a check the agent never saw (overlap)
			// from one the script itself suppressed (force skip): the two skips have opposite edge semantics.
			overlapSkip =
				(monitor.overlap === "skip" && skipBlocked && input.manual !== true) ||
				(monitor.overlap === "queue" &&
					input.manual !== true &&
					this.pendingEventCount(monitor.id) >= MONITOR_BACKLOG_MAX);
			if (overlapSkip && input.holdOnOverlap === true) {
				this.#db.query("DELETE FROM monitor_slots WHERE monitor_id = ? AND slot_at = ?").run(monitor.id, input.slotAt);
				return { status: "held" };
			}
			const skip = input.forceSkipReason !== undefined || overlapSkip;
			const payload =
				input.forceSkipReason === undefined ? input.payload : `${input.forceSkipReason}\n${input.payload ?? ""}`;
			const result = this.#db
				.query(
					"INSERT INTO monitor_events (monitor_id, slot_at, stage, payload, skipped_by, manual, refresh, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					monitor.id,
					input.slotAt,
					skip ? "skipped" : "admitted",
					payload === undefined ? null : this.#redact(payload),
					skip ? (predecessor?.event_id ?? null) : null,
					input.manual === true ? 1 : 0,
					input.refresh === true ? 1 : 0,
					now,
					now,
				);
			return Number(result.lastInsertRowid);
		})();
		if (typeof eventId !== "number") return eventId;
		const event = this.requireEvent(eventId);
		this.#emit(eventId);
		return {
			status: event.stage === "skipped" ? "skipped_overlap" : "admitted",
			event,
			overlapSkipped: overlapSkip,
		};
	}

	/**
	 * Applies one finished script check. The state change, the fire (a claimed slot with its event) and the `once` disable
	 * are one transaction, so a crash can neither refire a met condition nor lose the fire. `error` (timeout, spawn or
	 * path failure) says nothing about the condition and leaves the state alone; it only counts in the check error streak
	 * (`recordCheckError`), which a definitive check ends. Returns the claim when it fired.
	 */
	recordScriptCheck(input: {
		monitorId: string;
		/** The trigger the check ran under; a result whose monitor was edited while it ran is dropped. */
		ranTrigger: MonitorTrigger | UnsupportedTrigger;
		outcome: ScriptState | "error";
		/** Why an `error` check could not decide (spawn failure, timeout, killed). */
		error?: string | undefined;
		slotAt: number;
		payload?: string | undefined;
		/** sha256 of the met check's stdout; persisted and compared for `suppressUnchanged`. */
		hash?: string | undefined;
		/** A fired check that must not wake the agent (`wake_gate` from the script itself, or `no_change`). */
		suppressReason?: string | undefined;
		/** The owner has no home yet: a fire of a monitor without a `channel` is skipped as `unroutable`, like a cron slot. */
		noOwnerHome?: boolean;
	}): ClaimResult | undefined {
		// An `error` check only bumps a streak, so its staleness check stays outside the transaction. A definitive check's staleness check lives inside it: an edit landing between the outer read and the transaction opens must not slip a stale result in.
		if (input.outcome === "error") {
			const current = this.getMonitor(input.monitorId);
			if (!current?.enabled || JSON.stringify(current.trigger) !== JSON.stringify(input.ranTrigger)) return undefined;
			this.recordCheckError(input.monitorId, input.error ?? "script check failed");
			return undefined;
		}
		return this.#db.transaction((): ClaimResult | undefined => {
			const monitor = this.getMonitor(input.monitorId);
			if (monitor?.trigger.kind !== "script" || !monitor.enabled) return undefined;
			// A result whose monitor was edited while it ran is dropped; compared against the re-read trigger here, inside the atomic section, so the edit cannot land in between.
			if (JSON.stringify(monitor.trigger) !== JSON.stringify(input.ranTrigger)) return undefined;
			this.clearCheckError(monitor.id);
			const { fire = "edge", once = false } = monitor.trigger;
			const suppressUnchanged = monitor.trigger.suppressUnchanged === true;
			const unchanged = suppressUnchanged && input.outcome === "met" && monitor.lastOutputHash === input.hash;
			const suppressReason =
				input.suppressReason ?? (unchanged ? `no_change:${(input.hash ?? "").slice(0, 8)}` : undefined);
			// The hash persists with the state before calling the agent: an agent failure never repeats one change.
			this.#db.query("UPDATE monitors SET last_script_state = ?, last_output_hash = ? WHERE id = ?").run(
				input.outcome,
				// met keeps its hash (or the previous one), unmet clears it, error keeps the previous one.
				(input.outcome === "met" ? input.hash : undefined) ??
					(input.outcome === "unmet" ? null : monitor.lastOutputHash),
				monitor.id,
			);
			if (input.outcome !== "met" || (fire === "edge" && monitor.lastScriptState === "met")) return undefined;
			// Queued fires would all run at once when the owner first writes. A `once` monitor's only fire waits instead.
			if (input.noOwnerHome === true && monitor.channel === null && !once && suppressReason === undefined) {
				this.recordSkippedSlot(monitor.id, input.slotAt, "unroutable");
				return { status: "unroutable" };
			}
			const claim = this.claimSlot({
				monitorId: monitor.id,
				slotAt: input.slotAt,
				payload: input.payload,
				...(suppressReason === undefined ? {} : { forceSkipReason: suppressReason }),
			});
			// A skipped check never reached the agent: its output is not "seen" (else the next identical one is
			// `no_change`), and its edge stays armed (else the condition's fire is lost until it flips unmet and
			// back). An overlap skip restores for any fire, even when the check was also suppressed (r65 F2); a forced
			// skip alone (wake gate, no_change) restores only for `edge` — for `every` the gated check still records
			// the met state and hash.
			const overlapSkipped = claim.status === "skipped_overlap" && claim.overlapSkipped;
			if (claim.status === "skipped_overlap" && input.outcome === "met" && (overlapSkipped || fire === "edge"))
				this.#db
					.query("UPDATE monitors SET last_output_hash = ?, last_script_state = ? WHERE id = ?")
					.run(monitor.lastOutputHash, monitor.lastScriptState, monitor.id);
			// A one-shot is spent only by a fire the agent actually saw: a skipped check — overlap or forced —
			// leaves the monitor enabled.
			if (once && claim.status === "admitted") this.setEnabled(monitor.id, false);
			return claim;
		})();
	}

	// ---- incidents (failure repeat suppression) ----

	/**
	 * Counts one terminal monitor failure and decides whether the owner should be told (the shared incident state machine
	 * — see `store/incidents`): the first occurrence alerts, the same (monitor, normalized error) within `repeatMs` stays
	 * quiet, a re-alert refreshes the window, and a resolved incident that comes back reopens loudly.
	 */
	recordMonitorIncident(
		monitorId: string,
		error: string,
		now: number,
		repeatMs = MONITOR_INCIDENT_REPEAT_MS,
	): { notify: boolean; count: number } {
		const { notify, count } = countIncident(this.#db, "monitor_incidents", monitorId, error, now, repeatMs);
		return { notify, count };
	}

	/**
	 * One script check or watch that failed: the error and its time are kept and the streak grows. The moment the streak
	 * reaches `CHECK_ERROR_ALERT_STREAK` it counts as a monitor incident, and an incident that alerts goes to the owner
	 * through `onCheckErrorAlert` in the same transaction; later errors of the same streak stay quiet. While `canAlert`
	 * says the alert has no destination, the incident is left unrecorded and the streak stays one short of the threshold,
	 * so the next error tries again once there is somewhere to send it. Returns the streak.
	 */
	recordCheckError(monitorId: string, error: string): number {
		return this.#db.transaction((): number => {
			const now = this.#clock.now();
			const text = this.#redact(error);
			const row = this.#db
				.query(
					"UPDATE monitors SET last_check_error = ?, last_check_error_at = ?, check_error_streak = check_error_streak + 1 WHERE id = ? AND enabled = 1 RETURNING name, check_error_streak",
				)
				.get(text, now, monitorId) as { name: string; check_error_streak: number } | null;
			if (row === null) return 0;
			if (row.check_error_streak === CHECK_ERROR_ALERT_STREAK) {
				if (this.#canAlert?.(monitorId) === false) {
					const streak = row.check_error_streak - 1;
					this.#db.query("UPDATE monitors SET check_error_streak = ? WHERE id = ?").run(streak, monitorId);
					return streak;
				}
				const incident = this.recordMonitorIncident(monitorId, `check_error: ${text}`, now);
				if (incident.notify)
					this.#onCheckErrorAlert?.({
						monitorId,
						monitorName: row.name,
						error: text,
						streak: row.check_error_streak,
						count: incident.count,
					});
			}
			return row.check_error_streak;
		})();
	}

	/** A good check or a started watch: an error streak ends (columns cleared) and the monitor's open incidents resolve. */
	clearCheckError(monitorId: string): void {
		const cleared = this.#db.query(CLEAR_CHECK_ERROR_SQL).run(monitorId).changes;
		if (cleared > 0) this.resolveMonitorIncidents(monitorId);
	}

	/** A successful run resolves the monitor's open incidents; with `signature` only that one (an expired notice's). */
	resolveMonitorIncidents(monitorId: string, signature?: string): void {
		resolveIncidents(this.#db, "monitor_incidents", monitorId, this.#clock.now(), signature);
	}

	/** Records a slot that is deliberately not run (catch-up bounds). Returns false when it was already claimed. */
	recordSkippedSlot(monitorId: string, slotAt: number, reason: string): boolean {
		return this.recordSkippedSlots(monitorId, [{ slotAt, reason }]) === 1;
	}

	/**
	 * Records many skipped slots in one transaction (one prepared INSERT, reused): the catch-up path's bulk write.
	 * Returns how many were inserted; slots already claimed stay untouched.
	 */
	recordSkippedSlots(monitorId: string, slots: ReadonlyArray<{ slotAt: number; reason: string }>): number {
		if (slots.length === 0) return 0;
		const now = this.#clock.now();
		const insert = this.#db.query(
			"INSERT INTO monitor_slots (monitor_id, slot_at, state, reason, created_at) VALUES (?, ?, 'skipped', ?, ?) ON CONFLICT DO NOTHING",
		);
		return this.#db.transaction((): number =>
			slots.reduce((n, slot) => n + insert.run(monitorId, slot.slotAt, slot.reason, now).changes, 0),
		)();
	}

	/**
	 * Applies the script check behind a manual fire (`monitors test`, the 새로고침 button) under `recordScriptCheck`'s
	 * rules, in one transaction: `changed` drops the result when the monitor was removed, turned on or off, or given
	 * another trigger while the script ran (`ran` is the row read before it); a definitive check ends the check error
	 * streak and stores its state and hash, so an unmet one re-arms the edge and a met one is not repeated by the next
	 * scheduled check. The event itself is manual, so overlap, edge and `suppressUnchanged` never hold it back.
	 */
	recordManualCheck(input: {
		ran: MonitorRow;
		outcome: ScriptState;
		payload?: string | undefined;
		hash?: string | undefined;
		refresh?: boolean;
		/**
		 * Why a met check does not reach the owner: `empty` printed nothing to post, `wake_gate` asked for silence, `frozen`
		 * queues an event the daemon will skip. The last two leave the edge armed, as a skipped scheduled check does.
		 */
		unseen?: "empty" | "wake_gate" | "frozen" | undefined;
	}): ManualCheckResult {
		return this.#db.transaction((): ManualCheckResult => {
			const { ran, outcome, unseen } = input;
			const monitor = this.getMonitor(ran.id);
			if (
				monitor?.trigger.kind !== "script" ||
				monitor.enabled !== ran.enabled ||
				JSON.stringify(monitor.trigger) !== JSON.stringify(ran.trigger)
			)
				return { status: "changed" };
			this.clearCheckError(monitor.id);
			const { fire = "edge" } = monitor.trigger;
			const edgeKept = unseen === "frozen" || (unseen === "wake_gate" && fire === "edge");
			if (outcome === "unmet" || !edgeKept)
				this.#db
					.query("UPDATE monitors SET last_script_state = ?, last_output_hash = ? WHERE id = ?")
					.run(outcome, outcome === "unmet" ? null : (input.hash ?? null), monitor.id);
			if (outcome === "unmet" || unseen === "empty" || unseen === "wake_gate") return { status: "quiet" };
			const event = this.admitManual(monitor.id, input.payload, { refresh: input.refresh ?? false });
			return { status: "admitted", event };
		})();
	}

	/** Manual fire (`monitors test`, or the 새로고침 button with `refresh`): never skipped by overlap and never collides with a real slot. */
	admitManual(monitorId: string, payload?: string, options: { refresh?: boolean } = {}): MonitorEventRow {
		for (let slotAt = this.#clock.now(); ; slotAt += 1) {
			const claim = this.claimSlot({ monitorId, slotAt, payload, manual: true, refresh: options.refresh ?? false });
			if (claim.status === "missing") throw new Error(`monitor not found: ${monitorId}`);
			if ("event" in claim) return claim.event;
		}
	}

	listSlots(monitorId: string): Array<{ slotAt: number; state: "claimed" | "skipped"; reason: string | null }> {
		const rows = this.#db
			.query("SELECT slot_at, state, reason FROM monitor_slots WHERE monitor_id = ? ORDER BY slot_at")
			.all(monitorId) as Array<{ slot_at: number; state: "claimed" | "skipped"; reason: string | null }>;
		return rows.map((r) => ({ slotAt: r.slot_at, state: r.state, reason: r.reason }));
	}

	/** Drain resume: greatest recorded over-limit slot, recorded age rows, and total recorded rows (r72 F2). */
	skippedResume(monitorId: string, afterSlotAt: number): { limitMark: number; ageCount: number; already: number } {
		const sql =
			"SELECT MAX(slot_at) FILTER (WHERE reason = 'catchup_limit') AS l, COUNT(*) FILTER (WHERE reason = 'catchup_age') AS a, COUNT(*) AS n FROM monitor_slots WHERE monitor_id = ? AND state = 'skipped' AND slot_at > ?";
		const row = this.#db
			.query<{ l: number | null; a: number; n: number }, [string, number]>(sql)
			.get(monitorId, afterSlotAt);
		return { limitMark: row?.l ?? afterSlotAt, ageCount: row?.a ?? 0, already: row?.n ?? 0 };
	}

	/** Wall times of the last hour's fires: seeds the hourly cap (slot rows cannot tell admitted from skipped). */
	recentFireTimes(monitorId: string, since: number): number[] {
		return this.#db
			.query<{ created_at: number }, [string, number]>(
				"SELECT created_at FROM monitor_events WHERE monitor_id = ? AND stage <> 'skipped' AND created_at >= ? ORDER BY created_at",
			)
			.all(monitorId, since)
			.map((r) => r.created_at);
	}

	// ---- events ----

	getEvent(eventId: number): MonitorEventRow | undefined {
		const row = this.#db.query("SELECT * FROM monitor_events WHERE event_id = ?").get(eventId) as EventSql | null;
		return row ? toEvent(row) : undefined;
	}

	private requireEvent(eventId: number): MonitorEventRow {
		const event = this.getEvent(eventId);
		if (!event) throw new Error(`event not found: ${eventId}`);
		return event;
	}

	listEvents(filter: { monitorId?: string; stage?: EventStage } = {}): MonitorEventRow[] {
		const rows = this.#db
			.query(
				"SELECT * FROM monitor_events WHERE (?1 IS NULL OR monitor_id = ?1) AND (?2 IS NULL OR stage = ?2) ORDER BY event_id",
			)
			.all(filter.monitorId ?? null, filter.stage ?? null) as EventSql[];
		return rows.map(toEvent);
	}

	/**
	 * Newest-first `(stage, attempts)` of one monitor since its last completed success, capped at `limit`: only what
	 * the failure streak reads — no payloads, no full history. Past the cap the streak is a lower bound (the roll
	 * threshold is unaffected: a capped streak still reports at least the limit's worth of failures).
	 */
	streakEvents(monitorId: string, limit: number): Array<{ stage: EventStage; attempts: number }> {
		return this.#db
			.query<{ stage: EventStage; attempts: number }, [string, string, number]>(STREAK_EVENTS_SQL)
			.all(monitorId, monitorId, limit);
	}

	/**
	 * The event each monitor should dispatch now: the oldest one that still owes a turn, if it is admitted or a failed one
	 * whose backoff has passed. A running or backing-off head holds back everything behind it (queue order).
	 */
	dispatchable(now: number): MonitorEventRow[] {
		const heads = this.#db.query(DISPATCHABLE_SQL).all() as EventSql[];
		// A failed event retries only once its backoff has really passed: a forward wall step must not end it early, and a
		// backward step must not extend it (r50 F3b). Both stamps are written by the same failure, so their difference is
		// the backoff whatever the wall clock did since.
		const { elapsed } = this.#guard.guard(now, this.#clock);
		const isDue = (e: MonitorEventRow) =>
			e.stage === "admitted" ||
			(e.stage === "failed" && elapsed.since(e.updatedAt) >= (e.nextAttemptAt ?? 0) - e.updatedAt);
		return heads.map(toEvent).filter(isDue);
	}

	/** admitted|failed -> skipped with a reason in `error` (a fire the freeze switch held back); false when it moved on. */
	skipEvent(eventId: number, reason: string): boolean {
		const changed = this.#db.query(SKIP_EVENT_SQL).run(reason, this.#clock.now(), eventId).changes;
		if (changed === 1) this.#emit(eventId);
		return changed === 1;
	}

	/** admitted|failed -> dispatched, remembering the inbound message id of this attempt. */
	markDispatched(eventId: number, inboundId: string): boolean {
		const changed = this.#db.query(MARK_DISPATCHED_SQL).run(inboundId, this.#clock.now(), eventId).changes;
		if (changed === 1) this.#emit(eventId);
		return changed === 1;
	}

	/**
	 * Runs `record` (the prompt's insert) in the write transaction that finds the event still waiting for `inboundId`, so
	 * a monitor turned off or removed since the dispatch mark sends nothing. False when nothing was recorded.
	 */
	recordPrompt(eventId: number, inboundId: string, record: () => void): boolean {
		const write = this.#db.transaction((): MonitorEventRow | undefined => {
			const event = this.getEvent(eventId);
			if (event?.stage !== "dispatched" || event.inboundId !== inboundId) return undefined;
			if (event.error !== DISABLED_MARK) record();
			return event;
		});
		const event = write.immediate();
		if (event?.error === DISABLED_MARK) this.skipDisabledDispatch(eventId);
		return event !== undefined && event.error !== DISABLED_MARK;
	}

	/**
	 * dispatched -> authored, and straight on to `no_report` when the first or last line of the answer is `NO_REPORT` or
	 * `[SILENT]`. Returns `undefined` when the event is gone or no longer waiting for an answer.
	 */
	settleAnswered(eventId: number, answer: string): SettleAnswer | undefined {
		const settled = this.#db.transaction((): SettleAnswer | undefined => {
			const event = this.getEvent(eventId);
			if (event?.stage !== "dispatched") return undefined;
			const report = !isSilentAnswer(answer);
			// An unposted report keeps the mark: its expiry would otherwise run the turn again.
			const mark = report && event.error === DISABLED_MARK ? DISABLED_MARK : null;
			this.#db
				.query("UPDATE monitor_events SET stage = ?, answer = ?, error = ?, updated_at = ? WHERE event_id = ?")
				.run(report ? "authored" : "no_report", this.#redact(answer), mark, this.#clock.now(), eventId);
			const monitor = this.getMonitor(event.monitorId);
			return { event: this.requireEvent(eventId), monitorName: monitor?.name ?? event.monitorId, report };
		})();
		if (settled) this.#emit(eventId);
		return settled;
	}

	/**
	 * admitted|failed -> authored, the stored payload being the answer, for a `verbatim` monitor (no turn, no marker
	 * parsing); an empty payload goes to `no_report`. `opRef` is kept as this attempt's id. With `output` (a cron
	 * command's stdout) the event must instead be `dispatched` under `opRef`, and `output` becomes its payload and answer.
	 * Returns `undefined` when the event is gone or not waiting to run.
	 */
	settleVerbatim(eventId: number, opRef: string, output?: string): SettleAnswer | undefined {
		const settled = this.#db.transaction((): SettleAnswer | undefined => {
			const event = this.getEvent(eventId);
			if (!event) return undefined;
			const waiting =
				output === undefined
					? event.stage === "admitted" || event.stage === "failed"
					: event.stage === "dispatched" && event.inboundId === opRef;
			if (!waiting) return undefined;
			const payload = output === undefined ? (event.payload ?? "") : this.#redact(output);
			const report = payload.trim() !== "";
			const mark = report && event.error === DISABLED_MARK ? DISABLED_MARK : null;
			this.#db
				.query(
					"UPDATE monitor_events SET stage = ?, inbound_id = ?, next_attempt_at = NULL, payload = ?, answer = ?, error = ?, updated_at = ? WHERE event_id = ?",
				)
				.run(report ? "authored" : "no_report", opRef, payload, payload, mark, this.#clock.now(), eventId);
			const monitor = this.getMonitor(event.monitorId);
			return { event: this.requireEvent(eventId), monitorName: monitor?.name ?? event.monitorId, report };
		})();
		if (settled) this.#emit(eventId);
		return settled;
	}

	/**
	 * dispatched|authored -> failed (retry after the backoff) or failed_no_retry once the retries are spent; `retry:
	 * false` (a cron command) ends it as failed_no_retry on the first failure. An `authored` event fails the same way when
	 * its report expired or had nowhere to go (no owner home); the retry re-runs the turn, the terminal failure posts the
	 * notice. A cron command's `authored` event is never retried (that would run the command again), and an event marked
	 * `DISABLED_MARK` is skipped instead of waiting for a retry.
	 */
	settleFailed(
		eventId: number,
		error: string,
		options: { retry?: boolean; minDelayMs?: number; toolsMayHaveRun?: boolean } = {},
	): SettleFailure | undefined {
		const settled = this.#db.transaction((): SettleFailure | undefined => {
			const event = this.getEvent(eventId);
			if (event?.stage !== "dispatched" && event?.stage !== "authored") return undefined;
			const now = this.#clock.now();
			const attempts = event.attempts + 1;
			const monitor = this.getMonitor(event.monitorId);
			const timezone = monitor?.trigger.kind === "cron" ? monitor.trigger.timezone : "UTC";
			const commandRan =
				event.stage === "authored" && monitor?.trigger.kind === "cron" && monitor.trigger.command !== undefined;
			const retry = commandRan ? false : options.retry;
			const backoff = monitorRetryDelayMs({
				error,
				attempts,
				baseBackoffs: RETRY_BACKOFF_MS,
				now,
				timezone,
				...(retry === undefined ? {} : { retry }),
				...(options.minDelayMs === undefined ? {} : { minDelayMs: options.minDelayMs }),
				...(options.toolsMayHaveRun === undefined ? {} : { toolsMayHaveRun: options.toolsMayHaveRun }),
			});
			const dropped = backoff !== undefined && event.error === DISABLED_MARK;
			const stage = backoff === undefined ? "failed_no_retry" : dropped ? "skipped" : "failed";
			this.#db
				.query(
					"UPDATE monitor_events SET stage = ?, attempts = ?, next_attempt_at = ?, error = ?, updated_at = ? WHERE event_id = ?",
				)
				.run(
					stage,
					attempts,
					backoff === undefined || dropped ? null : now + backoff,
					dropped ? DISABLED_MARK : this.#redact(error),
					now,
					eventId,
				);
			return {
				event: this.requireEvent(eventId),
				monitorName: monitor?.name ?? event.monitorId,
				terminal: backoff === undefined,
			};
		})();
		if (settled) this.#emit(eventId);
		return settled;
	}

	attachDelivery(eventId: number, deliveryId: number): void {
		this.#db.query("UPDATE monitor_events SET delivery_id = ? WHERE event_id = ?").run(deliveryId, eventId);
	}

	/** authored -> delivered once the ledger delivery was confirmed; an expired delivery ends the event as failed. */
	reconcileDeliveries(onExpired?: (eventId: number) => void): number {
		const rows = this.#db
			.query(
				"SELECT e.event_id AS event_id, d.state AS state FROM monitor_events e JOIN deliveries d ON d.delivery_id = e.delivery_id WHERE e.stage = 'authored' AND d.state IN ('confirmed','failed_ambiguous','expired')",
			)
			.all() as Array<{ event_id: number; state: string }>;
		const update = this.#db.query(
			"UPDATE monitor_events SET stage = ?, error = ?, updated_at = ? WHERE event_id = ? AND stage = 'authored'",
		);
		for (const row of rows) {
			// With a handler the expired case routes through it (retry/backoff + terminal notice), not the bare update.
			if (row.state === "expired" && onExpired !== undefined) onExpired(row.event_id);
			else {
				const [stage, error] =
					row.state === "confirmed"
						? ["delivered", null]
						: row.state === "failed_ambiguous"
							? ["delivered", "delivery_ambiguous"]
							: ["failed_no_retry", "delivery_expired"];
				update.run(stage, error, this.#clock.now(), row.event_id);
				this.#emit(row.event_id);
			}
		}
		return rows.length;
	}

	/** dispatched -> skipped, for an event marked `DISABLED_MARK` whose run will not happen. */
	skipDisabledDispatch(eventId: number): void {
		const changed = this.#db
			.query(
				"UPDATE monitor_events SET stage = 'skipped', updated_at = ? WHERE event_id = ? AND stage = 'dispatched' AND error = ?",
			)
			.run(this.#clock.now(), eventId, DISABLED_MARK).changes;
		if (changed === 1) this.#emit(eventId);
	}

	/**
	 * Startup: an event marked dispatched whose inbound message was never recorded (the process died in between) goes back
	 * to admitted, or to skipped when marked `DISABLED_MARK`. Events whose inbound row exists are settled by the daemon's
	 * own inbound recovery. Returns how many were admitted again.
	 */
	reconcileDispatched(): number {
		const lost =
			"stage = 'dispatched' AND (inbound_id IS NULL OR inbound_id NOT IN (SELECT platform_message_id FROM inbound))";
		const { skipped, requeued } = this.#db
			.transaction(() => {
				const now = this.#clock.now();
				return {
					skipped: this.#db
						.query(
							`UPDATE monitor_events SET stage = 'skipped', updated_at = ? WHERE ${lost} AND error = ? RETURNING event_id`,
						)
						.all(now, DISABLED_MARK) as Array<{ event_id: number }>,
					requeued: this.#db
						.query(
							`UPDATE monitor_events SET stage = 'admitted', inbound_id = NULL, updated_at = ? WHERE ${lost} RETURNING event_id`,
						)
						.all(now) as Array<{ event_id: number }>,
				};
			})
			.immediate();
		for (const row of [...skipped, ...requeued]) this.#emit(row.event_id);
		return requeued.length;
	}

	close(): void {
		this.#db.close();
	}
}

/** Standalone connection for the CLI: no deliveries, inbound rows only discarded unsent; redacts like the daemon's. */
export function openMonitorLedger(path: string, clock: MonitorClock = { now: () => Date.now() }): MonitorLedger {
	prepareOwnerOnlySqlite(path);
	const db = new Database(path, { create: true, strict: true });
	try {
		db.run("PRAGMA busy_timeout = 5000");
		db.run("PRAGMA trusted_schema = OFF");
		checkSchemaVersion(db);
	} catch (error) {
		db.close();
		throw error;
	}
	db.run("PRAGMA journal_mode = WAL");
	db.run("PRAGMA foreign_keys = ON");
	return new MonitorLedger(db, { clock, redact });
}
