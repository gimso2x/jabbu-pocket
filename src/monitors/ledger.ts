import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { type CronSchedule, parseCron } from "../cron";
import { JumpGuardedClock } from "../ops/heartbeat-clock";
import { redact } from "../redact";
import { prepareOwnerOnlySqlite } from "../sqlite-mode";
import { addMissingColumns, hasMissingColumns } from "../store/db-sending";
import { countIncident, resolveIncidents } from "../store/incidents";
import {
	CHECK_ERROR_ALERT_STREAK,
	type CheckErrorAlert,
	isSilentAnswer,
	type MonitorSettlement,
} from "../store/monitor-settlement";
import { checkSchemaVersion } from "../store/schema-version";
import {
	type Col,
	col,
	expr,
	flag,
	hidden,
	jsonList,
	type RowOf,
	type RowsOf,
	Table,
	type ValuesOf,
} from "../store/table";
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

const storedTrigger: Col<MonitorTrigger | UnsupportedTrigger> = {
	name: "trigger_json",
	ddl: "TEXT NOT NULL",
	read: (cell) => parseStoredTrigger(cell as string),
	write: (trigger) => JSON.stringify(trigger),
};

const MONITORS = new Table("monitors", {
	id: col<string>("TEXT PRIMARY KEY"),
	name: col<string>("TEXT NOT NULL UNIQUE"),
	trigger: storedTrigger,
	instruction: col<string>("TEXT NOT NULL"),
	overlap: col<MonitorOverlap>("TEXT NOT NULL DEFAULT 'queue' CHECK (overlap IN ('skip','queue'))"),
	enabled: { ...flag, ddl: "INTEGER NOT NULL DEFAULT 1" },
	/** Discord channel the answer goes to (top level); null = the owner DM. */
	channel: col<string | null>("TEXT"),
	/** Discord channel that also gets a top-level copy of every settled event; null = no copy. */
	copyChannel: col<string | null>("TEXT"),
	/** omp model id pinned to this monitor's session; null = no pin. */
	model: col<string | null>("TEXT"),
	/** omp thinking level pinned to this monitor's session; null = no pin. */
	thinking: col<MonitorThinking | null>("TEXT"),
	/** `turn`: each fire runs an omp turn; `verbatim` (script only): the payload is posted as the answer, no turn. */
	deliver: col<MonitorDeliver>("TEXT NOT NULL DEFAULT 'turn' CHECK (deliver IN ('turn','verbatim'))"),
	/** Files (inside workspaceDir or the scripts root) re-read into every fire's prompt. */
	procedureFiles: jsonList,
	/** `verbatim` only: the monitor's posted answer carries an owner-only 🔄 새로고침 button that fires it by hand. */
	refreshButton: flag,
	/** Every cron slot at or before the cursor has been claimed or skipped; for scripts, the start of the last check. */
	cursorAt: col<number>("INTEGER NOT NULL"),
	/** Script monitors: the result of the last definitive check (exit 0 = met), or null before the first one. */
	lastScriptState: col<ScriptState | null>("TEXT CHECK (last_script_state IN ('met','unmet'))"),
	/** Script monitors: sha256 of the last met check's stdout — `suppressUnchanged` compares against it. */
	lastOutputHash: col<string | null>("TEXT"),
	/** Script monitors: the last check error, cleared by the next good one. */
	lastCheckError: col<string | null>("TEXT"),
	lastCheckErrorAt: col<number | null>("INTEGER"),
	/** Check errors in a row; the owner is told once when it reaches `CHECK_ERROR_ALERT_STREAK`. */
	checkErrorStreak: col<number>("INTEGER NOT NULL DEFAULT 0"),
	createdAt: col<number>("INTEGER NOT NULL"),
	updatedAt: col<number>("INTEGER NOT NULL"),
});
export type MonitorRow = RowOf<typeof MONITORS>;
/** A raw `monitors` row, read before `toMonitor` parses it (which a corrupt row fails). */
export interface MonitorSql {
	id: string;
	enabled: number;
}
export const toMonitor: (raw: object) => MonitorRow = MONITORS.row;

const NO_CHECK_ERROR = { lastCheckError: null, lastCheckErrorAt: null, checkErrorStreak: 0 };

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

