import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readTaskSql, TaskLedger, type TaskSql } from "../src/tasks/ledger";

let db: Database;
let ledger: TaskLedger;

beforeEach(() => {
	db = new Database(":memory:", { strict: true });
	ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => Date.parse("2026-11-04T00:00:00Z") } });
	const insert = (id: string, acceptance: string, notices: string) =>
		db.run(
			`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at, notices_json)
			 VALUES (?, 't', 'L1', 'discord/dm/200000000000000001', ?, NULL, '/r', '/w', 'b', ?, 'working', ?, 1, 1, ?)`,
			[id, `200000000000000001:70000000000000${id.slice(-2)}00`, id.toLowerCase(), acceptance, notices],
		);
	insert("T-20261104-01", JSON.stringify([{ id: "AC-1", text: "one" }]), JSON.stringify({ remind: 5 }));
	insert("T-20261104-02", "{not json", "{}");
	insert("T-20261104-03", "[]", "{not json");
	insert("T-20261104-04", '{"id":"AC-1"}', "[1]");
});

afterEach(() => db.close());

test("rows with broken acceptance_json or notices_json read as [] and {} instead of throwing", () => {
	expect(ledger.list().map((row) => [row.taskId, row.acceptance, row.notices])).toEqual([
		["T-20261104-01", [{ id: "AC-1", text: "one" }], { remind: 5 }],
		["T-20261104-02", [], {}],
		["T-20261104-03", [], {}],
		["T-20261104-04", [], {}],
	]);
	expect(ledger.listActive()).toHaveLength(4);
	expect(ledger.get("T-20261104-02")?.acceptance).toEqual([]);
	expect(ledger.getByAgent("t-20261104-03", null)?.notices).toEqual({});
});

test("gate_json, land_json and check_json damage is named in broken; an inconclusive check result is not damage (r21 F5)", () => {
	const insertJson = (id: string, gate: string | null, check: string | null, land: string | null) =>
		db.run(
			`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at, notices_json, gate_json, check_json, land_json)
			 VALUES (?, 't', 'L1', 'discord/dm/200000000000000001', ?, NULL, '/r', '/w', 'b', ?, 'working', '[]', 1, 1, '{}', ?, ?, ?)`,
			[id, `200000000000000001:70000000000000${id.slice(-2)}00`, id.toLowerCase(), gate, check, land],
		);
	insertJson("T-20261104-05", "{not json", null, null);
	insertJson("T-20261104-06", null, null, "{not json");
	insertJson("T-20261104-07", null, "{not json", null);
	insertJson(
		"T-20261104-08",
		null,
		JSON.stringify({ head: "abc", results: [{ signal: "s", ok: true, detail: "d", inconclusive: true }] }),
		null,
	);
	insertJson(
		"T-20261104-09",
		null,
		JSON.stringify({ head: "abc", results: [{ signal: "s", ok: true, detail: "d" }] }),
		null,
	);
	insertJson("T-20261104-10", "{}", null, "{}");
	const raw = (id: string) => db.query("SELECT * FROM tasks WHERE task_id = ?").get(id) as TaskSql;
	expect(readTaskSql(raw("T-20261104-05")).broken).toEqual(["gate_json"]);
	expect(readTaskSql(raw("T-20261104-05")).row.gate).toBeNull();
	expect(readTaskSql(raw("T-20261104-06")).broken).toEqual(["land_json"]);
	expect(readTaskSql(raw("T-20261104-06")).row.land).toBeNull();
	expect(readTaskSql(raw("T-20261104-07")).broken).toEqual(["check_json"]);
	expect(readTaskSql(raw("T-20261104-07")).row.checks).toBeNull();
	expect(readTaskSql(raw("T-20261104-08")).broken).toEqual([]);
	expect(readTaskSql(raw("T-20261104-08")).row.checks).toBeNull();
	expect(readTaskSql(raw("T-20261104-09")).broken).toEqual([]);
	expect(readTaskSql(raw("T-20261104-09")).row.checks).toEqual({
		head: "abc",
		results: [{ signal: "s", ok: true, detail: "d" }],
	});
	expect(readTaskSql(raw("T-20261104-10")).broken).toEqual([]);
	expect(readTaskSql(raw("T-20261104-10")).row.gate).toEqual({});
	expect(readTaskSql(raw("T-20261104-10")).row.land).toEqual(expect.any(Object));
});

test("a damaged row warns once per ledger lifetime, naming the task and the columns (r21 F5)", () => {
	const db2 = new Database(":memory:", { strict: true });
	try {
		const warns: { event: string; fields?: Record<string, unknown> }[] = [];
		const logged = new TaskLedger(db2, {
			timezone: "Asia/Seoul",
			clock: { now: () => Date.parse("2026-11-04T00:00:00Z") },
			log: { warn: (event, fields) => warns.push({ event, fields }) },
		});
		db2.run(
			`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
				acceptance_json, created_at, updated_at, notices_json, gate_json, land_json)
			 VALUES ('T-20261104-11', 't', 'L1', 'discord/dm/200000000000000001', '200000000000000001:7000000000000011',
			 NULL, '/r', '/w', 'b', 't-20261104-11', 'working', '[]', 1, 1, '{}', '{not json', '{not json')`,
		);
		logged.get("T-20261104-11");
		logged.get("T-20261104-11");
		logged.list();
		expect(warns).toEqual([
			{
				event: "task_row_broken",
				fields: { task: "T-20261104-11", columns: ["gate_json", "land_json"] },
			},
		]);
	} finally {
		db2.close();
	}
});
