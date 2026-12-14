import type { Database } from "bun:sqlite";
import { secretsCwdProblem } from "../dispatch/secrets-cwd";
import { redact } from "../redact";
import { scanHandoffBrief } from "../safety/handoff-risk";
import { localDay } from "../time";
import { resolveTaskBase } from "./base-ref";
import { resolveTaskBranch } from "./branch";
import { parseTaskSpecInput, type TaskSpecInput } from "./docs";
import { writeTx } from "./ledger-schema";
import { scopeRiskFloor, shownHits } from "./protected-paths";
import {
	ACTIVE,
	AUTO_BUSY,
	BUSY_REPO,
	CANDIDATES,
	CLAIM,
	COLUMNS,
	DISPATCH,
	EXPIRE,
	FAIL_INTERRUPTED,
	MOVE,
	messageOf,
	NEXT_ID,
	QUEUE_LIMITS,
	QUEUE_SOURCES,
	type QueueClaimResult,
	type QueueEnqueueDeps,
	type QueueEnqueueInput,
	type QueueEnqueueResult,
	QueueError,
	type QueueOptions,
	type QueueReconcileResult,
	type QueueRow,
	type QueueSpecJson,
	type QueueState,
	type QueueStatus,
	queueCount,
	queueRow,
	queueRows,
	queueRun,
	REQUEUE_INTERRUPTED,
	rank,
	SET_DISPATCHED,
	setState,
	stateValue,
	TODAY,
} from "./queue-records";
import { applyRiskFloor } from "./risk-floor";

export type {
	QueueClaimResult,
	QueueEnqueueDeps,
	QueueEnqueueInput,
	QueueEnqueueResult,
	QueueReconcileResult,
	QueueRow,
	QueueSource,
	QueueState,
	QueueStatus,
} from "./queue-records";
export { QUEUE_LIMITS, QUEUE_SOURCES, QUEUE_STATUSES, QueueError } from "./queue-records";

/** The durable backlog queue over `task_queue` (migrated by `migrateTaskSchema`): one immediate transaction per write, instants from the injected clock, calendar days from the bot zone, and every write refused on a read-only handle. */
export class TaskQueue {
	readonly #db: Database;
	readonly #clock: { now(): number };
	readonly #timezone: string;
	readonly #readonly: boolean;
	readonly #log: { warn(event: string, fields?: Record<string, unknown>): void } | undefined;

	constructor(db: Database, options: QueueOptions) {
		this.#db = db;
		this.#clock = options.clock;
		this.#timezone = options.timezone;
		this.#readonly = options.readonly === true;
		this.#log = options.log;
	}