/** The columns a spec fills: an option it leaves out is stored as its default, never kept from the old spec. */
const specValues = (spec: MonitorSpec) => ({
	name: spec.name,
	trigger: spec.trigger,
	instruction: spec.instruction,
	overlap: spec.overlap,
	enabled: spec.enabled,
	channel: spec.channel ?? null,
	copyChannel: spec.copyChannel ?? null,
	model: spec.model ?? null,
	thinking: spec.thinking ?? null,
	deliver: spec.deliver ?? "turn",
	procedureFiles: spec.procedureFiles ?? [],
	refreshButton: spec.refreshButton === true,
});

const EVENTS = new Table("monitor_events", {
	eventId: col<number>("INTEGER PRIMARY KEY AUTOINCREMENT"),
	monitorId: col<string>("TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE"),
	slotAt: col<number>("INTEGER NOT NULL"),
	stage: col<EventStage>(
		"TEXT NOT NULL CHECK (stage IN ('admitted','dispatched','authored','delivered','failed','failed_no_retry','skipped','no_report'))",
	),
	payload: col<string | null>("TEXT"),
	/** Failed attempts so far. */
	attempts: col<number>("INTEGER NOT NULL DEFAULT 0"),
	nextAttemptAt: col<number | null>("INTEGER"),
	inboundId: col<string | null>("TEXT"),
	answer: col<string | null>("TEXT"),
	error: col<string | null>("TEXT"),
	deliveryId: col<number | null>("INTEGER"),
	skippedBy: col<number | null>("INTEGER"),
	manual: flag,
	/** A manual fire from the 새로고침 button: the script or command runs with `JABBU_MONITOR_REFRESH=1`. */
	refresh: flag,
	createdAt: col<number>("INTEGER NOT NULL"),
	updatedAt: col<number>("INTEGER NOT NULL"),
});
export type MonitorEventRow = RowOf<typeof EVENTS>;
type EventValues = ValuesOf<typeof EVENTS>;

const SLOTS = new Table("monitor_slots", {
	monitorId: hidden(col<string>()),
	slotAt: col<number>(),
	state: col<"claimed" | "skipped">(),
	reason: col<string | null>(),
	createdAt: hidden(col<number>()),
});

export type ClaimResult =
	| { status: "admitted" | "skipped_overlap"; event: MonitorEventRow; overlapSkipped: boolean }
	/** `held`: `holdOnOverlap` left the slot unclaimed. `unroutable`: recorded as a skipped slot, no event. */
	| { status: "duplicate" | "missing" | "disabled" | "held" | "unroutable" };

/** What became of a manual script check: dropped as `changed`, recorded without an event (`quiet`), or queued. */
type ManualCheckResult = { status: "changed" } | { status: "quiet" } | { status: "admitted"; event: MonitorEventRow };

