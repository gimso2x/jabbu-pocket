import type { Database } from "bun:sqlite";
import type { BranchRule } from "../config";
import { TASK_RISKS, type TaskRisk } from "../lane-meta-deps";
import type { NewTaskSpec } from "./docs";
import { parseObject } from "./task-json";

export const QUEUE_SOURCES = ["manual", "retro", "monitor"] as const;
export type QueueSource = (typeof QUEUE_SOURCES)[number];
export const QUEUE_STATUSES = ["queued", "needs_approval", "dispatching", "dispatched", "failed", "cancelled"] as const;
export type QueueStatus = (typeof QUEUE_STATUSES)[number];

/** The queue's bounds: how much may wait, how fast an automatic source may fill it, and when a retry is due. */
export const QUEUE_LIMITS = {
	maxActive: 50,
	dailyAutoPerSource: 3,
	failedCooldownMs: 24 * 60 * 60_000,
	doneCooldownMs: 60 * 60_000,
	staleClaimMs: 5 * 60_000,
	circuitFailures: 3,
	backoffBaseMs: 5 * 60_000,
	maxBackoffMs: 6 * 60 * 60_000,
	ttlHours: { manual: 72, retro: 48, monitor: 48 },
} as const;

/** The dispatchable spec a queued row carries (`spec_json`): the tool argument and the brief the worker gets. */
export interface QueueSpecJson {
	spec: NewTaskSpec;
	task: string;
	requestedHost?: string;
	workerKind?: "agy";
}

export interface QueueRow {
	queueId: string;
	campaignId: string | null;
	dedupeKey: string | null;
	title: string;
	risk: TaskRisk;
	priority: number;
	repo: string;
	originKey: string;
	threadRef: string;
	/** `null` when the stored JSON is damaged (the row stays readable). */
	spec: QueueSpecJson | null;
	source: QueueSource;
	status: QueueStatus;
	attempts: number;
	maxAttempts: number;
	lastError: string | null;
	taskId: string | null;
	claimedAt: number | null;
	expiresAt: number;
	createdAt: number;
	updatedAt: number;
	nextTryAt: number;
}

export interface QueueEnqueueInput {
	rawSpec: unknown;
	/** The worker brief that goes with the spec; masked here, so the row and the cards never carry a secret. */
	task: string;
	originKey: string;
	threadRef?: string;
	source?: QueueSource;
	dedupeKey?: string;
	priority?: number;
	campaignId?: string;
	ttlHours?: number;
	requestedHost?: string;
	workerKind?: "agy";
}

/** `homeDir` judges the repo's secrets path; `ownerApproved` means the owner asked for this exact work in this turn. */
export interface QueueEnqueueDeps {
	homeDir: string;
	workspaceDir?: string;
	branchRules?: readonly BranchRule[];
	ownerApproved?: boolean;
	extraDenyCommands?: readonly string[];
	extraForbiddenPaths?: readonly string[];
}

export type QueueEnqueueResult =
	| { kind: "queued"; row: QueueRow; note?: string }
	| { kind: "needs_approval"; row: QueueRow; reasons: string[] }
	| { kind: "duplicate"; row: QueueRow }
	| { kind: "cooldown"; row: QueueRow; until: number }
	| { kind: "refused"; reasons: string[] };

export type QueueClaimResult = { kind: "claimed"; row: QueueRow } | { kind: "empty" } | { kind: "circuit_open" };

export interface QueueReconcileResult {
	dispatched: number;
	requeued: number;
	failed: number;
	kept: number;
}

export interface QueueState {
	circuitOpen: boolean;
	consecutiveFailures: number;
	circuitOpenedAt: number | null;
}

export class QueueError extends Error {}

/** What the queue needs to run over a handle: the clock and bot zone, a read-only flag, and where a broken row warns. */
export interface QueueOptions {
	clock: { now(): number };
	timezone: string;
	readonly?: boolean;
	log?: { warn(event: string, fields?: Record<string, unknown>): void };
}

/** A row as {@link COLUMNS} selects it: camelCase columns, with `spec` and the risk class still raw. */
export type RawQueueRow = Omit<QueueRow, "risk" | "spec"> & { risk: string; specJson: string };
export const COLUMNS = `queue_id AS queueId, campaign_id AS campaignId, dedupe_key AS dedupeKey, title, risk, priority, repo,
	origin_key AS originKey, thread_ref AS threadRef, spec_json AS specJson, source, status, attempts,
	max_attempts AS maxAttempts, last_error AS lastError, task_id AS taskId, claimed_at AS claimedAt,
	expires_at AS expiresAt, created_at AS createdAt, updated_at AS updatedAt, next_try_at AS nextTryAt`;
export const ACTIVE = "('queued','needs_approval','dispatching')";
export const EXPIRE = `UPDATE task_queue SET status = 'cancelled', last_error = 'expired', updated_at = ?
	WHERE status IN ('queued','needs_approval') AND expires_at <= ?`;
export const CANDIDATES = `SELECT ${COLUMNS} FROM task_queue WHERE status = 'queued' AND next_try_at <= ? AND expires_at > ?
	ORDER BY priority DESC, created_at ASC LIMIT 10`;
export const CLAIM =
	"UPDATE task_queue SET status = 'dispatching', claimed_at = ?, updated_at = ? WHERE queue_id = ? AND status = 'queued'";
export const SET_DISPATCHED = "UPDATE task_queue SET status = 'dispatched', updated_at = ? WHERE queue_id = ?";
export const MOVE = "UPDATE task_queue SET status = ?, updated_at = ? WHERE queue_id = ?";
export const DISPATCH = "UPDATE task_queue SET status = 'dispatched', task_id = ?, updated_at = ? WHERE queue_id = ?";
export const FAIL_INTERRUPTED = `UPDATE task_queue SET status = 'failed', last_error = 'dispatch interrupted',
	updated_at = ? WHERE queue_id = ?`;
