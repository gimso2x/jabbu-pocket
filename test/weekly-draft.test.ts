import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonExperimentsSweep, EXPERIMENTS_SWEEP_INTERVAL_MS } from "../src/daemon/daemon-experiments-sweep";
import { parseLedger } from "../src/review/ledger";
import {
	appendOpsChangeExperiment,
	isRoutineRefresh,
	maybeWriteWeeklyRepairDraft,
	pickWeeklyRepairCandidate,
	recordOpsChange,
	WEEKLY_DRAFT_WINDOW_DAYS,
	weeklyDraftFileName,
} from "../src/review/weekly-draft";
import { FakeClock } from "./helpers/fake-clock";

const TZ = "Asia/Seoul";
// 2026-12-07 12:00 KST (Monday, ISO 2026-W50).
const NOW = Date.UTC(2026, 11, 7, 3, 0, 0);

let dir: string;
let experiments: string;
let ledger: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "weekly-draft-"));
	experiments = join(dir, "experiments.md");
	ledger = join(dir, "candidates.jsonl");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const seen = (key: string, day: string, kind: "rule" | "fix" | "persona" = "fix", summary = "요약") =>
	JSON.stringify({
		v: 1,
		ts: `${day}T01:00:00Z`,
		key,
		event: "seen",
		day,
		kind,
		evidence: `reflections/${day}.md#1`,
		summary,
	});

describe("appendOpsChangeExperiment", () => {
	test("creates the ops section at the end and appends one line per approved install", () => {
		writeFileSync(experiments, "# 실험 장부\n\n## E-20261001-01 실험\n- 판정: 대기\n\n");
		const line = appendOpsChangeExperiment(experiments, {
			kind: "skill-install",
			name: "example-skill",
			now: NOW,
			timeZone: TZ,
		});
		expect(line).toBe("- 2026-12-07 스킬 신설 `example-skill` — 승인 카드 설치(자동 기록, 실험 아님)");
		const text = readFileSync(experiments, "utf8");
		expect(text).toBe(`# 실험 장부\n\n## E-20261001-01 실험\n- 판정: 대기\n\n## 운영 변경 기록\n${line}\n`);
		const second = appendOpsChangeExperiment(experiments, {
			kind: "skill-patch",
			name: "example-skill",
			now: NOW,
			timeZone: TZ,
		});
		expect(second).toContain("스킬 갱신");
		expect(readFileSync(experiments, "utf8")).toBe(`${text}${second}\n`);
	});

	test("is idempotent for the same day, and routine refreshes are not recorded", () => {
		writeFileSync(experiments, "# 실험 장부\n");
		const change = { kind: "skill-install" as const, name: "s", now: NOW, timeZone: TZ };
		expect(appendOpsChangeExperiment(experiments, change)).toBeDefined();
		const once = readFileSync(experiments, "utf8");
		expect(appendOpsChangeExperiment(experiments, change)).toBeUndefined();
		expect(readFileSync(experiments, "utf8")).toBe(once);
		for (const kind of ["apply", "omp-update", "omp-superkit", "config-reload"] as const) {
			expect(isRoutineRefresh(kind)).toBe(true);
			expect(appendOpsChangeExperiment(experiments, { kind, name: "s", now: NOW, timeZone: TZ })).toBeUndefined();
		}
		expect(readFileSync(experiments, "utf8")).toBe(once);
		expect(isRoutineRefresh("skill-install")).toBe(false);
	});

	test("a later entry after the section does not break it: the new line stays inside the section", () => {
		writeFileSync(
			experiments,
			"# 실험 장부\n\n## 운영 변경 기록\n- 2026-12-01 스킬 신설 `old` — 승인 카드 설치(자동 기록, 실험 아님)\n",
		);
		appendOpsChangeExperiment(experiments, { kind: "skill-install", name: "new", now: NOW, timeZone: TZ });
		writeFileSync(experiments, `${readFileSync(experiments, "utf8")}\n## E-20261202-01 나중 실험\n- 판정: 대기\n`);
		const line = appendOpsChangeExperiment(experiments, {
			kind: "skill-install",
			name: "later",
			now: NOW,
			timeZone: TZ,
		});
		const text = readFileSync(experiments, "utf8");
		expect(text.indexOf(line ?? "")).toBeLessThan(text.indexOf("## E-20261202-01 나중 실험"));
		expect(text).toEndWith("- 판정: 대기\n");
	});

	test("recordOpsChange logs the ledger line and never throws on a failed write", () => {
		const events: string[] = [];
		const log = {
			info: (event: string, detail?: unknown) => void events.push(`${event}:${JSON.stringify(detail)}`),
			warn: (event: string) => void events.push(event),
		} as unknown as Parameters<typeof recordOpsChange>[0];
		const config = { workspaceDir: dir, timezone: TZ };
		recordOpsChange(log, config, { name: "new-skill", action: "create" }, NOW);
		expect(events[0]).toStartWith("ops_change_recorded");
		expect(readFileSync(experiments, "utf8")).toContain("스킬 신설 `new-skill`");
		// Same day, same change: no duplicate, no log.
		recordOpsChange(log, config, { name: "new-skill", action: "create" }, NOW);
		expect(events).toHaveLength(1);
		// A directory standing where the file should be makes the write fail; the caller only sees a warn.
		rmSync(experiments);
		mkdirSync(experiments);
		expect(() => recordOpsChange(log, config, { name: "x", action: "patch" }, NOW)).not.toThrow();
		expect(events.at(-1)).toBe("ops_change_record_failed");
	});

	test("r62 F8: recordOpsChange records a rollback as 복원, not as an install", () => {
		const events: string[] = [];
		const log = {
			info: (event: string, detail?: unknown) => void events.push(`${event}:${JSON.stringify(detail)}`),
			warn: (event: string) => void events.push(event),
		} as unknown as Parameters<typeof recordOpsChange>[0];
		const config = { workspaceDir: dir, timezone: TZ };
		recordOpsChange(log, config, { name: "old-skill", action: "rollback" }, NOW);
		expect(events[0]).toStartWith("ops_change_recorded");
		expect(readFileSync(experiments, "utf8")).toContain(
			"- 2026-12-07 스킬 복원 `old-skill` — 롤백(자동 기록, 실험 아님)",
		);
	});
});