	/** Validates a tool argument into the queue (risk floored by keywords, high-risk scan and protected scope paths); an L3+ or high-risk brief waits for the owner card, and a duplicate, cooled-down key, full queue or spent daily allowance answers with the row that caused it. */
	enqueue(input: QueueEnqueueInput, deps: QueueEnqueueDeps): QueueEnqueueResult {
		this.#writable("enqueue");
		const refuse = (reasons: string[]): QueueEnqueueResult => ({ kind: "refused", reasons: reasons.map(redact) });
		let parsed: TaskSpecInput;
		try {
			parsed = parseTaskSpecInput(input.rawSpec);
		} catch (error) {
			return refuse([messageOf(error)]);
		}
		if (parsed.kind !== "new") return refuse(["큐에는 새 작업만 넣습니다(재개 id는 거치지 않습니다)"]);
		const spec = parsed.spec;
		const task = redact(input.task).trim();
		const source = input.source ?? "manual";
		const priority = input.priority ?? 50;
		const ttlHours = input.ttlHours ?? QUEUE_LIMITS.ttlHours[source];
		if (task === "") return refuse(["task(작업 지시)가 비어 있습니다"]);
		if (!QUEUE_SOURCES.includes(source)) return refuse(["source가 manual·retro·monitor가 아닙니다"]);
		if (!Number.isInteger(priority) || priority < 0 || priority > 100) return refuse(["priority는 0~100 정수입니다"]);
		if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > 168) return refuse(["ttlHours는 1~168 정수입니다"]);
		const host = input.requestedHost === undefined ? "" : redact(input.requestedHost).trim();
		const requestedHost = host === "" ? undefined : host;
		const texts = [spec.title, spec.goal, ...spec.scope, spec.background ?? "", spec.assumptions ?? ""];
		const topics = texts.filter((text) => text.trim() !== "");
		const floored = applyRiskFloor(spec.risk, topics);
		const scan = scanHandoffBrief([task, ...topics].join("\n"));
		const pathFloor = scopeRiskFloor(spec.scope);
		const risk = rank(pathFloor.floor) > rank(floored.risk) ? pathFloor.floor : floored.risk;
		const remote = requestedHost !== undefined && requestedHost !== "local" && requestedHost !== "auto";
		const cwdProblem = secretsCwdProblem(spec.repo, remote, deps.homeDir);
		if (cwdProblem !== undefined) return refuse([cwdProblem]);
		try {
			resolveTaskBranch(deps.branchRules, spec.repo, spec.branch);
			resolveTaskBase(deps.branchRules, spec.repo, spec.base);
		} catch (error) {
			return refuse([messageOf(error)]);
		}
		const reasons: string[] = [];
		if (rank(risk) >= rank("L3")) reasons.push(`위험 ${risk}: L3 이상은 사람 승인 없이 내보내지 않습니다`);
		if (scan.verdict === "high_risk") reasons.push("되돌릴 수 없는 명령이 있는 지시문이라 사람 승인이 필요합니다");
		const needsApproval = deps.ownerApproved !== true && reasons.length > 0;
		const note =
			risk === spec.risk
				? undefined
				: (floored.note ??
					`위험등급을 ${spec.risk}→${risk}으로 올렸습니다(경로 보호 구역: ${shownHits(pathFloor.hits)}).`);
		const dedupe = input.dedupeKey === undefined ? "" : redact(input.dedupeKey).trim();
		const dedupeKey = dedupe === "" ? null : dedupe;
		const specJson: QueueSpecJson = {
			spec,
			task,
			...(requestedHost === undefined ? {} : { requestedHost }),
			...(input.workerKind === undefined ? {} : { workerKind: input.workerKind }),
		};
		return writeTx(this.#db, (): QueueEnqueueResult => {
			const now = this.#clock.now();
			const blocked = this.#dedupeBlocker(dedupeKey, now);
			if (blocked !== undefined) return blocked;
			const depth = queueCount(this.#db, `SELECT COUNT(*) AS n FROM task_queue WHERE status IN ${ACTIVE}`);
			if (depth >= QUEUE_LIMITS.maxActive) return refuse([`큐가 ${QUEUE_LIMITS.maxActive}개로 가득 찼습니다`]);
			const prefix = `Q-${localDay(now, this.#timezone)}-`;
			if (source !== "manual" && queueCount(this.#db, TODAY, source, `${prefix}%`) >= QUEUE_LIMITS.dailyAutoPerSource)
				return refuse([`오늘 ${source} 출처는 ${QUEUE_LIMITS.dailyAutoPerSource}개까지 넣을 수 있습니다`]);
			const { last } = this.#db.query(NEXT_ID).get(prefix.length + 1, `${prefix}%`) as { last: number | null };
			const queueId = `${prefix}${String((last ?? 0) + 1).padStart(2, "0")}`;
			queueRun(
				this.#db,
				`INSERT INTO task_queue (queue_id, campaign_id, dedupe_key, title, risk, priority, repo, origin_key, thread_ref,
					spec_json, source, status, expires_at, created_at, updated_at, next_try_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
				queueId,
				input.campaignId?.trim() ?? null,
				dedupeKey,
				spec.title,
				risk,
				priority,
				spec.repo,
				redact(input.originKey).trim(),
				input.threadRef?.trim() ?? "",
				JSON.stringify(specJson),
				source,
				needsApproval ? "needs_approval" : "queued",
				now + ttlHours * 3_600_000,
				now,
				now,
			);
			const row = this.#row(queueId);
			return needsApproval
				? { kind: "needs_approval", row, reasons }
				: { kind: "queued", row, ...(note === undefined ? {} : { note }) };
		});
	}

	/** A row by id; `undefined` when the queue has no such row. */
	get(queueId: string): QueueRow | undefined {
		return queueRow(this.#db, `SELECT ${COLUMNS} FROM task_queue WHERE queue_id = ?`, queueId);
	}

	/** The rows, newest first; `all` (the default) is every status. */
	list(status: QueueStatus | "all" = "all"): QueueRow[] {
		const where = status === "all" ? "" : " WHERE status = ?";
		const sql = `SELECT ${COLUMNS} FROM task_queue${where} ORDER BY created_at DESC, queue_id DESC`;
		return status === "all" ? queueRows(this.#db, sql) : queueRows(this.#db, sql, status);
	}

	/** Expires what waited too long, then claims the best ready row (`priority DESC, created_at ASC`), skipping a damaged spec, a repo or automatic source already dispatching; the claim is a compare-and-set, so a lost race moves on. */
	claimNext(): QueueClaimResult {
		this.#writable("claimNext");
		return writeTx(this.#db, (): QueueClaimResult => {
			const now = this.#clock.now();
			queueRun(this.#db, EXPIRE, now, now);
			if (stateValue(this.#db, "circuit_open") === 1) return { kind: "circuit_open" };
			for (const row of queueRows(this.#db, CANDIDATES, now, now)) {
				if (row.spec === null) continue;
				if (queueCount(this.#db, BUSY_REPO, row.repo) > 0) continue;
				if (row.source !== "manual" && queueCount(this.#db, AUTO_BUSY) > 0) continue;
				if (queueRun(this.#db, CLAIM, now, now, row.queueId) === 1)
					return { kind: "claimed", row: this.#row(row.queueId) };
			}
			return { kind: "empty" };
		});
	}

	/** Settles claims left by a dead dispatcher: a row with a task is `dispatched`; under five minutes old it is kept; older, queued again (failed once its attempts are spent). */
	reconcile(): QueueReconcileResult {
		this.#writable("reconcile");
		return writeTx(this.#db, () => {
			const now = this.#clock.now();
			const result: QueueReconcileResult = { dispatched: 0, requeued: 0, failed: 0, kept: 0 };
			for (const row of queueRows(this.#db, `SELECT ${COLUMNS} FROM task_queue WHERE status = 'dispatching'`)) {
				if (row.taskId !== null && this.#taskRow(row.taskId) !== undefined) {
					queueRun(this.#db, SET_DISPATCHED, now, row.queueId);
					result.dispatched++;
				} else if (row.claimedAt !== null && now - row.claimedAt < QUEUE_LIMITS.staleClaimMs) result.kept++;
				else if (row.attempts >= row.maxAttempts) {
					queueRun(this.#db, FAIL_INTERRUPTED, now, row.queueId);
					result.failed++;
				} else {
					queueRun(this.#db, REQUEUE_INTERRUPTED, now, now, row.queueId);
					result.requeued++;
				}
			}
			return result;
		});
	}

	/** `dispatching` → `dispatched` with its task id; clears the failure streak, never an open circuit. */
	markDispatched(queueId: string, taskId: string): QueueRow {
		this.#writable("markDispatched");
		return writeTx(this.#db, () => {
			this.#require(queueId, "dispatching");
			const now = this.#clock.now();
			queueRun(this.#db, DISPATCH, taskId, now, queueId);
			setState(this.#db, "consecutive_failures", 0, now);
			return this.#row(queueId);
		});
	}

	/** Ready again without counting an attempt (a busy slot, not failing work); `reason` lands in `last_error`. */
	markQueued(queueId: string, reason?: string): QueueRow {
		this.#writable("markQueued");
		return writeTx(this.#db, () => {
			this.#require(queueId, "dispatching");
			const now = this.#clock.now();
			queueRun(
				this.#db,
				`UPDATE task_queue SET status = 'queued', claimed_at = NULL, next_try_at = ?,
					last_error = COALESCE(?, last_error), updated_at = ? WHERE queue_id = ?`,
				now,
				reason === undefined ? null : redact(reason).slice(0, 500),
				now,
				queueId,
			);
			return this.#row(queueId);
		});
	}

	/** One attempt failed: the retry backs off `5m · 2^(attempts-1)` (capped at six hours) until `max_attempts` is spent; the third consecutive failure opens the circuit. */
	markFailed(queueId: string, error: string): QueueRow {
		this.#writable("markFailed");
		return writeTx(this.#db, () => {
			const row = this.#require(queueId, "dispatching");
			const now = this.#clock.now();
			const attempts = row.attempts + 1;
			const spent = attempts >= row.maxAttempts;
			const backoff = Math.min(QUEUE_LIMITS.backoffBaseMs * 2 ** (attempts - 1), QUEUE_LIMITS.maxBackoffMs);
			queueRun(
				this.#db,
				`UPDATE task_queue SET status = ?, attempts = ?, last_error = ?, claimed_at = NULL, next_try_at = ?,
					updated_at = ? WHERE queue_id = ?`,
				spent ? "failed" : "queued",
				attempts,
				redact(error).slice(0, 500),
				spent ? now : now + backoff,
				now,
				queueId,
			);
			const failures = (stateValue(this.#db, "consecutive_failures") ?? 0) + 1;
			setState(this.#db, "consecutive_failures", failures, now);
			if (failures >= QUEUE_LIMITS.circuitFailures) {
				setState(this.#db, "circuit_open", 1, now);
				setState(this.#db, "circuit_opened_at", now, now);
			}
			return this.#row(queueId);
		});
	}

	/** Cancels a row that has not started dispatching; a claimed or settled row is refused. */
	cancel(queueId: string): QueueRow {
		return this.#settle("cancel", queueId, "cancelled", ["queued", "needs_approval"]);
	}

	/** The owner's card releases a held row (`needs_approval` → `queued`); a CLI approval is refused — the owner answers the card, not the shell. */
	approve(queueId: string, via: "owner-card" | "cli"): QueueRow {
		if (via !== "owner-card")
			throw new QueueError(`${queueId}: 큐 승인은 오너 카드(owner-card)로만 합니다 — CLI 셀프 승인은 막혀 있습니다`);
		return this.#settle("approve", queueId, "queued", ["needs_approval"]);
	}

	/** Closes the circuit and clears the failure streak; the next claim dispatches again. */
	resume(): QueueState {
		this.#writable("resume");
		return writeTx(this.#db, () => {
			const now = this.#clock.now();
			const reset = [
				["circuit_open", 0],
				["consecutive_failures", 0],
				["circuit_opened_at", 0],
			] as const;
			for (const [key, value] of reset) setState(this.#db, key, value, now);
			return this.state();
		});
	}

	/** The circuit breaker's state (`task_queue_state`). */
	state(): QueueState {
		const openedAt = stateValue(this.#db, "circuit_opened_at") ?? 0;
		return {
			circuitOpen: stateValue(this.#db, "circuit_open") === 1,
			consecutiveFailures: stateValue(this.#db, "consecutive_failures") ?? 0,
			circuitOpenedAt: openedAt > 0 ? openedAt : null,
		};
	}

	/** The duplicate/cooldown answer a `dedupeKey` already earns; `undefined` when it may be queued again. */
	#dedupeBlocker(key: string | null, now: number): QueueEnqueueResult | undefined {
		if (key === null) return undefined;
		const active = queueRow(
			this.#db,
			`SELECT ${COLUMNS} FROM task_queue WHERE dedupe_key = ? AND status IN ${ACTIVE} ORDER BY created_at DESC LIMIT 1`,
			key,
		);
		if (active !== undefined) return { kind: "duplicate", row: active };
		const failed = queueRow(
			this.#db,
			`SELECT ${COLUMNS} FROM task_queue WHERE dedupe_key = ? AND status = 'failed' AND updated_at > ?
				ORDER BY updated_at DESC LIMIT 1`,
			key,
			now - QUEUE_LIMITS.failedCooldownMs,
		);
		if (failed !== undefined)
			return { kind: "cooldown", row: failed, until: failed.updatedAt + QUEUE_LIMITS.failedCooldownMs };
		const sent = queueRow(
			this.#db,
			`SELECT ${COLUMNS} FROM task_queue WHERE dedupe_key = ? AND status = 'dispatched' AND task_id IS NOT NULL
				ORDER BY updated_at DESC LIMIT 1`,
			key,
		);
		const task = sent === undefined || sent.taskId === null ? undefined : this.#taskRow(sent.taskId);
		if (sent === undefined || task === undefined) return undefined;
		if (task.status === "working" || task.status === "blocked" || task.status === "review")
			return { kind: "duplicate", row: sent };
		const closedAt = task.closedAt ?? task.updatedAt;
		return closedAt > now - QUEUE_LIMITS.doneCooldownMs
			? { kind: "cooldown", row: sent, until: closedAt + QUEUE_LIMITS.doneCooldownMs }
			: undefined;
	}

	/** The task's status and close time when the ledger table exists and holds the row; `undefined` otherwise. */
	#taskRow(taskId: string): { status: string; closedAt: number | null; updatedAt: number } | undefined {
		if (this.#db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get() === null)
			return undefined;
		const row = this.#db.query("SELECT status, closed_at, updated_at FROM tasks WHERE task_id = ?").get(taskId) as {
			status: string;
			closed_at: number | null;
			updated_at: number;
		} | null;
		return row === null ? undefined : { status: row.status, closedAt: row.closed_at, updatedAt: row.updated_at };
	}

	/** The shared move of a row that has not started: only from `from`, so a settled row never moves. */
	#settle(action: string, queueId: string, to: QueueStatus, from: QueueStatus[]): QueueRow {
		this.#writable(action);
		return writeTx(this.#db, () => {
			const row = this.#require(queueId);
			if (!from.includes(row.status))
				throw new QueueError(`${queueId}: ${row.status} 행은 ${to}로 옮길 수 없습니다(${from.join("·")}만)`);
			queueRun(this.#db, MOVE, to, this.#clock.now(), queueId);
			return this.#row(queueId);
		});
	}

	#row(queueId: string): QueueRow {
		const row = queueRow(this.#db, `SELECT ${COLUMNS} FROM task_queue WHERE queue_id = ?`, queueId);
		if (row === undefined) throw new QueueError(`${queueId}: 큐 행이 없습니다`);
		if (row.spec === null) this.#log?.warn("task_queue_spec_broken", { queue: queueId });
		return row;
	}

	#require(queueId: string, status?: QueueStatus): QueueRow {
		const row = this.#row(queueId);
		if (status !== undefined && row.status !== status)
			throw new QueueError(`${queueId}: ${row.status} 행은 ${status}일 때만 옮길 수 있습니다`);
		return row;
	}

	#writable(method: string): void {
		if (this.#readonly) throw new QueueError(`읽기 전용 큐입니다: ${method}는 쓸 수 없습니다`);
	}
}