export const REQUEUE_INTERRUPTED = `UPDATE task_queue SET status = 'queued', claimed_at = NULL, next_try_at = ?,
	last_error = 'dispatch interrupted', updated_at = ? WHERE queue_id = ?`;
export const BUSY_REPO = "SELECT COUNT(*) AS n FROM task_queue WHERE status = 'dispatching' AND repo = ?";
export const AUTO_BUSY = "SELECT COUNT(*) AS n FROM task_queue WHERE status = 'dispatching' AND source <> 'manual'";
export const TODAY = "SELECT COUNT(*) AS n FROM task_queue WHERE source = ? AND queue_id LIKE ?";
export const NEXT_ID = "SELECT MAX(CAST(substr(queue_id, ?) AS INTEGER)) AS last FROM task_queue WHERE queue_id LIKE ?";
export const SET_STATE = `INSERT INTO task_queue_state (key, value, updated_at) VALUES (?, ?, ?)
	ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`;

export const rank = (risk: TaskRisk): number => TASK_RISKS.indexOf(risk);
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** `spec_json` as a `QueueSpecJson`; null when it is not a JSON object with the spec/brief pair. */
export function parseSpecJson(json: string): QueueSpecJson | null {
	const value = parseObject<QueueSpecJson>(json);
	if (value === null) return null;
	const { task, spec } = value as { task?: unknown; spec?: unknown };
	return typeof task === "string" && typeof spec === "object" && spec !== null ? value : null;
}

/** A selected row as a `QueueRow`: the risk class falls back to `L0` and a damaged `spec_json` to null. */
export function asRow(raw: RawQueueRow): QueueRow {
	const { specJson, ...rest } = raw;
	const risk = (TASK_RISKS as readonly string[]).includes(rest.risk) ? (rest.risk as TaskRisk) : "L0";
	return { ...rest, risk, spec: parseSpecJson(specJson) };
}

export function queueRows(db: Database, sql: string, ...params: (string | number)[]): QueueRow[] {
	return (db.query(sql).all(...params) as RawQueueRow[]).map(asRow);
}

export function queueRow(db: Database, sql: string, ...params: (string | number)[]): QueueRow | undefined {
	const row = db.query(sql).get(...params) as RawQueueRow | null;
	return row === null ? undefined : asRow(row);
}

export function queueRun(db: Database, sql: string, ...params: (string | number | null)[]): number {
	return db.query(sql).run(...params).changes;
}

export function queueCount(db: Database, sql: string, ...params: (string | number)[]): number {
	return (db.query(sql).get(...params) as { n: number } | null)?.n ?? 0;
}

/** One integer of the circuit breaker's `task_queue_state`; null when the key was never written. */
export function stateValue(db: Database, key: string): number | null {
	const row = db.query("SELECT value FROM task_queue_state WHERE key = ?").get(key) as { value: number } | null;
	return row?.value ?? null;
}

export function setState(db: Database, key: string, value: number, at: number): void {
	queueRun(db, SET_STATE, key, value, at);
}

/** The task's status and close time when the ledger table exists and holds the row; `undefined` otherwise. */
export function taskRowOf(
	db: Database,
	taskId: string,
): { status: string; closedAt: number | null; updatedAt: number } | undefined {
	if (db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get() === null) return undefined;
	const row = db.query("SELECT status, closed_at, updated_at FROM tasks WHERE task_id = ?").get(taskId) as {
		status: string;
		closed_at: number | null;
		updated_at: number;
	} | null;
	return row === null ? undefined : { status: row.status, closedAt: row.closed_at, updatedAt: row.updated_at };
}

/** The duplicate/cooldown answer a `dedupeKey` already earns; `undefined` when it may be queued again. */
export function dedupeBlocker(db: Database, key: string | null, now: number): QueueEnqueueResult | undefined {
	if (key === null) return undefined;
	const active = queueRow(
		db,
		`SELECT ${COLUMNS} FROM task_queue WHERE dedupe_key = ? AND status IN ${ACTIVE} ORDER BY created_at DESC LIMIT 1`,
		key,
	);
	if (active !== undefined) return { kind: "duplicate", row: active };
	const failed = queueRow(
		db,
		`SELECT ${COLUMNS} FROM task_queue WHERE dedupe_key = ? AND status = 'failed' AND updated_at > ?
			ORDER BY updated_at DESC LIMIT 1`,
		key,
		now - QUEUE_LIMITS.failedCooldownMs,
	);
	if (failed !== undefined)
		return { kind: "cooldown", row: failed, until: failed.updatedAt + QUEUE_LIMITS.failedCooldownMs };
	const sent = queueRow(
		db,
		`SELECT ${COLUMNS} FROM task_queue WHERE dedupe_key = ? AND status = 'dispatched' AND task_id IS NOT NULL
			ORDER BY updated_at DESC LIMIT 1`,
		key,
	);
	const task = sent === undefined || sent.taskId === null ? undefined : taskRowOf(db, sent.taskId);
	if (sent === undefined || task === undefined) return undefined;
	if (task.status === "working" || task.status === "blocked" || task.status === "review")
		return { kind: "duplicate", row: sent };
	const closedAt = task.closedAt ?? task.updatedAt;
	return closedAt > now - QUEUE_LIMITS.doneCooldownMs
		? { kind: "cooldown", row: sent, until: closedAt + QUEUE_LIMITS.doneCooldownMs }
		: undefined;
}
