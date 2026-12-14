import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonExperimentsSweep, EXPERIMENTS_SWEEP_INTERVAL_MS } from "../src/daemon/daemon-experiments-sweep";
import { checkExperimentsArchiveSize, checkExperimentsSize } from "../src/daemon/doctor-experiments-check";
import { parseMonitorSpec } from "../src/monitors/spec";
import {
	archivePathOf,
	EXPERIMENTS_CAP_BYTES,
	monthlyArchivePathOf,
	planRotation,
	rotateExperiments,
	splitExperiments,
} from "../src/review/experiments-rotate";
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
import { trackedTempDir } from "./helpers/tracked-temp-dir";

describe("weekly-improvement", () => {
	const PKG = join(import.meta.dir, "..", "examples", "monitors", "weekly-improvement");
	const COLLECT = join(PKG, "collect.py");
	const MEETING = join(PKG, "meeting.py");
	const NOW = "2026-11-08T06:00:00+09:00";
	const SECTIONS = ["## 소스 상태", "## 자체회고", "## 모니터 실행", "## TASK", "## 경고 이벤트", "## 지난 회의"];

	const dirs: string[] = [];
	const tempDir = (prefix: string): string => trackedTempDir(dirs, prefix);
	afterAll(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	function py(args: string[]): { code: number; out: string; err: string } {
		// 기대값이 KST라 봇 시간대를 고정한다(없으면 ~/.jabbu/config.json·시스템 시간대를 따라 CI(UTC)에서 깨진다).
		const run = Bun.spawnSync(["python3", ...args], {
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, JABBU_TZ: "Asia/Seoul" },
		});
		return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
	}

	const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
	const kst = (local: string): number => Date.parse(`${local}+09:00`);

	function reflection(marker: string): string {
		return [
			`# ${marker}`,
			"",
			"## 어제 다음 행동 추적",
			`- 추적-${marker}`,
			"",
			"## 문제",
			`1. 문제-${marker}`,
			"",
			"## 다음 행동",
			`- 행동-${marker}`,
			"",
			"## 오너 알림 판정",
			`- 판정-${marker}`,
			"",
		].join("\n");
	}

	const HEADER = "| ID | 제목 | 근거 | 제안 | 검토 | 결정 | TASK |\n|---|---|---|---|---|---|---|";

	function meetingDoc(week: string, rows: string[]): string {
		return [
			`# 주간 개선 회의 ${week}`,
			"기간: 2026-11-02 ~ 2026-11-08 (KST)",
			"제안자: 메인 모델 · 검토자: 검토 모델",
			"",
			"## 안건",
			HEADER,
			...rows,
			"",
		].join("\n");
	}

	function row(
		id: string,
		cells: Partial<Record<"title" | "evidence" | "proposal" | "review" | "decision" | "task", string>> = {},
	) {
		const c = {
			title: `제목-${id}`,
			evidence: "429 재발 (자체회고 2026-11-02)",
			proposal: "config.yml 폴백 추가",
			review: "동의: 근거 충분",
			decision: "대기",
			task: "-",
			...cells,
		};
		return `| ${id} | ${c.title} | ${c.evidence} | ${c.proposal} | ${c.review} | ${c.decision} | ${c.task} |`;
	}

	/** A full fixture home: 5 of 7 reflections, in- and out-of-window DB rows and log lines, two past meetings. */
	function fixtureHome(): string {
		const home = tempDir("weekly-improvement-home-");
		const reflections = join(home, "workspace", "reflections");
		mkdirSync(reflections, { recursive: true });
		for (const day of ["2026-11-01", "2026-11-02", "2026-11-04", "2026-11-06", "2026-11-07"]) {
			writeFileSync(join(reflections, `${day}.md`), reflection(`회고${day}`));
		}
		writeFileSync(join(reflections, "2026-10-31.md"), reflection("창밖회고"));
		writeFileSync(join(reflections, "2026-11-08.md"), reflection("창밖오늘회고"));

		const db = new Database(join(home, "jabbu.db"));
		db.run(`CREATE TABLE monitors (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE)`);
		db.run(`CREATE TABLE monitor_events (event_id INTEGER PRIMARY KEY AUTOINCREMENT, monitor_id TEXT NOT NULL,
		stage TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL)`);
		db.run(`CREATE TABLE tasks (task_id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL,
		created_at INTEGER NOT NULL, closed_at INTEGER)`);
		db.run(`INSERT INTO monitors VALUES ('m1','자체회고'),('m2','아침 브리핑'),('m3','창밖모니터')`);
		const event = db.prepare("INSERT INTO monitor_events (monitor_id, stage, error, created_at) VALUES (?,?,?,?)");
		event.run("m1", "delivered", null, kst("2026-11-01T23:30:00"));
		event.run("m1", "delivered", null, kst("2026-11-02T23:30:00"));
		event.run("m1", "failed", "429 Weekly Limit Exhausted\nstack line", kst("2026-11-03T23:30:00"));
		event.run("m1", "failed_no_retry", "stall_abort", kst("2026-11-04T23:30:00"));
		event.run("m2", "delivered", null, kst("2026-11-07T08:00:00"));
		event.run("m2", "failed", "창밖에러", kst("2026-10-31T08:00:00"));
		event.run("m2", "failed", "창밖에러끝", kst("2026-11-08T06:00:00"));
		event.run("m3", "failed", "창밖에러3", kst("2026-10-20T08:00:00"));
		const task = db.prepare("INSERT INTO tasks VALUES (?,?,?,?,?)");
		task.run("T-20261101-01", "열린작업", "working", kst("2026-11-01T10:00:00"), null);
		task.run("T-20261020-01", "검토작업", "review", kst("2026-10-20T10:00:00"), null);
		task.run("T-20261102-01", "끝난작업", "done", kst("2026-11-02T10:00:00"), kst("2026-11-03T10:00:00"));
		task.run("T-20261103-01", "취소작업", "cancelled", kst("2026-11-03T10:00:00"), kst("2026-11-04T10:00:00"));
		task.run("T-20261010-01", "창밖종료작업", "done", kst("2026-10-10T10:00:00"), kst("2026-10-15T10:00:00"));
		db.close();

		const logs = join(home, "logs");
		mkdirSync(logs);
		writeFileSync(
			join(logs, "jabbu.log"),
			[
				"ts=2026-10-31T20:59:59.000Z level=warn event=old_out_of_window",
				"ts=2026-10-31T21:00:00.000Z level=warn event=provider_limit_hit reason=x",
				"ts=2026-11-03T01:00:00.000Z level=warn event=provider_limit_hit reason=y",
				"ts=2026-11-04T01:00:00.000Z level=error event=turn_failed reason=z",
				"ts=2026-11-04T02:00:00.000Z level=info event=info_only_event",
				"not a logfmt line",
				"ts=2026-11-07T21:00:00.000Z level=error event=new_out_of_window",
				"",
			].join("\n"),
		);

		const meetings = join(home, "workspace", "meetings");
		mkdirSync(meetings);
		writeFileSync(
			join(meetings, "2026-W43.md"),
			meetingDoc("2026-W43", [
				row("P-2026W43-1", { title: "대기안건" }),
				row("P-2026W43-2", { title: "보류안건", decision: "보류" }),
			]),
		);
		writeFileSync(
			join(meetings, "2026-W44.md"),
			meetingDoc("2026-W44", [
				row("P-2026W44-1", { title: "채택무태스크", decision: "채택" }),
				row("P-2026W44-2", { title: "기각안건", decision: "기각" }),
				row("P-2026W44-3", { title: "채택유태스크", decision: "채택", task: "T-20261101-01" }),
			]),
		);
		return home;
	}

	describe("weekly-improvement collect.py", () => {
		test("AC-1: six sections in order, window-only data, missing dates, open past agenda", () => {
			const home = fixtureHome();
			const run = py([COLLECT, "--home", home, "--now", NOW]);
			expect(run.err).toBe("");
			expect(run.code).toBe(0);
			const out = run.out;

			const positions = SECTIONS.map((heading) => out.split("\n").indexOf(heading));
			expect(positions.every((at) => at >= 0)).toBe(true);
			expect([...positions].sort((a, b) => a - b)).toEqual(positions);

			const status = out.slice(out.indexOf("## 소스 상태"), out.indexOf("## 자체회고"));
			expect(status).toContain("reflections: ok (5/7일, 누락 2026-11-03, 2026-11-05)");
			for (const source of ["db: ok", "log: ok", "meetings: ok"]) expect(status).toContain(source);

			expect(out).toContain("### 2026-11-01");
			expect(out).toContain("문제-회고2026-11-01");
			expect(out).toContain("행동-회고2026-11-07");
			expect(out).not.toContain("추적-회고2026-11-01");
			expect(out).not.toContain("판정-회고2026-11-01");

			expect(out).toContain("자체회고: delivered 2 · failed 1 · failed_no_retry 1");
			expect(out).toContain("429 Weekly Limit Exhausted");
			expect(out).not.toContain("stack line");
			expect(out).toContain("아침 브리핑: delivered 1");

			expect(out).toContain("T-20261101-01 working 열린작업 (경과 6일)");
			expect(out).toContain("T-20261020-01 review 검토작업 (경과 18일)");
			expect(out).toContain("done 1 · cancelled 1");

			expect(out).toContain("provider_limit_hit 2");
			expect(out).toContain("turn_failed 1");
			expect(out).not.toContain("info_only_event");

			const past = out.slice(out.indexOf("## 지난 회의"));
			expect(past).toContain("P-2026W44-1 채택무태스크 채택 (2026-W44.md)");
			expect(past).toContain("P-2026W43-1 대기안건 대기 (2026-W43.md)");
			expect(past).toContain("P-2026W43-2 보류안건 보류 (2026-W43.md)");
			expect(past).toContain("P-2026W44-3 채택유태스크 채택 (2026-W44.md)");
			expect(past).toContain("T-20261101-01 working");
			expect(past).not.toContain("기각안건");

			for (const outside of [
				"창밖회고",
				"창밖오늘회고",
				"### 2026-10-31",
				"창밖에러",
				"창밖모니터",
				"창밖종료작업",
				"old_out_of_window",
				"new_out_of_window",
			]) {
				expect(out).not.toContain(outside);
			}
		});

		test("AC-2: DB untouched (sha256, no -wal/-journal); missing DB and reflections still exit 0", () => {
			const home = fixtureHome();
			const dbPath = join(home, "jabbu.db");
			const before = sha256(dbPath);
			const run = py([COLLECT, "--home", home, "--now", NOW]);
			expect(run.code).toBe(0);
			expect(sha256(dbPath)).toBe(before);
			for (const suffix of ["-wal", "-journal", "-shm"]) expect(existsSync(dbPath + suffix)).toBe(false);

			const empty = tempDir("weekly-improvement-empty-");
			const bare = py([COLLECT, "--home", empty, "--now", NOW]);
			expect(bare.code).toBe(0);
			expect(bare.out).toContain("## 소스 상태");
			for (const source of ["reflections: missing", "db: missing", "log: missing", "meetings: missing"]) {
				expect(bare.out).toContain(source);
			}
			expect(existsSync(join(empty, "jabbu.db"))).toBe(false);
		});

		test("argument errors exit 2", () => {
			for (const args of [
				["--now", "not-a-time"],
				["--days", "0"],
			]) {
				const run = py([COLLECT, ...args]);
				expect(run.code).toBe(2);
				expect(run.err).toContain("usage:");
			}
		});
	});

	describe("weekly-improvement meeting.py check", () => {
		const dir = tempDir("weekly-improvement-check-");
		const check = (name: string, text: string) => {
			const path = join(dir, name);
			writeFileSync(path, text);
			return py([MEETING, "check", path]);
		};

		test("AC-3: a valid minutes file and a no-agenda file pass", () => {
			const ok = check(
				"ok.md",
				meetingDoc("2026-W45", [
					row("P-2026W45-1"),
					row("P-2026W45-2", { evidence: "반복 (모니터 자체회고) (TASK T-20261027-02)", review: "수정: 범위 축소" }),
					row("P-2026W45-3", { evidence: "x (로그 event=turn_failed)", review: "반대: 근거 약함", decision: "채택" }),
					row("P-2026W45-4", { evidence: "x (회의 2026-W44)", review: "검토 실패: 시간 초과", task: "T-20261108-01" }),
					row("P-2026W45-5", { decision: "보류" }),
				]),
			);
			expect(ok.err).toBe("");
			expect(ok.code).toBe(0);
			const none = check(
				"none.md",
				"# 주간 개선 회의 2026-W45\n기간: 2026-11-02 ~ 2026-11-08 (KST)\n제안자: a/b · 검토자: c/d\n\n## 안건\n안건 없음\n",
			);
			expect(none.err).toBe("");
			expect(none.code).toBe(0);
		});

		const violations: Array<[string, string]> = [
			["bad-id", meetingDoc("2026-W45", [row("P-2026W45-6")])],
			["bad-id-shape", meetingDoc("2026-W45", [row("X-2026W45-1")])],
			["week-mismatch", meetingDoc("2026-W45", [row("P-2026W44-1")])],
			["decision", meetingDoc("2026-W45", [row("P-2026W45-1", { decision: "승인" })])],
			["no-tag", meetingDoc("2026-W45", [row("P-2026W45-1", { evidence: "그냥 느낌" })])],
			[
				"six-rows",
				meetingDoc(
					"2026-W45",
					[1, 2, 3, 4, 5, 5].map((n) => row(`P-2026W45-${n}`)),
				),
			],
			["pipe-in-cell", meetingDoc("2026-W45", [row("P-2026W45-1", { proposal: "a | b" })])],
			["review-prefix", meetingDoc("2026-W45", [row("P-2026W45-1", { review: "좋음" })])],
			["task-shape", meetingDoc("2026-W45", [row("P-2026W45-1", { task: "T-1" })])],
			["duplicate-id", meetingDoc("2026-W45", [row("P-2026W45-1"), row("P-2026W45-1")])],
			["no-title", meetingDoc("2026-W45", [row("P-2026W45-1")]).replace("# 주간 개선 회의 2026-W45", "# 회의")],
		];
		for (const [name, text] of violations) {
			test(`AC-3: violation ${name} exits 2 with a line-numbered message`, () => {
				const run = check(`${name}.md`, text);
				expect(run.code).toBe(2);
				expect(run.err).toMatch(/^줄 \d+: \S/m);
			});
		}
	});

	describe("weekly-improvement meeting.py decide", () => {
		const fresh = () => {
			const path = join(tempDir("weekly-improvement-decide-"), "2026-W45.md");
			writeFileSync(
				path,
				meetingDoc("2026-W45", [
					row("P-2026W45-1"),
					row("P-2026W45-2", { decision: "기각" }),
					row("P-2026W45-3", { decision: "보류" }),
				]),
			);
			return path;
		};
		const cells = (path: string, id: string) =>
			readFileSync(path, "utf8")
				.split("\n")
				.find((line) => line.startsWith(`| ${id} `))
				?.split("|")
				.map((cell) => cell.trim())
				.slice(1, -1);

		test("AC-4: 대기→채택 and --task are written, result still passes check", () => {
			const path = fresh();
			const adopt = py([MEETING, "decide", path, "P-2026W45-1=채택", "P-2026W45-3=기각"]);
			expect(adopt.err).toBe("");
			expect(adopt.code).toBe(0);
			expect(adopt.out.trim()).toBe("2");
			expect(cells(path, "P-2026W45-1")?.[5]).toBe("채택");
			expect(cells(path, "P-2026W45-3")?.[5]).toBe("기각");

			const linked = py([MEETING, "decide", path, "--task", "P-2026W45-1=T-20261108-01"]);
			expect(linked.code).toBe(0);
			expect(linked.out.trim()).toBe("1");
			expect(cells(path, "P-2026W45-1")?.slice(5)).toEqual(["채택", "T-20261108-01"]);
			expect(py([MEETING, "check", path]).code).toBe(0);
		});

		test("AC-4: decision and task in one call", () => {
			const path = fresh();
			const run = py([MEETING, "decide", path, "P-2026W45-1=채택", "--task", "P-2026W45-1=T-20261108-02"]);
			expect(run.code).toBe(0);
			expect(cells(path, "P-2026W45-1")?.slice(5)).toEqual(["채택", "T-20261108-02"]);
		});

		const rejected: Array<[string, string[]]> = [
			["unknown id", ["P-2026W45-9=채택"]],
			["기각→채택", ["P-2026W45-2=채택"]],
			["bad task shape", ["P-2026W45-1=채택", "--task", "P-2026W45-1=T-123"]],
			["task on a non-adopted row", ["--task", "P-2026W45-3=T-20261108-01"]],
			["bad decision value", ["P-2026W45-1=승인"]],
			["no change requested", []],
		];
		for (const [name, args] of rejected) {
			test(`AC-4: ${name} exits 2 and leaves the file byte-identical`, () => {
				const path = fresh();
				const before = sha256(path);
				const run = py([MEETING, "decide", path, ...args]);
				expect(run.code).toBe(2);
				expect(run.err).toMatch(/^(오류|줄 \d+): \S/m);
				expect(sha256(path)).toBe(before);
			});
		}
	});

	describe("weekly-improvement monitor.json", () => {
		test("AC-5: with @JABBU_HOME@ replaced by a temp home it parses; Sunday 06:00 KST cron, bot model, one procedure file", () => {
			const home = tempDir("weekly-improvement-install-");
			const scriptsRoot = join(home, "scripts");
			mkdirSync(scriptsRoot);
			const installed = join(scriptsRoot, "weekly-improvement-procedure.md");
			copyFileSync(join(PKG, "procedure.md"), installed);
			const template = readFileSync(join(PKG, "monitor.json"), "utf8");
			expect(JSON.parse(template).procedureFiles).toEqual(["@JABBU_HOME@/scripts/weekly-improvement-procedure.md"]);
			const raw = JSON.parse(template.replaceAll("@JABBU_HOME@", home));
			expect(raw.procedureFiles).toEqual([installed]);
			const spec = parseMonitorSpec(raw, { scriptsRoot, defaultTimezone: "Asia/Seoul" });
			expect(spec.trigger).toEqual({ kind: "cron", schedule: "0 6 * * 0", timezone: "Asia/Seoul" });
			expect(spec.model).toBeUndefined(); // the bot's default model
			expect(spec.procedureFiles).toHaveLength(1);
			expect("channel" in spec).toBe(false);
		});

		test("procedure.md names installed paths only through @JABBU_HOME@", () => {
			const procedure = readFileSync(join(PKG, "procedure.md"), "utf8");
			expect(procedure).toContain("python3 @JABBU_HOME@/scripts/weekly-improvement-collect.py");
			expect(procedure).toContain("python3 @JABBU_HOME@/scripts/weekly-improvement-meeting.py check");
			expect(procedure).not.toMatch(/\/home\//);
		});

		// the installer picks the reviewer; no provider is assumed.
		test("the reviewer model is an install-time placeholder on its own line, explained in the README", () => {
			const procedure = readFileSync(join(PKG, "procedure.md"), "utf8");
			const lines = procedure.split("\n").filter((line) => line.includes("@REVIEWER_MODEL@"));
			expect(lines).toEqual(['- tasks[0]: `model: "@REVIEWER_MODEL@"` — 설치할 때 고른 검토 모델이다.']);
			const readme = readFileSync(join(PKG, "README.md"), "utf8");
			expect(readme).toContain("@REVIEWER_MODEL@");
			for (const file of ["procedure.md", "README.md", "monitor.json"]) {
				expect(readFileSync(join(PKG, file), "utf8")).not.toMatch(/"model":|gemini-4-argon|claude-opus|claude-sonnet/);
			}
		});
	});
});

describe("weekly-draft", () => {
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
			const again = maybeWriteWeeklyRepairDraft({
				ledgerPath: ledger,
				outputDir: dir,
				now: NOW + 60_000,
				timeZone: TZ,
			});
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
});

describe("experiments-rotate", () => {
	const TZ = "Asia/Seoul";
	// 2026-12-07 12:00 KST.
	const NOW = Date.UTC(2026, 11, 7, 3, 0, 0);
	const HEAD = "# 실험 장부\n\n규칙: 오래된 항목은 보관 파일로 옮긴다.\n\n";
	const ARCHIVE_HEAD = "# 실험 장부 보관(오래된 항목)\n";

	/** One entry; `verdict` is the text after `- 판정: `, or undefined for no verdict line. `pad` fills the body. */
	function entry(id: string, verdict: string | undefined, pad = 0): string {
		const lines = [`## E-${id} 제목 ${id}`, "- 가설: 본문", `- 판정일: 2026-01-01`];
		if (pad > 0) lines.push(`- 메모: ${"x".repeat(pad)}`);
		if (verdict !== undefined) lines.push(`- 판정: ${verdict}`);
		return `${lines.join("\n")}\n\n`;
	}

	let dir: string;
	let path: string;
	let archive: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "exp-rotate-"));
		path = join(dir, "experiments.md");
		archive = archivePathOf(dir);
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const rotate = (extra: Partial<Parameters<typeof rotateExperiments>[0]> = {}, capBytes = 400) =>
		rotateExperiments({ path, archivePath: archive, now: NOW, timeZone: TZ, capBytes, ...extra });

	describe("splitExperiments", () => {
		test("keeps the head, finds ids and verdicts; a non-entry `## ` section stays inside the entry", () => {
			const text = `${HEAD}${entry("20261101-01", "효과(2026-11-20) 좋음")}## 기타 절\n본문\n\n${entry("20261102-01", "대기")}${entry("20261103-01", "이상한 표기")}${entry("20261104-01", undefined)}`;
			const { head, entries } = splitExperiments(text);
			expect(head).toBe(HEAD);
			expect(entries.map((e) => [e.id, e.verdict, e.settledOn])).toEqual([
				["20261101-01", "효과", "2026-11-20"],
				["20261102-01", "대기", "2026-11-02"],
				["20261103-01", "none", "2026-11-03"],
				["20261104-01", "none", "2026-11-04"],
			]);
			expect(entries[0]?.raw).toBe(`${entry("20261101-01", "효과(2026-11-20) 좋음")}## 기타 절\n본문\n\n`);
			expect(entries.reduce((sum, e) => sum + e.bytes, 0)).toBe(Buffer.byteLength(text) - Buffer.byteLength(HEAD));
		});

		test("a verdict word needs a boundary: 효과없음·대기중·미달성 parse as none", () => {
			const text = `${entry("20261001-01", "효과없음")}${entry("20261002-01", "대기중")}${entry("20261003-01", "미달성")}${entry("20261004-01", "효과 좋음")}`;
			const { entries } = splitExperiments(text);
			expect(entries.map((e) => [e.id, e.verdict])).toEqual([
				["20261001-01", "none"],
				["20261002-01", "none"],
				["20261003-01", "none"],
				["20261004-01", "효과"],
			]);
		});

		test("a verdict after a `## ` subsection still belongs to the entry", () => {
			const text = `## E-20261001-01 제목\n- 가설: 본문\n## 참고\n- 메모: 추가 설명\n- 판정: 효과(2026-10-05)\n\n`;
			const { entries } = splitExperiments(text);
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({ verdict: "효과", settledOn: "2026-10-05" });
			expect(entries[0]?.raw).toBe(text);
		});

		test("a verdict-like line in the trailing ops log does not judge the unjudged last entry", () => {
			const text = `${HEAD}${entry("20261001-01", undefined)}## 방법\n- 메모: 본문\n\n## 운영 로그\n- 판정: 효과 2026-12-01\n`;
			const { entries } = splitExperiments(text);
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({ verdict: "none", settledOn: "2026-10-01" });
			expect(entries[0]?.raw).toBe(entry("20261001-01", undefined));
		});

		test("an entry heading inside a fenced code block does not split the entry", () => {
			const text = `## E-20261001-01 제목\n- 가설: 본문\n\`\`\`md\n## E-20261201-99 가짜\n\`\`\`\n- 판정: 효과(2026-10-05)\n\n`;
			const { entries } = splitExperiments(text);
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({ id: "20261001-01", verdict: "효과", settledOn: "2026-10-05" });
		});

		test("a settled verdict without a date falls back to the id date; `- 판정일` is not the verdict line", () => {
			const { entries } = splitExperiments(entry("20261105-01", "미달"));
			expect(entries[0]).toMatchObject({ verdict: "미달", settledOn: "2026-11-05" });
		});

		test("보류(종결) is parsed as settled and ages from its verdict date", () => {
			const { entries } = splitExperiments(entry("20261001-01", "보류(종결, 2026-10-12)"));
			expect(entries[0]).toMatchObject({ verdict: "보류(종결)", settledOn: "2026-10-12" });
		});
	});

	describe("rotateExperiments", () => {
		test("at or under the cap nothing is touched and no archive appears", () => {
			writeFileSync(path, `${HEAD}${entry("20261001-01", "효과(2026-10-02)")}`);
			const past = new Date(NOW - 10 * 86_400_000);
			utimesSync(path, past, past);
			const before = statSync(path);
			const result = rotate({}, EXPERIMENTS_CAP_BYTES);
			expect(result).toMatchObject({ status: "idle", moved: 0, overCap: false });
			expect(readFileSync(path, "utf8")).toBe(`${HEAD}${entry("20261001-01", "효과(2026-10-02)")}`);
			expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
			expect(existsSync(archive)).toBe(false);
		});

		test("over the cap, old settled entries move verbatim; the head and newer entries stay byte for byte", () => {
			const old1 = entry("20261001-01", "효과(2026-10-05) 끝", 300);
			const old2 = entry("20261002-01", "반증(2026-10-06)", 10);
			const old3 = entry("20261003-01", "미달(2026-10-07)", 10);
			const recent = entry("20261130-01", "효과(2026-12-01)", 10);
			const original = `${HEAD}${old1}${recent}${old2}${old3}`;
			writeFileSync(path, original);
			const result = rotate();
			expect(result).toMatchObject({ status: "rotated", moved: 3 });
			expect(readFileSync(path, "utf8")).toBe(`${HEAD}${recent}`);
			expect(readFileSync(archive, "utf8")).toBe(`# 실험 장부 보관(오래된 항목)\n${old1}${old2}${old3}`);
			const ids = (text: string) => splitExperiments(text).entries.map((e) => e.id);
			expect([...ids(readFileSync(path, "utf8")), ...ids(readFileSync(archive, "utf8"))].sort()).toEqual(
				ids(original).sort(),
			);
			expect(readdirSync(dir).filter((f) => f.includes(".tmp-"))).toEqual([]);
		});

		test("an entry with a subsection rotates whole: no verdict line is left dangling in the ledger", () => {
			const body = `## E-20261001-01 제목\n- 가설: 본문\n- 메모: ${"x".repeat(300)}\n## 참고\n- 메모: 추가 설명\n- 판정: 효과(2026-10-05)\n\n`;
			writeFileSync(path, `${HEAD}${body}`);
			expect(rotate()).toMatchObject({ status: "rotated", moved: 1 });
			expect(readFileSync(path, "utf8")).toBe(HEAD);
			expect(readFileSync(archive, "utf8")).toBe(`# 실험 장부 보관(오래된 항목)\n${body}`);
		});

		test("old 대기·보류·none entries move with a ` (판정 없음)` mark on the heading only; recent ones stay", () => {
			const waiting = entry("20261001-01", "대기", 300);
			const hold = entry("20261002-01", "보류(2026-10-09)");
			const none = entry("20261003-01", undefined);
			const odd = entry("20261004-01", "모름");
			const recentWaiting = entry("20261120-01", "대기");
			writeFileSync(path, `${HEAD}${waiting}${hold}${none}${odd}${recentWaiting}`);
			rotate();
			const mark = (raw: string) => raw.replace("\n", " (판정 없음)\n");
			expect(readFileSync(archive, "utf8")).toBe(
				`# 실험 장부 보관(오래된 항목)\n${mark(waiting)}${mark(hold)}${mark(none)}${mark(odd)}`,
			);
			expect(readFileSync(path, "utf8")).toBe(`${HEAD}${recentWaiting}`);
		});

		test("exactly 30 days stays, 31 days moves (Seoul calendar day, not UTC)", () => {
			const day30 = entry("20261107-01", undefined, 300);
			const day31 = entry("20261106-01", undefined);
			writeFileSync(path, `${HEAD}${day31}${day30}`);
			// 2026-12-06T16:00Z is already 12-07 in Seoul but still 12-06 in UTC (where 11-06 would be only 30 days old).
			rotate({ now: Date.UTC(2026, 11, 6, 16, 0, 0) });
			expect(splitExperiments(readFileSync(path, "utf8")).entries.map((e) => e.id)).toEqual(["20261107-01"]);
			expect(splitExperiments(readFileSync(archive, "utf8")).entries.map((e) => e.id)).toEqual(["20261106-01"]);
		});

		test("a verdict line without a date ages from the id date", () => {
			writeFileSync(path, `${HEAD}${entry("20261001-01", "효과", 300)}${entry("20261201-01", "효과(2026-12-02)")}`);
			expect(rotate()).toMatchObject({ moved: 1 });
			expect(readFileSync(archive, "utf8")).toContain("## E-20261001-01");
		});

		test("still over the cap after moving: overCap, and nothing newer is moved", () => {
			const recent = entry("20261201-01", "효과(2026-12-02)", 600);
			const old = entry("20261001-01", "효과(2026-10-05)");
			writeFileSync(path, `${HEAD}${old}${recent}`);
			const result = rotate();
			expect(result).toMatchObject({ status: "rotated", moved: 1, overCap: true });
			expect(result.keptBytes).toBe(Buffer.byteLength(`${HEAD}${recent}`));
			const again = rotate();
			expect(again).toMatchObject({ status: "idle", moved: 0, overCap: true });
			expect(readFileSync(path, "utf8")).toBe(`${HEAD}${recent}`);
		});

		test("idempotent, and an id already archived (died between the two writes) is not duplicated", () => {
			const old1 = entry("20261001-01", "효과(2026-10-05)", 300);
			const old2 = entry("20261002-01", "대기");
			writeFileSync(path, `${HEAD}${old1}${old2}`);
			writeFileSync(archive, `# 실험 장부 보관(오래된 항목)\n${old2.replace("\n", " (판정 없음)\n")}`);
			expect(rotate()).toMatchObject({ status: "rotated", moved: 2 });
			const archived = splitExperiments(readFileSync(archive, "utf8")).entries.map((e) => e.id);
			expect(archived).toEqual(["20261002-01", "20261001-01"]);
			expect(readFileSync(path, "utf8")).toBe(HEAD);
			expect(rotate()).toMatchObject({ status: "idle", moved: 0 });
		});

		test("an owner edit after a conflicted run is not lost: the archived copy is replaced, not skipped", () => {
			const original = entry("20261001-01", "대기", 300);
			writeFileSync(path, `${HEAD}${original}`);
			expect(rotate({ beforeSwap: () => appendFileSync(path, "- 늦게 붙은 줄\n") }).status).toBe("conflict");
			const edited = original
				.replace("- 가설: 본문", "- 가설: 수정된 가설")
				.replace("- 판정: 대기", "- 판정: 효과(2026-10-05)");
			writeFileSync(path, `${HEAD}${edited}- 늦게 붙은 줄\n`);
			expect(rotate()).toMatchObject({ status: "rotated", moved: 1 });
			expect(readFileSync(archive, "utf8")).toContain("수정된 가설");
			expect(readFileSync(archive, "utf8")).not.toContain("가설: 본문");
			expect(readFileSync(path, "utf8")).not.toContain("수정된 가설");
		});

		test("duplicate ids: only the entry the plan selected moves, the newer twin stays", () => {
			const old = entry("20261001-01", "효과(2026-10-05)", 300);
			const recent = entry("20261001-01", "효과(2026-12-02)");
			writeFileSync(path, `${HEAD}${old}${recent}`);
			const plan = planRotation(readFileSync(path, "utf8"), NOW, TZ, { capBytes: 400 });
			expect(plan.moveIds).toEqual(["20261001-01"]);
			const result = rotate();
			expect(result).toMatchObject({ status: "rotated", moved: 1 });
			expect(result.keptBytes).toBe(plan.keptBytes);
			expect(readFileSync(path, "utf8")).toBe(`${HEAD}${recent}`);
			expect(splitExperiments(readFileSync(archive, "utf8")).entries).toHaveLength(1);
		});

		test("on `conflict` the result reports the actual current size, still over the cap", () => {
			const original = `${HEAD}${entry("20261001-01", "효과(2026-10-05)", 300)}`;
			writeFileSync(path, original);
			const appended = "- 늦게 붙은 줄\n";
			const result = rotate({ beforeSwap: () => appendFileSync(path, appended) });
			expect(result.status).toBe("conflict");
			expect(result.keptBytes).toBe(Buffer.byteLength(`${original}${appended}`));
			expect(result.overCap).toBe(true);
		});

		test("a same-size rewrite with the mtime forged back still aborts: the check compares content", () => {
			const original = `${HEAD}${entry("20261001-01", "효과(2026-10-05)", 300)}`;
			writeFileSync(path, original);
			const before = statSync(path);
			const rewritten = original.replace("본문", "내용");
			expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(original));
			const result = rotate({
				beforeSwap: () => {
					writeFileSync(path, rewritten);
					utimesSync(path, before.atime, before.mtime);
				},
			});
			expect(result.status).toBe("conflict");
			expect(readFileSync(path, "utf8")).toBe(rewritten);
		});

		test("a line appended between the check and the rename is restored onto the new ledger", () => {
			writeFileSync(path, `${HEAD}${entry("20261001-01", "효과(2026-10-05)", 300)}`);
			const appended = "- 늦게 붙은 줄\n";
			const result = rotate({ afterCheck: () => appendFileSync(path, appended) });
			expect(result).toMatchObject({ status: "rotated", moved: 1 });
			expect(readFileSync(path, "utf8")).toBe(`${HEAD}${appended}`);
			expect(readFileSync(archive, "utf8")).toContain("## E-20261001-01");
		});

		test("a rewrite between the check and the rename is not restored as a tail", () => {
			const original = `${HEAD}${entry("20261001-01", "효과(2026-10-05)", 300)}`;
			writeFileSync(path, original);
			let conflicts = 0;
			// Larger than the original, so the old code appends its bytes past `before.size` onto the new ledger.
			const rewritten = `${original.replace("본문", "고친 본문")}- 덧붙인 줄\n`;
			const result = rotate({
				afterCheck: () => writeFileSync(path, rewritten),
				onTailConflict: () => {
					conflicts += 1;
				},
			});
			expect(result).toMatchObject({ status: "rotated", moved: 1 });
			expect(conflicts).toBe(1);
			expect(readFileSync(path, "utf8")).toBe(HEAD);
			expect(readFileSync(archive, "utf8")).toContain("## E-20261001-01");
		});

		test("a line appended during the swap aborts it: ledger keeps the append, no temp file, `conflict`", () => {
			writeFileSync(path, `${HEAD}${entry("20261001-01", "효과(2026-10-05)", 300)}`);
			const appended = "- 늦게 붙은 줄\n";
			const result = rotate({ beforeSwap: () => appendFileSync(path, appended) });
			expect(result.status).toBe("conflict");
			expect(readFileSync(path, "utf8")).toBe(`${HEAD}${entry("20261001-01", "효과(2026-10-05)", 300)}${appended}`);
			expect(readdirSync(dir).filter((f) => f.includes(".tmp-"))).toEqual([]);
			// The next pass finishes it, without duplicating the archived entry.
			expect(rotate()).toMatchObject({ status: "rotated", moved: 1 });
			expect(splitExperiments(readFileSync(archive, "utf8")).entries).toHaveLength(1);
		});

		test("a missing ledger is idle", () => {
			expect(rotate()).toEqual({ status: "idle", moved: 0, keptBytes: 0, overCap: false });
		});

		test("archiveSettled + monthlyArchivePathOf splits settled entries by month even under the cap", () => {
			const sep = entry("20260915-01", "효과(2026-09-20)");
			const oct = entry("20261001-01", "보류(종결, 2026-10-10)");
			const waitingOld = entry("20261002-01", "대기");
			const recent = entry("20261201-01", "반증(2026-12-02)");
			writeFileSync(path, `${HEAD}${sep}${oct}${waitingOld}${recent}`);
			const res = rotate(
				{ archiveSettled: true, archivePathFor: (e) => monthlyArchivePathOf(dir, e.settledOn) },
				EXPERIMENTS_CAP_BYTES,
			);
			expect(res).toMatchObject({ status: "rotated", moved: 2, overCap: false });
			expect(readFileSync(path, "utf8")).toBe(`${HEAD}${waitingOld}${recent}`);
			expect(readFileSync(monthlyArchivePathOf(dir, "2026-09-20"), "utf8")).toBe(
				`# 실험 장부 보관(오래된 항목)\n${sep}`,
			);
			expect(readFileSync(monthlyArchivePathOf(dir, "2026-10-10"), "utf8")).toBe(
				`# 실험 장부 보관(오래된 항목)\n${oct}`,
			);
		});

		test("the non-experiment ops section survives rotation of the entries above it", () => {
			const old = entry("20261001-01", "효과(2026-10-05)");
			const ops = "## 운영 변경 기록\n- 2026-10-02 스킬 신설 `example` — 승인 카드 설치(자동 기록, 실험 아님)\n";
			writeFileSync(path, `${HEAD}${old}${ops}`);
			const res = rotate({ archiveSettled: true, archivePathFor: (e) => monthlyArchivePathOf(dir, e.settledOn) }, 400);
			expect(res).toMatchObject({ status: "rotated", moved: 1 });
			expect(readFileSync(path, "utf8")).toBe(`${HEAD}${ops}`);
			expect(readFileSync(monthlyArchivePathOf(dir, "2026-10-05"), "utf8")).toBe(`${ARCHIVE_HEAD}${old}`);
		});

		test("the trailing ops log survives rotation of the unjudged last entry, which is not archived as settled", () => {
			const unjudged = entry("20261001-01", undefined, 300);
			const ops = "## 방법\n- 메모: 본문\n\n## 운영 로그\n- 판정: 효과 2026-12-01\n";
			writeFileSync(path, `${HEAD}${unjudged}${ops}`);
			// 2026-12-10: 9 days after the ops log's verdict date, so the old code archives the entry as settled.
			const res = rotate({ archiveSettled: true, now: Date.UTC(2026, 11, 10, 3, 0, 0) }, 400);
			expect(res).toMatchObject({ status: "rotated", moved: 1 });
			expect(readFileSync(path, "utf8")).toBe(`${HEAD}${ops}`);
			expect(readFileSync(archive, "utf8")).toBe(`${ARCHIVE_HEAD}${unjudged.replace("\n", " (판정 없음)\n")}`);
			expect(readFileSync(archive, "utf8")).not.toContain("## 운영 로그");
		});
	});

	describe("planRotation", () => {
		test("is pure: reports ids to move and the kept size", () => {
			const text = `${HEAD}${entry("20261001-01", "효과(2026-10-05)", 300)}${entry("20261201-01", "대기")}`;
			const plan = planRotation(text, NOW, TZ, { capBytes: 400 });
			expect(plan.moveIds).toEqual(["20261001-01"]);
			expect(plan.keptBytes).toBe(Buffer.byteLength(`${HEAD}${entry("20261201-01", "대기")}`));
			expect(plan.overCap).toBe(false);
		});
	});

	describe("DaemonExperimentsSweep", () => {
		test("rotates hourly and warns about an unfixable overflow once per day", () => {
			// Recent entries alone exceed the real 100 KiB cap, so rotation can never bring the ledger under it.
			writeFileSync(path, `${HEAD}${entry("20261205-01", "효과(2026-12-06)", EXPERIMENTS_CAP_BYTES + 100)}`);
			const clock = new FakeClock(NOW);
			const events: { level: string; event: string }[] = [];
			const record = (level: string) => (event: string) => void events.push({ level, event });
			const ctx = {
				clock,
				log: { info: record("info"), warn: record("warn") },
				options: { config: { workspaceDir: dir, timezone: TZ } },
			} as unknown as DaemonContext;
			const sweep = new DaemonExperimentsSweep(ctx);
			const warns = () => events.filter((e) => e.event === "experiments_over_cap").length;

			sweep.maybeSweep();
			expect(warns()).toBe(1);
			clock.advance(EXPERIMENTS_SWEEP_INTERVAL_MS);
			sweep.maybeSweep();
			expect(warns()).toBe(1);
			clock.advance(EXPERIMENTS_SWEEP_INTERVAL_MS / 2);
			sweep.maybeSweep();
			clock.advance(24 * 60 * 60_000);
			sweep.maybeSweep();
			expect(warns()).toBe(2);
		});

		test("moves old entries into the monthly archive file and logs `experiments_rotated`", () => {
			writeFileSync(
				path,
				`${HEAD}${entry("20261001-01", "효과(2026-10-05)", EXPERIMENTS_CAP_BYTES + 100)}${entry("20261205-01", undefined)}`,
			);
			const events: string[] = [];
			const ctx = {
				clock: new FakeClock(NOW),
				log: { info: (event: string) => void events.push(event), warn: (event: string) => void events.push(event) },
				options: { config: { workspaceDir: dir, timezone: TZ } },
			} as unknown as DaemonContext;
			new DaemonExperimentsSweep(ctx).maybeSweep();
			expect(events).toEqual(["experiments_rotated"]);
			expect(existsSync(monthlyArchivePathOf(dir, "2026-10-05"))).toBe(true);
			expect(existsSync(archive)).toBe(false);
		});

		test("under the cap, moves settled entries 7+ days after their verdict to that month's archive", () => {
			const old = entry("20261120-01", "효과(2026-11-25)");
			const fresh = entry("20261201-01", "반증(2026-12-01)");
			const waiting = entry("20261101-01", "대기");
			writeFileSync(path, `${HEAD}${old}${fresh}${waiting}`);
			const ctx = {
				clock: new FakeClock(NOW),
				log: { info: () => undefined, warn: () => undefined },
				options: { config: { workspaceDir: dir, timezone: TZ } },
			} as unknown as DaemonContext;
			new DaemonExperimentsSweep(ctx).maybeSweep();
			expect(readFileSync(path, "utf8")).toBe(`${HEAD}${fresh}${waiting}`);
			expect(readFileSync(monthlyArchivePathOf(dir, "2026-11-25"), "utf8")).toBe(
				`# 실험 장부 보관(오래된 항목)\n${old}`,
			);
		});
	});

	describe("checkExperimentsSize", () => {
		const collect = () => {
			const warnings: string[] = [];
			return { warnings, warn: (name: string, detail: string) => void warnings.push(`${name}: ${detail}`) };
		};

		test("silent below 90% and for a missing file; warns at 90% and over the cap", () => {
			const quiet = collect();
			checkExperimentsSize(path, quiet.warn);
			writeFileSync(path, "x".repeat(Math.floor(EXPERIMENTS_CAP_BYTES * 0.9) - 1));
			checkExperimentsSize(path, quiet.warn);
			expect(quiet.warnings).toEqual([]);

			const at90 = collect();
			writeFileSync(path, "x".repeat(Math.ceil(EXPERIMENTS_CAP_BYTES * 0.9)));
			checkExperimentsSize(path, at90.warn);
			expect(at90.warnings).toHaveLength(1);
			expect(at90.warnings[0]).toContain("experiments-archive-YYYY-MM.md");

			const over = collect();
			writeFileSync(path, "x".repeat(EXPERIMENTS_CAP_BYTES + 1));
			checkExperimentsSize(path, over.warn);
			checkExperimentsSize(path, over.warn);
			expect(over.warnings).toHaveLength(2);
		});
	});

	describe("checkExperimentsArchiveSize", () => {
		const collect = () => {
			const warnings: string[] = [];
			return { warnings, warn: (name: string, detail: string) => void warnings.push(`${name}: ${detail}`) };
		};

		test("silent with no archives and below 90% in total; warns when monthly files add up past 90%", () => {
			const none = collect();
			checkExperimentsArchiveSize(dir, none.warn);
			expect(none.warnings).toEqual([]);

			writeFileSync(join(dir, "experiments-archive-2026-10.md"), "x".repeat(50_000));
			writeFileSync(join(dir, "experiments-archive-2026-11.md"), "x".repeat(40_000));
			writeFileSync(join(dir, "experiments.md"), "x".repeat(10));
			const below = collect();
			checkExperimentsArchiveSize(dir, below.warn);
			expect(below.warnings).toEqual([]);

			writeFileSync(join(dir, "experiments-archive.md"), "x".repeat(10_000));
			const over = collect();
			checkExperimentsArchiveSize(dir, over.warn);
			expect(over.warnings).toHaveLength(1);
			expect(over.warnings[0]).toContain("100000 bytes in 3 file(s)");
		});

		test("a file in the workspace's place is silent, not a throw", () => {
			const file = join(dir, "not-a-dir");
			writeFileSync(file, "x");
			const c = collect();
			expect(() => checkExperimentsArchiveSize(file, c.warn)).not.toThrow();
			expect(c.warnings).toEqual([]);
		});
	});
});
