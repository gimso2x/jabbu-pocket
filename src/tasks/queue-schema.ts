import type { Database } from "bun:sqlite";

/**
 * `task_queue` is the durable backlog queue; `task_queue_state` holds the dispatch circuit-breaker state. Created from
 * `migrateTaskSchema` (I6; D15 says add-only).
 */
export const TASK_QUEUE_SCHEMA = `
CREATE TABLE IF NOT EXISTS task_queue (
	queue_id TEXT PRIMARY KEY,
	campaign_id TEXT,
	dedupe_key TEXT,
	title TEXT NOT NULL,
	risk TEXT NOT NULL,
	priority INTEGER NOT NULL DEFAULT 50,
	repo TEXT NOT NULL,
	origin_key TEXT NOT NULL,
	thread_ref TEXT NOT NULL,
	spec_json TEXT NOT NULL,
	source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','retro','monitor')),
	status TEXT NOT NULL CHECK (status IN ('queued','needs_approval','dispatching','dispatched','failed','cancelled')),
	attempts INTEGER NOT NULL DEFAULT 0,
	max_attempts INTEGER NOT NULL DEFAULT 3,
	last_error TEXT,
	task_id TEXT,
	claimed_at INTEGER,
	expires_at INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	next_try_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS task_queue_ready ON task_queue(status, priority DESC, created_at ASC);
CREATE UNIQUE INDEX IF NOT EXISTS task_queue_active_dedupe ON task_queue(dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued','needs_approval','dispatching');
CREATE INDEX IF NOT EXISTS task_queue_dedupe_hist ON task_queue(dedupe_key, created_at DESC);
CREATE TABLE IF NOT EXISTS task_queue_state (
	key TEXT PRIMARY KEY,
	value INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
`;

export function migrateQueueSchema(db: Database): void {
	db.run(TASK_QUEUE_SCHEMA);
}