describe("weekly repair draft", () => {
	test("names the file by ISO week (Monday-first, week 1 holds the first Thursday)", () => {
		expect(weeklyDraftFileName(NOW, TZ)).toBe("weekly-repair-draft-2026-W50.md");
		expect(weeklyDraftFileName(Date.UTC(2027, 0, 1, 3, 0, 0), TZ)).toBe("weekly-repair-draft-2026-W53.md");
		expect(weeklyDraftFileName(Date.UTC(2027, 0, 4, 3, 0, 0), TZ)).toBe("weekly-repair-draft-2027-W01.md");
	});

	test("tops by distinct days inside the window, rule·fix only, approved keys left out", () => {
		const lines = [
			seen("fix-a", "2026-12-01"),
			seen("fix-a", "2026-12-02"),
			seen("fix-a", "2026-12-03"),
			seen("rule-b", "2026-12-01"),
			seen("rule-b", "2026-12-02"),
			seen("persona-c", "2026-12-01", "persona"),
			seen("persona-c", "2026-12-02", "persona"),
			seen("persona-c", "2026-12-03", "persona"),
			seen("persona-c", "2026-12-04", "persona"),
			seen("old-fix", "2026-11-01"),
			seen("old-fix", "2026-11-02"),
			seen("old-fix", "2026-11-03"),
			seen("done-d", "2026-12-01"),
			seen("done-d", "2026-12-02"),
			seen("done-d", "2026-12-03"),
			seen("done-d", "2026-12-04"),
			JSON.stringify({
				v: 1,
				ts: "2026-12-04T02:00:00Z",
				key: "done-d",
				event: "approved",
				experiment: "E-20261204-01",
			}),
		];
		writeFileSync(ledger, `${lines.join("\n")}\n`);
		const cand = pickWeeklyRepairCandidate(parseLedger(readFileSync(ledger, "utf8")), NOW);
		expect(cand?.key).toBe("fix-a");
		expect(cand?.distinctDays).toBe(3);
		expect(WEEKLY_DRAFT_WINDOW_DAYS).toBe(14);
	});

	test("writes one draft per ISO week and never rewrites it", () => {
		writeFileSync(
			ledger,
			`${seen("fix-a", "2026-12-01")}\n${seen("fix-a", "2026-12-02")}\n${seen("fix-a", "2026-12-03")}\n${seen("rule-b", "2026-11-20")}\n`,
		);
		const first = maybeWriteWeeklyRepairDraft({ ledgerPath: ledger, outputDir: dir, now: NOW, timeZone: TZ });
		expect(first.status).toBe("written");
		const path = join(dir, "weekly-repair-draft-2026-W50.md");
		expect(first).toMatchObject({ path, key: "fix-a" });
		const body = readFileSync(path, "utf8");
		expect(body).toContain("`fix-a`");
		expect(body).toContain("D21");
		expect(body).toContain("자동 실행 금지");
		expect(body).not.toContain("`rule-b`");

		// A new, bigger candidate appears the same week: the existing draft wins.
		writeFileSync(
			ledger,
			`${seen("other", "2026-12-01")}\n${seen("other", "2026-12-02")}\n${seen("other", "2026-12-03")}\n`,
		);
		const again = maybeWriteWeeklyRepairDraft({ ledgerPath: ledger, outputDir: dir, now: NOW + 60_000, timeZone: TZ });
		expect(again).toMatchObject({ status: "exists", path });
		expect(readFileSync(path, "utf8")).toBe(body);

		const nextWeek = maybeWriteWeeklyRepairDraft({
			ledgerPath: ledger,
			outputDir: dir,
			now: NOW + 7 * 86_400_000,
			timeZone: TZ,
		});
		expect(nextWeek.status).toBe("written");
		expect(nextWeek.path).toBe(join(dir, "weekly-repair-draft-2026-W51.md"));
	});

	test("r62 F6: a candidate seen on fewer than 3 days never tops the draft", () => {
		writeFileSync(ledger, `${seen("two-day", "2026-12-01")}\n${seen("two-day", "2026-12-02")}\n`);
		expect(pickWeeklyRepairCandidate(parseLedger(readFileSync(ledger, "utf8")), NOW)).toBeUndefined();
		expect(maybeWriteWeeklyRepairDraft({ ledgerPath: ledger, outputDir: dir, now: NOW, timeZone: TZ }).status).toBe(
			"no-candidate",
		);
		expect(existsSync(join(dir, "weekly-repair-draft-2026-W50.md"))).toBe(false);
	});

	test("r62 F7: twice-rejected and proposed keys never top the draft; once-rejected stays eligible", () => {
		const rejected = (key: string, day: string) =>
			JSON.stringify({ v: 1, ts: `${day}T02:00:00Z`, key, event: "rejected" });
		const proposed = (key: string, day: string) =>
			JSON.stringify({ v: 1, ts: `${day}T02:00:00Z`, key, event: "proposed", via: "card" });
		const lines = [
			seen("twice-out", "2026-12-01"),
			seen("twice-out", "2026-12-02"),
			seen("twice-out", "2026-12-03"),
			seen("twice-out", "2026-12-04"),
			rejected("twice-out", "2026-12-04"),
			rejected("twice-out", "2026-12-05"),
			seen("open-card", "2026-12-01"),
			seen("open-card", "2026-12-02"),
			seen("open-card", "2026-12-03"),
			seen("open-card", "2026-12-04"),
			proposed("open-card", "2026-12-04"),
			seen("once-out", "2026-12-01"),
			seen("once-out", "2026-12-02"),
			seen("once-out", "2026-12-03"),
			rejected("once-out", "2026-12-04"),
			seen("plain", "2026-12-01"),
			seen("plain", "2026-12-02"),
			seen("plain", "2026-12-03"),
		];
		writeFileSync(ledger, `${lines.join("\n")}\n`);
		const cand = pickWeeklyRepairCandidate(parseLedger(readFileSync(ledger, "utf8")), NOW);
		expect(cand?.key).toBe("once-out");
		expect(cand?.distinctDays).toBe(3);
	});

	test("no ledger or no eligible candidate writes nothing", () => {
		expect(maybeWriteWeeklyRepairDraft({ ledgerPath: ledger, outputDir: dir, now: NOW, timeZone: TZ }).status).toBe(
			"no-candidate",
		);
		writeFileSync(
			ledger,
			`${seen("persona-c", "2026-12-01", "persona")}\n${seen("persona-c", "2026-12-02", "persona")}\n`,
		);
		expect(maybeWriteWeeklyRepairDraft({ ledgerPath: ledger, outputDir: dir, now: NOW, timeZone: TZ }).status).toBe(
			"no-candidate",
		);
		expect(existsSync(join(dir, "weekly-repair-draft-2026-W50.md"))).toBe(false);
	});

	test("the hourly sweep writes the draft once and does not rewrite it", () => {
		writeFileSync(
			ledger,
			`${seen("fix-a", "2026-12-01")}\n${seen("fix-a", "2026-12-02")}\n${seen("fix-a", "2026-12-03")}\n`,
		);
		writeFileSync(experiments, "# 실험 장부\n");
		const events: string[] = [];
		const clock = new FakeClock(NOW);
		const ctx = {
			clock,
			log: { info: (event: string) => void events.push(event), warn: (event: string) => void events.push(event) },
			options: { config: { workspaceDir: dir, timezone: TZ } },
		} as unknown as DaemonContext;
		const sweep = new DaemonExperimentsSweep(ctx);
		sweep.maybeSweep();
		expect(events).toEqual(["weekly_repair_draft_written"]);
		const path = join(dir, "weekly-repair-draft-2026-W50.md");
		expect(existsSync(path)).toBe(true);
		const body = readFileSync(path, "utf8");

		clock.advance(EXPERIMENTS_SWEEP_INTERVAL_MS);
		sweep.maybeSweep();
		expect(events).toEqual(["weekly_repair_draft_written"]);
		expect(readFileSync(path, "utf8")).toBe(body);
	});
});
