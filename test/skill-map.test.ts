import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skillmapCommand } from "../src/cli/skillmap";
import { aggregateSkillRuns, buildSkillMap, refreshSkillMapIfDue, type SkillRun } from "../src/ops/skill-map";
import { skillMapFile } from "../src/safety/prompt-files";
import { LANES_DDL } from "../src/store/db-schema";
import { TASK_SCHEMA } from "../src/tasks/ledger-schema";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-02T00:00:00Z");

let home: string;
let db: Database;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-skillmap-"));
	db = new Database(join(home, "jabbu.db"), { strict: true });
	db.run(LANES_DDL);
	db.run(TASK_SCHEMA);
});

afterEach(() => {
	db.close();
	rmSync(home, { recursive: true, force: true });
});

let seq = 0;
function task(over: {
	status?: string;
	tier?: string;
	workerModel?: string;
	risk?: string;
	closedAgo?: number;
	rework?: boolean;
	blocked?: boolean;
	minutes?: number;
}): void {
	seq += 1;
	const id = `T-${seq}`;
	const closed = NOW - (over.closedAgo ?? DAY);
	db.query(
		`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, repo, worktree, branch, agent, status, acceptance_json, created_at, updated_at, closed_at, tier, worker_model)
		 VALUES (?, 't', ?, 'o', 'r', '/r', '/w', 'b', 'a', ?, '[]', ?, ?, ?, ?, ?)`,
	).run(
		id,
		over.risk ?? "L1",
		over.status ?? "done",
		closed - (over.minutes ?? 10) * 60_000,
		closed,
		closed,
		over.tier ?? "middle",
		over.workerModel ?? null,
	);
	const move = (from: string, to: string) =>
		db
			.query("INSERT INTO task_transitions (task_id, from_status, to_status, actor, at) VALUES (?, ?, ?, 'bot', ?)")
			.run(id, from, to, closed);
	if (over.rework) {
		move("working", "review");
		move("review", "working");
	}
	if (over.blocked) move("working", "blocked");
}

function lane(over: {
	meta?: Record<string, unknown>;
	metaRaw?: string;
	history?: unknown[];
	updatedAgo?: number;
}): void {
	seq += 1;
	const updated = NOW - (over.updatedAgo ?? DAY);
	db.query(
		"INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at) VALUES (?, 't', ?, ?, '/c', '/s', 'closed', ?, ?, ?, ?)",
	).run(
		`l${seq}`,
		`th${seq}`,
		`jabbu/work/l${seq}`,
		JSON.stringify(over.history ?? []),
		over.metaRaw ?? JSON.stringify(over.meta ?? {}),
		updated - 30 * 60_000,
		updated,
	);
}

