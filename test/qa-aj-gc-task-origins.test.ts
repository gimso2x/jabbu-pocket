import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import { taskOriginKey } from "../src/core/origin-prefixes";
import { gcSessions } from "../src/ops/gc";
import { activeWorkOrigins } from "../src/ops/gc-lanes";
import { hasTable } from "../src/turn/gc-ledger";
import { makeHome, type TestHome } from "./helpers/bot-home";

const DAY_MS = 24 * 60 * 60 * 1000;

function backdatedSession(path: string, ageDays: number): void {
	mkdirSync(path, { recursive: true });
	const file = join(path, "session.jsonl");
	writeFileSync(file, "{}\n");
	const time = new Date(Date.now() - ageDays * DAY_MS);
	utimesSync(file, time, time);
	utimesSync(path, time, time);
	utimesSync(dirname(path), time, time);
}

const INSERT_TASK =
	"INSERT INTO tasks (task_id,title,risk,origin_key,thread_ref,repo,worktree,branch,agent,status,acceptance_json,created_at,updated_at) VALUES (?,'t','L1',?,?,'/tmp','/tmp','b',?,?,'[]',1,1)";

describe("gc keeps the worker origins of unfinished [TASK] rows", () => {
	let home: TestHome;
	const sessionOf = (origin: string) => sessionDirFor(join(home.dir, "sessions"), origin, 1);
	const workers = { working: "w-working", blocked: "w-blocked", review: "w-review", done: "w-done" } as const;

	beforeEach(() => {
		home = makeHome("jabbu-gc-task-origins-");
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		for (const agent of Object.values(workers)) {
			const origin = taskOriginKey(agent);
			store.ensureOrigin(origin, sessionOf(origin));
			backdatedSession(sessionOf(origin), 60);
		}
		store.close();
		const db = new Database(join(home.dir, "jabbu.db"), { strict: true });
		let n = 0;
		for (const [status, agent] of Object.entries(workers)) {
			// The task's own origin_key differs from the worker's, so only the agent-derived key can protect the worker.
			db.run(INSERT_TASK, [`T-${++n}`, `jabbu/task/own-${status}`, `r${n}`, agent, status]);
		}
		// Control: an unfinished row whose agent is empty must neither protect anything nor fail the run.
		db.run(INSERT_TASK, ["T-empty", "jabbu/task/own-empty", "r-empty", "", "working"]);
		db.close();
	});
	afterEach(() => home.remove());

	test("working, blocked and review workers keep their session directory and origins row; a done worker is removed", () => {
		const result = gcSessions({ homeDir: home.dir, retentionDays: 30, now: Date.now() });
		for (const agent of [workers.working, workers.blocked, workers.review]) {
			expect(existsSync(sessionOf(taskOriginKey(agent)))).toBe(true);
			expect(result.workOriginsRemoved).not.toContain(taskOriginKey(agent));
		}
		expect(result.workOriginsRemoved).toEqual([taskOriginKey(workers.done)]);
		expect(existsSync(sessionOf(taskOriginKey(workers.done)))).toBe(false);
		const check = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		try {
			for (const agent of [workers.working, workers.blocked, workers.review])
				expect(check.getOrigin(taskOriginKey(agent))).toBeDefined();
			expect(check.getOrigin(taskOriginKey(workers.done))).toBeUndefined();
		} finally {
			check.close();
		}
	});

	test("activeWorkOrigins adds the agent origin and ignores an empty or NULL agent", () => {
		const db = new Database(join(home.dir, "jabbu.db"), { strict: true });
		try {
			const active = activeWorkOrigins(db, hasTable);
			expect(active.has(taskOriginKey(workers.working))).toBe(true);
			expect(active.has(taskOriginKey(workers.done))).toBe(false);
			expect(active.has(taskOriginKey(""))).toBe(false);
			expect(active.has("jabbu/task/own-empty")).toBe(true);
		} finally {
			db.close();
		}
		const loose = new Database(":memory:", { strict: true });
		try {
			loose.run("CREATE TABLE tasks (origin_key TEXT, agent TEXT, status TEXT)");
			loose.run("INSERT INTO tasks VALUES ('jabbu/task/own-null', NULL, 'review')");
			expect([...activeWorkOrigins(loose, hasTable)]).toEqual(["jabbu/task/own-null"]);
		} finally {
			loose.close();
		}
	});
});