export const MONITOR_SCHEMA = `
${MONITORS.create(["last_output_hash"])}
CREATE TABLE IF NOT EXISTS monitor_slots (
	slot_id INTEGER PRIMARY KEY AUTOINCREMENT,
	monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
	slot_at INTEGER NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('claimed','skipped')),
	reason TEXT,
	created_at INTEGER NOT NULL,
	UNIQUE (monitor_id, slot_at)
);
${EVENTS.create()}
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

/** Creates the monitor tables in a database that may predate them (every statement is idempotent, so opening an old
 * ledger only adds what is missing and never touches its rows). Rows that predate a column read null; rows that predate
 * edge triggering start with no observation (null), and monitors that predate verbatim delivery keep running turns. */
export function migrateMonitorSchema(db: Database): void {
	db.run(MONITOR_SCHEMA);
	if (
		!hasMissingColumns(db, "monitors", MONITORS.declared) &&
		!hasMissingColumns(db, "monitor_events", EVENTS.declared)
	)
		return;
	// BEGIN IMMEDIATE, then re-read the columns inside it: two openers on an unmigrated ledger used to race their
	// ADD COLUMNs (`duplicate column name`); now the second waits on the write lock and re-reads, so its adds are no-ops.
	db.transaction(() => {
		addMissingColumns(db, "monitors", MONITORS.declared);
		addMissingColumns(db, "monitor_events", EVENTS.declared);
	}).immediate();
}

/** Events that still owe an authoring turn: a new fire behind them is queued (or skipped, per `overlap`). */
const OWING = "('admitted','dispatched','failed')";
export const HEAD_STAGE_SQL = `SELECT event_id, stage FROM monitor_events WHERE monitor_id = ? AND stage IN ${OWING} ORDER BY event_id LIMIT 1`;
export const PENDING_COUNT_SQL = `SELECT COUNT(*) AS n FROM monitor_events WHERE monitor_id = ? AND stage IN ${OWING}`;
/** `error` of an event the owner turned its monitor off under: it is never run again. No failure text equals it. */
export const DISABLED_MARK = "disabled";
/** The oldest owing event of each monitor. */
const QUEUE_HEADS = `AND stage IN ${OWING} AND event_id = (SELECT MIN(event_id) FROM monitor_events o WHERE o.monitor_id = monitor_events.monitor_id AND o.stage IN ${OWING}) ORDER BY event_id`;
/** Stages of an event waiting to run: queued, or failed and waiting for a retry. */
const WAITING: readonly EventStage[] = ["admitted", "failed"];
/** Newest-first `(stage, attempts)` of one monitor since its last completed success: only what the failure streak reads. */
const STREAK_EVENTS_SQL = `SELECT stage, attempts FROM monitor_events WHERE monitor_id = ? AND stage IN ('failed','failed_no_retry') AND event_id > (SELECT COALESCE(MAX(event_id), 0) FROM monitor_events WHERE monitor_id = ? AND stage IN ('authored','delivered','no_report')) ORDER BY event_id DESC LIMIT ?`;

interface Settled {
	event: MonitorEventRow;
	monitorName: string;
}

export interface SettleFailure extends Settled {
	/** The retry budget is spent: the owner gets one notice. */
	terminal: boolean;
}

export interface SettleAnswer extends Settled {
	/** True when the answer is a report that must be delivered. */
	report: boolean;
}

/** An answered event: a report waits as `authored` for its delivery, anything else ends as `no_report`. */
function answered(event: MonitorEventRow, answer: string, report: boolean): { values: EventValues; report: boolean } {
	// An unposted report keeps the mark: its expiry would otherwise run the turn again.
	const error = report && event.error === DISABLED_MARK ? DISABLED_MARK : null;
	return { values: { stage: report ? "authored" : "no_report", answer, error }, report };
}

/** Durable monitor state (definitions, claimed slots, event pipeline) on any handle: the CLI's own needs no `Store`. */
export class MonitorLedger implements MonitorSettlement {
	readonly #db: Database;
	readonly #monitors: RowsOf<typeof MONITORS>;
	readonly #events: RowsOf<typeof EVENTS>;
	readonly #slots: RowsOf<typeof SLOTS>;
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
		this.#monitors = MONITORS.on(db);
		this.#events = EVENTS.on(db);
		this.#slots = SLOTS.on(db);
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

	#emit(event: MonitorEventRow): void {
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
		return this.#db.transaction(fn).immediate();
	}

	addMonitor(spec: MonitorSpec): MonitorRow {
		if (this.listMonitors().length >= MAX_MONITORS)
			throw new MonitorSpecError(`monitors are capped at ${MAX_MONITORS}; remove one first`);
		this.#requireFreeName(spec.name);
		const now = this.#clock.now();
		const id = `m${randomBytes(4).toString("hex")}`;
		return this.#monitors.insert({ id, ...specValues(spec), cursorAt: now, createdAt: now, updatedAt: now });
	}

	#requireFreeName(name: string): void {
		if (this.getMonitor(name) !== undefined) throw new MonitorSpecError(`monitor name already exists: ${name}`);
	}

	/** By id or exact name. */
	getMonitor(idOrName: string): MonitorRow | undefined {
		return this.#monitors.get({}, "AND (id = ?1 OR name = ?1) ORDER BY id = ?1 DESC", idOrName);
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
		for (const event of skipped) this.#emit(event);
		return this.requireMonitor(id);
	}

	/** `updateMonitor`'s writes; returns the events it skipped. */
	#writeMonitor(id: string, spec: MonitorSpec): MonitorEventRow[] {
		const current = this.requireMonitor(id);
		if (spec.name !== current.name) this.#requireFreeName(spec.name);
		const updatedAt = this.#clock.now();
		const retriggered = JSON.stringify(spec.trigger) !== JSON.stringify(current.trigger);
		const resetCursor = retriggered || (spec.enabled && !current.enabled);
		const reset = resetCursor ? { cursorAt: updatedAt, lastScriptState: null, lastOutputHash: null } : {};
		this.#monitors.update({ id }, { ...specValues(spec), ...reset, updatedAt });
		// Open incidents and check error streak end when a monitor is turned off or on or its trigger changes: a turn that
		// failed while the monitor was off must not silence the first failure after it is back on.
		if (!spec.enabled || !current.enabled || retriggered) this.#closeIncidents(id);
		// Only the owner turning it off drops work: a spent one-shot (already off) keeps its retry through later edits.
		if (spec.enabled || !current.enabled) return [];
		// Fires already queued must not run later (one-shot disables go through setEnabled).
		const off = { stage: "skipped", nextAttemptAt: null, error: DISABLED_MARK, updatedAt } as const;
		const waiting = this.#events.pluck<number>("event_id", { monitorId: id, stage: WAITING });
		const queued = waiting.flatMap((eventId) => this.#events.patch({ eventId }, off));
		// A run already started finishes, but is not run again after a failure or restart.
		this.#events.update({ monitorId: id, stage: ["dispatched", "authored"] }, { error: DISABLED_MARK });
		// A prompt recorded but not sent would still run once its hold, freeze or drain ends.
		const unsent = this.#discardUnsentPrompts(id).flatMap((inboundId) =>
			this.#events.patch({ monitorId: id, inboundId, stage: "dispatched" }, { stage: "skipped", updatedAt }),
		);
		return [...queued, ...unsent];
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
			const removed = this.#monitors.remove({ id }) === 1;
			// monitor_incidents has no FK (the table predates cascades), so it is cleaned here.
			if (removed) this.#db.query("DELETE FROM monitor_incidents WHERE monitor_id = ?").run(id);
			return removed;
		});
		return remove.immediate();
	}

	/** With `ifStillAt`, the cursor advances only when the stored one still equals it — a concurrent edit's reset wins. */
	setCursor(id: string, at: number, ifStillAt?: number): void {
		this.#monitors.update({ id, ...(ifStillAt === undefined ? {} : { cursorAt: ifStillAt }) }, { cursorAt: at });
	}

	setEnabled(id: string, enabled: boolean): void {
		this.#monitors.update({ id }, { enabled, updatedAt: this.#clock.now() });
		// Like `updateMonitor`: turning a monitor off or on closes its open incidents.
		this.#closeIncidents(id);
	}

	#closeIncidents(id: string): void {
		this.#monitors.update({ id }, NO_CHECK_ERROR);
		this.resolveMonitorIncidents(id);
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

	#owedHead(monitorId: string): { event_id: number; stage: string } | null {
		return this.#db.query<{ event_id: number; stage: string }, [string]>(HEAD_STAGE_SQL).get(monitorId);
	}

	/** Stage of the oldest event that still owes an authoring turn (`failed` = waiting for its retry); `undefined` when none does. */
	owedHeadStage(monitorId: string): string | undefined {
		return this.#owedHead(monitorId)?.stage;
	}

	/** Running cron commands (`commands`, opRef `…:verbatim`) or running turns: each has its own dispatch cap. */
	countDispatched(commands: boolean): number {
		const kind = "AND (COALESCE(inbound_id, '') LIKE '%:verbatim') = ?";
		return this.#events.count({ stage: "dispatched" }, kind, commands ? 1 : 0);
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
		const { monitorId, slotAt, forceSkipReason, manual = false, refresh = false } = input;
		const claim = this.transaction((): ClaimResult => {
			const monitor = this.getMonitor(monitorId);
			if (!monitor) return { status: "missing" };
			if (!monitor.enabled && !manual) return { status: "disabled" };
			const now = this.#clock.now();
			const slot = { monitorId: monitor.id, slotAt };
			const claimed = { ...slot, state: "claimed", createdAt: now } as const;
			if (this.#slots.insertOr("ON CONFLICT DO NOTHING", claimed) === undefined) return { status: "duplicate" };
			const predecessor = this.#owedHead(monitor.id);
			const backlogFull = this.pendingEventCount(monitor.id) >= MONITOR_BACKLOG_MAX;
			const running = predecessor !== null && predecessor.stage !== "failed";
			// The overlap rule apart from a forced skip, so a caller can tell a check the agent never saw (overlap)
			// from one the script itself suppressed (force skip): the two skips have opposite edge semantics.
			const overlapSkipped = !manual && (backlogFull || (monitor.overlap === "skip" && running));
			if (overlapSkipped && input.holdOnOverlap === true) {
				this.#slots.remove(slot);
				return { status: "held" };
			}
			const skip = forceSkipReason !== undefined || overlapSkipped;
			const payload = forceSkipReason === undefined ? input.payload : `${forceSkipReason}\n${input.payload ?? ""}`;
			const event = this.#events.insert({
				...slot,
				stage: skip ? "skipped" : "admitted",
				payload: payload === undefined ? null : this.#redact(payload),
				skippedBy: skip ? (predecessor?.event_id ?? null) : null,
				manual,
				refresh,
				createdAt: now,
				updatedAt: now,
			});
			return { status: skip ? "skipped_overlap" : "admitted", event, overlapSkipped };
		});
		if ("event" in claim) this.#emit(claim.event);
		return claim;
	}

	/** The monitor a check ran for; `undefined` when it was removed, switched or given another trigger meanwhile. */
	#unedited(id: string, ran: { trigger: MonitorRow["trigger"]; enabled: boolean }): MonitorRow | undefined {
		const monitor = this.getMonitor(id);
		const same = monitor?.enabled === ran.enabled && JSON.stringify(monitor.trigger) === JSON.stringify(ran.trigger);
		return same ? monitor : undefined;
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
		const { outcome, hash, slotAt } = input;
		const ran = { trigger: input.ranTrigger, enabled: true };
		// An `error` check only bumps a streak, so its staleness check stays outside the transaction. A definitive check's staleness check lives inside it: an edit landing between the outer read and the transaction opens must not slip a stale result in.
		if (outcome === "error") {
			if (this.#unedited(input.monitorId, ran) !== undefined)
				this.recordCheckError(input.monitorId, input.error ?? "script check failed");
			return undefined;
		}
		return this.transaction((): ClaimResult | undefined => {
			// A result whose monitor was edited while it ran is dropped; compared against the re-read trigger here, inside the atomic section, so the edit cannot land in between.
			const monitor = this.#unedited(input.monitorId, ran);
			if (monitor?.trigger.kind !== "script") return undefined;
			const { id, lastScriptState, lastOutputHash } = monitor;
			this.clearCheckError(id);
			const met = outcome === "met";
			const { fire = "edge", once = false } = monitor.trigger;
			const unchanged = monitor.trigger.suppressUnchanged === true && met && lastOutputHash === hash;
			const forceSkipReason = input.suppressReason ?? (unchanged ? `no_change:${(hash ?? "").slice(0, 8)}` : undefined);
			// The hash persists with the state before calling the agent: an agent failure never repeats one change.
			// met keeps its hash (or the previous one), unmet clears it. An `error` check returned above.
			this.#monitors.update(
				{ id },
				{ lastScriptState: outcome, lastOutputHash: met ? (hash ?? lastOutputHash) : null },
			);
			if (!met || (fire === "edge" && lastScriptState === "met")) return undefined;
			// Queued fires would all run at once when the owner first writes. A `once` monitor's only fire waits instead.
			if (input.noOwnerHome === true && monitor.channel === null && !once && forceSkipReason === undefined) {
				this.recordSkippedSlot(id, slotAt, "unroutable");
				return { status: "unroutable" };
			}
			const claim = this.claimSlot({ monitorId: id, slotAt, payload: input.payload, forceSkipReason });
			// A skipped check never reached the agent: its output is not "seen" (else the next identical one is
			// `no_change`), and its edge stays armed (else the condition's fire is lost until it flips unmet and
			// back). An overlap skip restores for any fire, even when the check was also suppressed (r65 F2); a forced
			// skip alone (wake gate, no_change) restores only for `edge` — for `every` the gated check still records
			// the met state and hash.
			if (claim.status === "skipped_overlap" && (claim.overlapSkipped || fire === "edge"))
				this.#monitors.update({ id }, { lastOutputHash, lastScriptState });
			// A one-shot is spent only by a fire the agent actually saw: a skipped check — overlap or forced —
			// leaves the monitor enabled.
			if (once && claim.status === "admitted") this.setEnabled(id, false);
			return claim;
		});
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
	recordCheckError(monitorId: string, rawError: string): number {
		return this.transaction((): number => {
			const now = this.#clock.now();
			const error = this.#redact(rawError);
			// Only the columns needed are read: a monitor whose stored trigger does not parse counts its errors too.
			const failed = { lastCheckError: error, lastCheckErrorAt: now, checkErrorStreak: expr("check_error_streak + 1") };
			if (this.#monitors.update({ id: monitorId, enabled: true }, failed) === 0) return 0;
			const [streak = 0] = this.#monitors.pluck<number>("check_error_streak", { id: monitorId });
			if (streak !== CHECK_ERROR_ALERT_STREAK) return streak;
			if (this.#canAlert?.(monitorId) === false) {
				this.#monitors.update({ id: monitorId }, { checkErrorStreak: streak - 1 });
				return streak - 1;
			}
			const { notify, count } = this.recordMonitorIncident(monitorId, `check_error: ${error}`, now);
			const [monitorName = monitorId] = this.#monitors.pluck("name", { id: monitorId });
			if (notify) this.#onCheckErrorAlert?.({ monitorId, monitorName, error, streak, count });
			return streak;
		});
	}

	/** A good check or a started watch: an error streak ends (columns cleared) and the monitor's open incidents resolve. */
	clearCheckError(monitorId: string): void {
		const cleared = this.#monitors.update({ id: monitorId }, NO_CHECK_ERROR, "AND check_error_streak > 0");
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
		const skipped = { monitorId, state: "skipped", createdAt: this.#clock.now() } as const;
		return this.transaction(
			() =>
				slots.filter(
					({ slotAt, reason }) =>
						this.#slots.insertOr("ON CONFLICT DO NOTHING", { ...skipped, slotAt, reason }) !== undefined,
				).length,
		);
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
		return this.transaction((): ManualCheckResult => {
			const { ran, outcome, unseen, hash = null, refresh = false } = input;
			const monitor = this.#unedited(ran.id, ran);
			if (monitor?.trigger.kind !== "script") return { status: "changed" };
			const { id } = monitor;
			this.clearCheckError(id);
			const { fire = "edge" } = monitor.trigger;
			const unmet = outcome === "unmet";
			const edgeKept = unseen === "frozen" || (unseen === "wake_gate" && fire === "edge");
			if (unmet || !edgeKept)
				this.#monitors.update({ id }, { lastScriptState: outcome, lastOutputHash: unmet ? null : hash });
			if (unmet || unseen === "empty" || unseen === "wake_gate") return { status: "quiet" };
			return { status: "admitted", event: this.admitManual(id, input.payload, { refresh }) };
		});
	}

	/** Manual fire (`monitors test`, or the 새로고침 button with `refresh`): never skipped by overlap and never collides with a real slot. */
	admitManual(monitorId: string, payload?: string, options: { refresh?: boolean } = {}): MonitorEventRow {
		for (let slotAt = this.#clock.now(); ; slotAt += 1) {
			const claim = this.claimSlot({ monitorId, slotAt, payload, manual: true, refresh: options.refresh ?? false });
			if (claim.status === "missing") throw new Error(`monitor not found: ${monitorId}`);
			if ("event" in claim) return claim.event;
		}
	}

	listSlots(monitorId: string): RowOf<typeof SLOTS>[] {
		return this.#slots.list({ monitorId }, "ORDER BY slot_at");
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
		const fired = "AND stage <> 'skipped' AND created_at >= ? ORDER BY created_at";
		return this.#events.pluck<number>("created_at", { monitorId }, fired, since);
	}

	// ---- events ----

	getEvent(eventId: number): MonitorEventRow | undefined {
		return this.#events.get({ eventId });
	}

	listEvents(filter: { monitorId?: string; stage?: EventStage } = {}): MonitorEventRow[] {
		return this.#events.list({ monitorId: filter.monitorId, stage: filter.stage }, "ORDER BY event_id");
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
		const heads = this.#events.list({}, QUEUE_HEADS);
		// A failed event retries only once its backoff has really passed: a forward wall step must not end it early, and a
		// backward step must not extend it (r50 F3b). Both stamps are written by the same failure, so their difference is
		// the backoff whatever the wall clock did since.
		const { elapsed } = this.#guard.guard(now, this.#clock);
		const isDue = (e: MonitorEventRow) =>
			e.stage === "admitted" ||
			(e.stage === "failed" && elapsed.since(e.updatedAt) >= (e.nextAttemptAt ?? 0) - e.updatedAt);
		return heads.filter(isDue);
	}

	/** Moves one event on if it still matches `from`, and tells the observers; false when it had moved on already. */
	#move(from: Partial<MonitorEventRow> | { eventId: number; stage: readonly EventStage[] }, to: EventValues): boolean {
		const [event] = this.#events.patch(from, { ...to, updatedAt: this.#clock.now() });
		if (event !== undefined) this.#emit(event);
		return event !== undefined;
	}

	/** admitted|failed -> skipped with a reason in `error` (a fire the freeze switch held back); false when it moved on. */
	skipEvent(eventId: number, reason: string): boolean {
		return this.#move({ eventId, stage: WAITING }, { stage: "skipped", nextAttemptAt: null, error: reason });
	}

	/** admitted|failed -> dispatched, remembering the inbound message id of this attempt. */
	markDispatched(eventId: number, inboundId: string): boolean {
		return this.#move({ eventId, stage: WAITING }, { stage: "dispatched", inboundId, nextAttemptAt: null });
	}

	/**
	 * Runs `record` (the prompt's insert) in the write transaction that finds the event still waiting for `inboundId`, so
	 * a monitor turned off or removed since the dispatch mark sends nothing. False when nothing was recorded.
	 */
	recordPrompt(eventId: number, inboundId: string, record: () => void): boolean {
		const write = this.#db.transaction((): MonitorEventRow | undefined => {
			const event = this.#events.get({ eventId, inboundId, stage: "dispatched" });
			if (event !== undefined && event.error !== DISABLED_MARK) record();
			return event;
		});
		const event = write.immediate();
		if (event?.error === DISABLED_MARK) this.skipDisabledDispatch(eventId);
		return event !== undefined && event.error !== DISABLED_MARK;
	}

	/**
	 * Settles one event that still matches `from`: `decide` answers the values to write from the row read in the same
	 * transaction, and `now` is the stamp the write gets. The observers hear of it once committed.
	 */
	#settle<T extends { values: EventValues }>(
		eventId: number,
		from: { stage: readonly EventStage[]; inboundId?: string },
		decide: (event: MonitorEventRow, monitor: MonitorRow | undefined, now: number) => T,
	): (Omit<T, "values"> & Settled) | undefined {
		const settled = this.transaction(() => {
			const before = this.#events.get({ eventId, ...from });
			if (before === undefined) return undefined;
			const monitor = this.getMonitor(before.monitorId);
			const now = this.#clock.now();
			const { values, ...outcome } = decide(before, monitor, now);
			const [event] = this.#events.patch({ eventId }, { ...values, updatedAt: now });
			if (event === undefined) throw new Error(`event not found: ${eventId}`);
			return { ...outcome, event, monitorName: monitor?.name ?? event.monitorId };
		});
		if (settled) this.#emit(settled.event);
		return settled;
	}

	/**
	 * dispatched -> authored, and straight on to `no_report` when the first or last line of the answer is `NO_REPORT` or
	 * `[SILENT]`. Returns `undefined` when the event is gone or no longer waiting for an answer.
	 */
	settleAnswered(eventId: number, answer: string): SettleAnswer | undefined {
		return this.#settle(eventId, { stage: ["dispatched"] }, (event) =>
			answered(event, this.#redact(answer), !isSilentAnswer(answer)),
		);
	}

	/**
	 * admitted|failed -> authored, the stored payload being the answer, for a `verbatim` monitor (no turn, no marker
	 * parsing); an empty payload goes to `no_report`. `opRef` is kept as this attempt's id. With `output` (a cron
	 * command's stdout) the event must instead be `dispatched` under `opRef`, and `output` becomes its payload and answer.
	 * Returns `undefined` when the event is gone or not waiting to run.
	 */
	settleVerbatim(eventId: number, opRef: string, output?: string): SettleAnswer | undefined {
		const from = output === undefined ? { stage: WAITING } : { stage: ["dispatched"] as const, inboundId: opRef };
		return this.#settle(eventId, from, (event) => {
			const payload = output === undefined ? (event.payload ?? "") : this.#redact(output);
			const { values, report } = answered(event, payload, payload.trim() !== "");
			return { values: { ...values, payload, inboundId: opRef, nextAttemptAt: null }, report };
		});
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
		return this.#settle(eventId, { stage: ["dispatched", "authored"] }, (event, monitor, now) => {
			const attempts = event.attempts + 1;
			const cron = monitor?.trigger.kind === "cron" ? monitor.trigger : undefined;
			const commandRan = event.stage === "authored" && cron?.command !== undefined;
			const backoff = monitorRetryDelayMs({
				error,
				attempts,
				baseBackoffs: RETRY_BACKOFF_MS,
				now,
				timezone: cron === undefined ? "UTC" : cron.timezone,
				...options,
				...(commandRan ? { retry: false } : {}),
			});
			const ended = { attempts, nextAttemptAt: null, error: this.#redact(error) };
			if (backoff === undefined) return { values: { ...ended, stage: "failed_no_retry" }, terminal: true };
			if (event.error === DISABLED_MARK)
				return { values: { ...ended, stage: "skipped", error: DISABLED_MARK }, terminal: false };
			return { values: { ...ended, stage: "failed", nextAttemptAt: now + backoff }, terminal: false };
		});
	}

	attachDelivery(eventId: number, deliveryId: number): void {
		this.#events.update({ eventId }, { deliveryId });
	}

	/** authored -> delivered once the ledger delivery was confirmed; an expired delivery ends the event as failed. */
	reconcileDeliveries(onExpired?: (eventId: number) => void): number {
		const ends = {
			confirmed: { stage: "delivered", error: null },
			failed_ambiguous: { stage: "delivered", error: "delivery_ambiguous" },
			expired: { stage: "failed_no_retry", error: "delivery_expired" },
		} as const;
		const rows = this.#db
			.query(
				"SELECT e.event_id AS eventId, d.state AS state FROM monitor_events e JOIN deliveries d ON d.delivery_id = e.delivery_id WHERE e.stage = 'authored' AND d.state IN ('confirmed','failed_ambiguous','expired')",
			)
			.all() as Array<{ eventId: number; state: keyof typeof ends }>;
		for (const { eventId, state } of rows) {
			// With a handler the expired case routes through it (retry/backoff + terminal notice), not the bare update.
			if (state === "expired" && onExpired !== undefined) onExpired(eventId);
			else this.#move({ eventId, stage: "authored" }, ends[state]);
		}
		return rows.length;
	}

	/** dispatched -> skipped, for an event marked `DISABLED_MARK` whose run will not happen. */
	skipDisabledDispatch(eventId: number): void {
		this.#move({ eventId, stage: "dispatched", error: DISABLED_MARK }, { stage: "skipped" });
	}

	/**
	 * Startup: an event marked dispatched whose inbound message was never recorded (the process died in between) goes back
	 * to admitted, or to skipped when marked `DISABLED_MARK`. Events whose inbound row exists are settled by the daemon's
	 * own inbound recovery. Returns how many were admitted again.
	 */
	reconcileDispatched(): number {
		const lost = "AND (inbound_id IS NULL OR inbound_id NOT IN (SELECT platform_message_id FROM inbound))";
		const reconcile = this.#db.transaction(() => {
			const updatedAt = this.#clock.now();
			const off = { stage: "dispatched", error: DISABLED_MARK } as const;
			const skipped = this.#events.patch(off, { stage: "skipped", updatedAt }, lost);
			const again = { stage: "admitted", inboundId: null, updatedAt } as const;
			return { skipped, requeued: this.#events.patch({ stage: "dispatched" }, again, lost) };
		});
		const { skipped, requeued } = reconcile.immediate();
		for (const event of [...skipped, ...requeued]) this.#emit(event);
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