describe("skill map aggregation", () => {
	test("rates count only clean completions, and a cell under 3 runs says 표본 부족", () => {
		for (let i = 0; i < 3; i++) task({ tier: "high", risk: "L3" });
		task({ tier: "high", risk: "L3", rework: true });
		task({ tier: "low", risk: "L0" });
		const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30, false);
		expect(text).toContain("| TASK | high | omp | L3 | 4 | 75% (3/4) | 1 | 0 | 0 | 10분 |");
		expect(text).toContain("| TASK | low | omp | L0 | 1 | 표본 부족 |");
	});

	test("cancelled tasks are 폐기, or 실패 when they had been blocked; agy workers get their own row", () => {
		task({ status: "cancelled" });
		task({ status: "cancelled", blocked: true });
		task({ tier: "low", workerModel: "agy:gemini-x" });
		const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30, false);
		expect(text).toContain("| TASK | middle | omp | L1 | 2 | 표본 부족 | 0 | 1 | 1 |");
		expect(text).toContain("| TASK | low | agy | L1 | 1 |");
	});

	test("lanes: launch failure, discard and reopen are told apart; lanes without a tier are 미지정", () => {
		lane({ meta: { tier: "middle", risk: "L2", launchFailed: "no command" } });
		lane({ meta: { tier: "middle", risk: "L2", land: { state: "discarded" } } });
		lane({ meta: { tier: "middle", risk: "L2", land: { state: "landed" } }, history: [{ at: 1, event: "reopened" }] });
		lane({});
		const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30, false);
		expect(text).toContain("| 레인 | middle | omp | L2 | 3 | 0% (0/3) | 1 | 1 | 1 |");
		expect(text).toContain("| 레인 | 미지정 | omp | 미지정 | 1 | 표본 부족 |");
	});

	test("lanes still waiting for a land (pending, pr-open) are not counted as clean completions (r51 skillmap F2)", () => {
		lane({ meta: { tier: "middle", risk: "L2", land: { state: "landed" } } });
		lane({ meta: { tier: "middle", risk: "L2", land: { state: "pending" } } });
		lane({ meta: { tier: "middle", risk: "L2", land: { state: "pr-open" } } });
		const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30, false);
		expect(text).toContain("| 레인 | middle | omp | L2 | 1 | 표본 부족 | 0 | 0 | 0 | 30분 |");
	});

	test("a lane history entry with a non-numeric closed time still renders a finite median (r51 skillmap F6)", () => {
		lane({
			meta: { tier: "middle", risk: "L2", land: { state: "landed" } },
			history: [{ at: "2026-12-01T00:00:00Z", event: "closed" }],
		});
		const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30, false);
		expect(text).toContain("| 레인 | middle | omp | L2 | 1 | 표본 부족 | 0 | 0 | 0 | 30분 |");
		expect(text).not.toContain("NaN분");
	});

	test("a lane with unparseable meta contributes no run (r51 skillmap F6)", () => {
		lane({ meta: { tier: "middle", risk: "L2", land: { state: "landed" } } });
		lane({ metaRaw: "{not json" });
		const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30, false);
		expect(text).toContain("| 레인 | middle | omp | L2 | 1 |");
		expect(text).not.toContain("미지정");
	});

	test("aggregating many runs in one cell stays fast instead of copying the group per insert (r51 skillmap F7)", () => {
		const run: SkillRun = {
			kind: "TASK",
			tier: "middle",
			worker: "omp",
			risk: "L1",
			outcome: "done",
			rework: false,
			minutes: 10,
		};
		const runs = Array.from({ length: 100_000 }, () => run);
		const started = Date.now();
		const cells = aggregateSkillRuns(runs);
		expect(Date.now() - started).toBeLessThan(5000);
		expect(cells).toHaveLength(1);
		expect(cells[0]).toMatchObject({ runs: 100_000, clean: 100_000, medianMinutes: 10 });
	});

	test("the period filter drops work that ended before the window", () => {
		task({ closedAgo: 5 * DAY });
		task({ closedAgo: 40 * DAY });
		lane({ updatedAgo: 45 * DAY });
		expect(buildSkillMap(join(home, "jabbu.db"), NOW, 30, false)).toContain("| TASK | middle | omp | L1 | 1 |");
		const wide = buildSkillMap(join(home, "jabbu.db"), NOW, 60, false);
		expect(wide).toContain("| TASK | middle | omp | L1 | 2 |");
		expect(wide).toContain("| 레인 |");
	});

	test("no finished work prints an explicit empty row", () => {
		expect(buildSkillMap(join(home, "jabbu.db"), NOW, 30, false)).toContain("종결된 작업 없음");
	});
});

describe("skillmap command and daily refresh", () => {
	test("--write saves a generated-file head and the table to workspace/skill-map.md; plain run writes nothing", () => {
		task({});
		expect(skillmapCommand(["--days", "30"], home, NOW)).toBe(0);
		expect(existsSync(skillMapFile(home))).toBe(false);
		expect(skillmapCommand(["--write"], home, NOW)).toBe(0);
		const text = readFileSync(skillMapFile(home), "utf8");
		expect(text.startsWith("<!-- 생성 파일")).toBe(true);
		expect(text).toContain("| TASK | middle | omp | L1 | 1 | 표본 부족 |");
	});

	test("a bad --days is a usage error and writes nothing", () => {
		expect(skillmapCommand(["--days", "0", "--write"], home, NOW)).toBe(2);
		expect(existsSync(skillMapFile(home))).toBe(false);
	});

	test("hex, scientific, spaced and empty --days are usage errors and write nothing (r48 CLI F2)", () => {
		for (const days of ["0x10", "1e2", " 30 ", ""]) {
			expect(skillmapCommand(["--days", days, "--write"], home, NOW)).toBe(2);
			expect(existsSync(skillMapFile(home))).toBe(false);
		}
	});

	test("the refresh writes when missing, skips within a day, and rewrites after one", () => {
		expect(refreshSkillMapIfDue(home, NOW)).toBe(true);
		const path = skillMapFile(home);
		expect(refreshSkillMapIfDue(home, Date.now())).toBe(false);
		const old = new Date(Date.now() - 2 * DAY);
		utimesSync(path, old, old);
		expect(refreshSkillMapIfDue(home, Date.now())).toBe(true);
	});
});
