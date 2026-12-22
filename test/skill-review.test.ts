import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aggregateSkillRuns, buildSkillMap, refreshSkillMapIfDue, type SkillRun } from "../src/ops/skill-map";
import { backupSkillRevision, SKILL_REVISIONS_DIR, withSkillLock } from "../src/review/skill-io";
import { skillMapFile } from "../src/safety/prompt-files";
import { LANES_DDL } from "../src/store/db-schema";
import { cpuNow } from "./helpers/cpu-time";

describe("skill revisions", () => {
	let dir: string;
	let skill: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-skill-io-"));
		skill = join(dir, "managed-skills", "demo");
		mkdirSync(skill, { recursive: true });
	});

	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("the first copy keeps nothing; every later one saves the previous SKILL.md as a 0600 revision", () => {
		expect(backupSkillRevision(skill, 1_700_000_000_000)).toBeUndefined();
		writeFileSync(join(skill, "SKILL.md"), "v1", { mode: 0o600 });
		const revision = backupSkillRevision(skill, 1_700_000_500_000) as string;
		expect(readFileSync(revision, "utf8")).toBe("v1");
		expect(statSync(revision).mode & 0o777).toBe(0o600);
	});

	// qa n62: two revisions saved in one millisecond must not overwrite each other.
	test("two revisions saved in the same millisecond keep both contents", () => {
		const now = Date.UTC(2026, 10, 14, 1, 2, 3, 4);
		writeFileSync(join(skill, "SKILL.md"), "v1");
		const first = backupSkillRevision(skill, now) as string;
		writeFileSync(join(skill, "SKILL.md"), "v2");
		const second = backupSkillRevision(skill, now) as string;
		expect(second).not.toBe(first);
		expect(readFileSync(first, "utf8")).toBe("v1");
		expect(readFileSync(second, "utf8")).toBe("v2");
	});

	test("a second writer of the same skill is refused while the lock is held, and the lock is released after", () => {
		writeFileSync(join(skill, "SKILL.md"), "v1");
		expect(() => withSkillLock(skill, () => withSkillLock(skill, () => undefined))).toThrow("already_running");
		expect(withSkillLock(skill, () => "ran")).toBe("ran");
	});

	// qa n61, qa-l low B #42: a link in any slot must not carry a read or a write out of the skill directory.
	test("a symlinked or hard-linked SKILL.md, revisions/ or skill directory is refused", () => {
		const outside = join(dir, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "SKILL.md"), "secret");
		const current = join(skill, "SKILL.md");

		symlinkSync(join(outside, "SKILL.md"), current);
		expect(() => backupSkillRevision(skill, 0)).toThrow("symbolic link");
		rmSync(current);
		linkSync(join(outside, "SKILL.md"), current);
		expect(() => backupSkillRevision(skill, 0)).toThrow("hard link");
		expect(existsSync(join(skill, SKILL_REVISIONS_DIR))).toBe(false);

		rmSync(current);
		writeFileSync(current, "now");
		symlinkSync(outside, join(skill, SKILL_REVISIONS_DIR));
		expect(() => backupSkillRevision(skill, 0)).toThrow("symbolic link");

		const linked = join(dir, "managed-skills", "linked");
		symlinkSync(outside, linked);
		expect(() => backupSkillRevision(linked, 0)).toThrow("symbolic link");
	});
});

describe("skill-map", () => {
	const DAY = 24 * 60 * 60 * 1000;
	const NOW = Date.parse("2026-12-02T00:00:00Z");

	let home: string;
	let db: Database;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-skillmap-"));
		db = new Database(join(home, "jabbu.db"), { strict: true });
		db.run(LANES_DDL);
	});

	afterEach(() => {
		db.close();
		rmSync(home, { recursive: true, force: true });
	});

	let seq = 0;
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
			const landed = { tier: "high", risk: "L3", land: { state: "landed" } };
			for (let i = 0; i < 3; i++) lane({ meta: landed });
			lane({ meta: landed, history: [{ at: 1, event: "reopened" }] });
			lane({ meta: { tier: "low", risk: "L0", land: { state: "landed" } } });
			const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30);
			expect(text).toContain("| 레인 | high | omp | L3 | 4 | 75% (3/4) | 1 | 0 | 0 | 30분 |");
			expect(text).toContain("| 레인 | low | omp | L0 | 1 | 표본 부족 |");
		});

		test("lanes: launch failure, discard and reopen are told apart; lanes without a tier are 미지정", () => {
			lane({ meta: { tier: "middle", risk: "L2", launchFailed: "no command" } });
			lane({ meta: { tier: "middle", risk: "L2", land: { state: "discarded" } } });
			lane({
				meta: { tier: "middle", risk: "L2", land: { state: "landed" } },
				history: [{ at: 1, event: "reopened" }],
			});
			lane({});
			const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30);
			expect(text).toContain("| 레인 | middle | omp | L2 | 3 | 0% (0/3) | 1 | 1 | 1 |");
			expect(text).toContain("| 레인 | 미지정 | omp | 미지정 | 1 | 표본 부족 |");
		});

		test("lanes still waiting for a land (pending, pr-open) are not counted as clean completions (r51 skillmap F2)", () => {
			lane({ meta: { tier: "middle", risk: "L2", land: { state: "landed" } } });
			lane({ meta: { tier: "middle", risk: "L2", land: { state: "pending" } } });
			lane({ meta: { tier: "middle", risk: "L2", land: { state: "pr-open" } } });
			const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30);
			expect(text).toContain("| 레인 | middle | omp | L2 | 1 | 표본 부족 | 0 | 0 | 0 | 30분 |");
		});

		test("a lane history entry with a non-numeric closed time still renders a finite median (r51 skillmap F6)", () => {
			lane({
				meta: { tier: "middle", risk: "L2", land: { state: "landed" } },
				history: [{ at: "2026-12-01T00:00:00Z", event: "closed" }],
			});
			const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30);
			expect(text).toContain("| 레인 | middle | omp | L2 | 1 | 표본 부족 | 0 | 0 | 0 | 30분 |");
			expect(text).not.toContain("NaN분");
		});

		test("a lane with unparseable meta contributes no run (r51 skillmap F6)", () => {
			lane({ meta: { tier: "middle", risk: "L2", land: { state: "landed" } } });
			lane({ metaRaw: "{not json" });
			const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30);
			expect(text).toContain("| 레인 | middle | omp | L2 | 1 |");
			expect(text).not.toContain("미지정");
		});

		test("aggregating many runs in one cell stays fast instead of copying the group per insert (r51 skillmap F7)", () => {
			const run: SkillRun = {
				kind: "레인",
				tier: "middle",
				worker: "omp",
				risk: "L1",
				outcome: "done",
				rework: false,
				minutes: 10,
			};
			const runs = Array.from({ length: 100_000 }, () => run);
			const started = cpuNow();
			const cells = aggregateSkillRuns(runs);
			expect(cpuNow() - started).toBeLessThan(5000);
			expect(cells).toHaveLength(1);
			expect(cells[0]).toMatchObject({ runs: 100_000, clean: 100_000, medianMinutes: 10 });
		}, 60_000);

		test("the period filter drops work that ended before the window", () => {
			const meta = { tier: "middle", risk: "L1", land: { state: "landed" } };
			lane({ meta, updatedAgo: 5 * DAY });
			lane({ meta, updatedAgo: 40 * DAY });
			lane({ meta, updatedAgo: 45 * DAY });
			expect(buildSkillMap(join(home, "jabbu.db"), NOW, 30)).toContain("| 레인 | middle | omp | L1 | 1 |");
			const wide = buildSkillMap(join(home, "jabbu.db"), NOW, 60);
			expect(wide).toContain("| 레인 | middle | omp | L1 | 3 |");
		});

		test("no finished work prints an explicit empty row", () => {
			expect(buildSkillMap(join(home, "jabbu.db"), NOW, 30)).toContain("종결된 작업 없음");
		});
	});

	describe("daily refresh", () => {
		test("the refresh writes a generated-file head and the table to workspace/skill-map.md", () => {
			lane({ meta: { tier: "middle", risk: "L1", land: { state: "landed" } } });
			expect(refreshSkillMapIfDue(home, NOW)).toBe(true);
			const text = readFileSync(skillMapFile(home), "utf8");
			expect(text.startsWith("<!-- 생성 파일")).toBe(true);
			expect(text).toContain("| 레인 | middle | omp | L1 | 1 | 표본 부족 |");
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
});
