// 자체회고 루틴(자료 수집·회고 검사·후보 장부 연계·레지스트리 연결)의 단위·회귀 테스트.
// 장부는 고정 epoch 인라인 DDL로 만들고 읽기 전용 수집기를 부르기 전에 닫는다. 대기·실시간 시계는 쓰지 않는다.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createLogger } from "../src/log";
import { byteLength, redact } from "../src/redact";
import { appendEvent, DEFAULT_CANDIDATES, foldCandidates, runCandidateProposals } from "../src/review/candidates";
import { parseLedger } from "../src/review/ledger";
import { ROUTINES, routineContext } from "../src/routines/registry";
import { checkSelfRetro, collectSelfRetro, reflectionPath } from "../src/routines/self-retro-collect";

const NOW = Date.parse("2026-12-13T00:00:00Z"); // Asia/Seoul 기준 2026-12-13 09:00
const TZ = "Asia/Seoul";
const HOUR = 3_600_000;
const DATE = "2026-12-13";
const KEY = "daemon-log-burst";
const COMPLAINT = "다시 해 주세요 같은 오류가 또 났습니다";

let homeDir = "";
let workspaceDir = "";

beforeEach(() => {
	homeDir = mkdtempSync(join(tmpdir(), "jabbu-self-retro-"));
	workspaceDir = join(homeDir, "workspace");
	mkdirSync(workspaceDir, { recursive: true });
});

afterEach(() => {
	rmSync(homeDir, { recursive: true, force: true });
});

const collect = (extra: { hours?: number; maxBytes?: number; repos?: readonly string[] } = {}) =>
	collectSelfRetro({ homeDir, workspaceDir, now: NOW, timezone: TZ, ...extra });
const check = () => checkSelfRetro({ workspaceDir, now: NOW, timezone: TZ });

function writeLogs(lines: readonly string[]): void {
	const path = join(homeDir, "logs", "jabbu.log");
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${lines.join("\n")}\n`);
}

function writeFileUnderHome(rel: string, text: string): void {
	const path = join(homeDir, rel);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

function writeWorkspaceFile(rel: string, text: string): void {
	const path = join(workspaceDir, rel);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

/** 창 안/밖을 섞은 여섯 줄: 재시작 2·drain 1·stall 1·backfill 1. 창 밖 daemon_fatal은 세지 않는다. */
const LOG_LINES = [
	`ts=2026-12-12T08:00:00.000Z level=info event=daemon_start x=1`,
	`ts=2026-12-12T08:10:00.000Z level=warn event=event_loop_blocked x=1`,
	`ts=2026-12-12T08:20:00.000Z level=info event=drain_cut x=1`,
	`ts=2026-12-12T08:30:00.000Z level=info event=backfill_message_retryable x=1`,
	`ts=2026-12-12T08:40:00.000Z level=info event=daemon_exit x=1`,
	`ts=2026-11-30T00:00:00.000Z level=error event=daemon_fatal x=1`,
];

const SCHEMA = [
	"CREATE TABLE inbound (inbound_id INTEGER PRIMARY KEY, state TEXT NOT NULL, created_at INTEGER NOT NULL)",
	"CREATE TABLE deliveries (delivery_id INTEGER PRIMARY KEY, state TEXT NOT NULL, redelivered INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)",
	"CREATE TABLE approvals (approval_id INTEGER PRIMARY KEY, status TEXT NOT NULL, created_at INTEGER NOT NULL)",
	"CREATE TABLE monitor_events (event_id INTEGER PRIMARY KEY, stage TEXT NOT NULL, created_at INTEGER NOT NULL)",
	"CREATE TABLE tasks (task_id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at INTEGER NOT NULL)",
	"CREATE TABLE task_transitions (task_id TEXT NOT NULL, from_status TEXT NOT NULL, to_status TEXT NOT NULL)",
];

/** 다섯 장부: 미응답·실패, 오류·재전송, 거부·대기, 실패·건너뜀, 첫 시도 통과 1/2. */
function seedLedger(): void {
	const db = new Database(join(homeDir, "jabbu.db"), { strict: true });
	try {
		for (const ddl of SCHEMA) db.run(ddl);
		const at = NOW - 2 * HOUR;
		db.run("INSERT INTO inbound VALUES (1, 'pending', ?)", [at]);
		db.run("INSERT INTO inbound VALUES (2, 'failed_notified', ?)", [at]);
		db.run("INSERT INTO deliveries VALUES (1, 'failed_ambiguous', 0, ?)", [at]);
		db.run("INSERT INTO deliveries VALUES (2, 'confirmed', 1, ?)", [at]);
		db.run("INSERT INTO approvals VALUES (1, 'denied', ?)", [at]);
		db.run("INSERT INTO approvals VALUES (2, 'pending', ?)", [at]);
		db.run("INSERT INTO monitor_events VALUES (1, 'failed', ?)", [at]);
		db.run("INSERT INTO monitor_events VALUES (2, 'skipped', ?)", [at]);
		db.run("INSERT INTO tasks VALUES ('t-1', 'done', ?)", [at]);
		db.run("INSERT INTO tasks VALUES ('t-2', 'done', ?)", [at]);
		// t-2만 blocked→working을 거쳤다: 첫 시도 통과는 t-1 하나.
		db.run("INSERT INTO task_transitions VALUES ('t-2', 'blocked', 'working')");
	} finally {
		db.close();
	}
}

function message(ts: string, body: Record<string, unknown>): string {
	return JSON.stringify({ timestamp: ts, type: "message", message: body });
}

const USAGE = { input: 1000, cacheRead: 200, cacheWrite: 1000, cost: { total: 0.5 } };
/** assistant 두 건은 m1 <100k($1.00), 한 건은 cacheWrite 200k라 100-300k이며 aborted 1·불만 2·재전송 1. */
const SESSION_LINES = [
	message("2026-12-12T01:00:00.000Z", { role: "user", content: COMPLAINT }),
	message("2026-12-12T01:01:00.000Z", { role: "assistant", model: "m1", usage: USAGE }),
	message("2026-12-12T01:02:00.000Z", { role: "user", content: COMPLAINT }),
	message("2026-12-12T01:03:00.000Z", { role: "assistant", model: "m1", stopReason: "aborted", usage: USAGE }),
	message("2026-12-12T01:04:00.000Z", {
		role: "assistant",
		model: "m1",
		usage: { input: 1000, cacheRead: 200, cacheWrite: 200_000, cost: { total: 0.25 } },
	}),
];

/** 같은 규칙 위반 세 건(창 안) + 규칙 한 줄: 14일 3회 재발 하나. */
function seedCorrections(): void {
	writeWorkspaceFile("corrections/rules.tsv", "id\ttext\tsource\nr-answer-short\t답은 짧게\towner.md\n");
	const entry = (date: string): string =>
		JSON.stringify({
			inboundId: 1,
			date,
			rule: "r-answer-short",
			miss: "짧게 답하지 않았다",
			threadRef: null,
			quote: "발화",
		});
	writeWorkspaceFile(
		"corrections/ledger.jsonl",
		`${["2026-12-10", "2026-12-11", "2026-12-12"].map(entry).join("\n")}\n`,
	);
}

/** 판정일이 지난 `대기` 하나와 `반증` 하나. */
function writeExperiments(): void {
	writeWorkspaceFile(
		"experiments.md",
		[
			"# 실험",
			"",
			"## E-20261201-01",
			"- 가설: 로그가 줄면 재시작이 준다",
			"- 판정일: 2026-12-05",
			"- 판정: 대기",
			"",
			"## E-20261201-02",
			"- 가설: 캐시 쓰기를 줄이면 비용이 준다",
			"- 판정일: 2026-12-20",
			"- 판정: 반증",
			"",
		].join("\n"),
	);
}

const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_DATE: "2026-12-12T12:00:00Z",
	GIT_COMMITTER_DATE: "2026-12-12T12:00:00Z",
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@t",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@t",
};

function gitIn(repo: string, args: readonly string[]): void {
	const result = Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe", env: GIT_ENV });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
}

/** 창 안 커밋 두 건(제목 하나만 hotfix)을 가진 진짜 git 저장소. 커밋 시각은 고정한다. */
function makeRepo(): string {
	const repo = join(homeDir, "repo");
	const init = Bun.spawnSync(["git", "init", repo], { stdout: "pipe", stderr: "pipe", env: GIT_ENV });
	if (init.exitCode !== 0) throw new Error(init.stderr.toString());
	for (const [file, subject] of [
		["a.txt", "첫 커밋"],
		["b.txt", "hotfix: 로그 폭주"],
	] as const) {
		writeFileSync(join(repo, file), subject);
		gitIn(repo, ["add", file]);
		gitIn(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", subject]);
	}
	return repo;
}

describe("collectSelfRetro", () => {
	test("여섯 자료원을 모두 모아 절마다 실제 값을 적고 요약 결론을 낸다", () => {
		writeLogs(LOG_LINES);
		seedLedger();
		writeFileUnderHome("sessions/origin/e1/a.jsonl", `${SESSION_LINES.join("\n")}\n`);
		seedCorrections();
		writeExperiments();
		const repo = makeRepo();
		const missingRepo = join(homeDir, "no-such-repo");

		const result = collect({ repos: [repo, missingRepo] });

		expect(result).toMatchObject({ ok: true, truncated: false });
		expect(result.text).toContain(`최근 24시간 자체회고 자료 · ${DATE}`);

		expect(result.text).toContain("## 로그");
		expect(result.text).toContain("파일: logs/jabbu.log · 이벤트 5건 · warn 1 · error 0");
		expect(result.text).toContain("재시작 2 · drain 1 · stall 1 · backfill 1");
		expect(result.text).toContain("warn/error 상위: event_loop_blocked 1");

		expect(result.text).toContain("## 장부");
		expect(result.text).toContain("inbound 미응답 1 · 실패 1");
		expect(result.text).toContain("delivery 오류 1 · 재전송 1");
		expect(result.text).toContain("approval 거부 1 · 만료 0 · 답장 0 · 대기 1");
		expect(result.text).toContain("monitor 실패 1 · 건너뜀 1");
		expect(result.text).toContain("TASK 첫 시도 통과 1/2");
		expect(result.text).not.toContain("(없는 테이블:");

		expect(result.text).toContain("## 세션");
		expect(result.text).toContain("파일 1개 · aborted 1 · error 0 · 오너 재전송 1 · 불만 2 · cacheWrite≥150k 1");
		expect(result.text).toContain("모델×컨텍스트: m1 <100k 2회 $1.00 · m1 100-300k 1회 $0.25");

		expect(result.text).toContain("## 교정 재발");
		expect(result.text).toContain("r-answer-short");
		expect(result.alerts.recurringRules).toBe(1);

		expect(result.text).toContain("## 실험");
		expect(result.text).toContain("판정일 도래: E-20261201-01 (대기)");
		expect(result.alerts.refutedExperiments).toBe(1);

		expect(result.text).toContain("## 저장소");
		expect(result.text).toContain("repo: 커밋 2 · Revert/hotfix 1");
		expect(result.text).toContain("no-such-repo: 오류(exit 128)");

		expect(result.text).toContain("## 알림 판정");
		expect(result.text).toContain("결론: 요약");
		expect(result.alerts).toEqual({
			repeatedFailures: 0,
			recurringRules: 1,
			refutedExperiments: 1,
			complaints: 2,
			securityEvents: 0,
		});
	});

	test("자료원이 하나도 없어도 던지지 않고 없음 줄과 SILENT로 답한다", () => {
		const result = collect();

		expect(result.ok).toBe(true);
		for (const line of [
			"logs/jabbu.log 없음",
			"jabbu.db 없음",
			"sessions/ 없음",
			"experiments.md 없음",
			"저장소 미설정(repos)",
			"결론: SILENT",
		]) {
			expect(result.text).toContain(line);
		}
		expect(result.alerts).toEqual({
			repeatedFailures: 0,
			recurringRules: 0,
			refutedExperiments: 0,
			complaints: 0,
			securityEvents: 0,
		});
	});

	test("홈 디렉터리 자체가 없으면 ok false와 한 줄만 돌려준다", () => {
		const gone = join(homeDir, "gone");
		const result = collectSelfRetro({ homeDir: gone, workspaceDir, now: NOW, timezone: TZ });

		expect(result).toMatchObject({ ok: false, truncated: false });
		expect(result.text).toBe(`홈 디렉터리 없음: ${gone}`);
	});

	test("하위 에이전트 전사만 있으면 세션 절은 파일 0개로 답한다", () => {
		writeFileUnderHome(
			"sessions/origin/e1/sub/deep.jsonl",
			`${message("2026-12-12T01:00:00.000Z", { role: "assistant", model: "m1", usage: USAGE })}\n`,
		);

		const result = collect();

		expect(result.text).toContain("## 세션");
		expect(result.text).toContain("파일 0개");
		expect(result.text).toContain("모델×컨텍스트: 없음");
		expect(result.text).not.toContain("파일 1개");
	});

	test("로그에 남은 가짜 비밀 토큰은 마스킹되고 로그 절은 정상으로 나온다", () => {
		writeLogs(["ts=2026-12-12T08:00:00.000Z level=warn event=webhook_xoxb-TEST-0_rejected x=1"]);

		const result = collect();

		expect(result.text).not.toContain("xoxb-TEST-0");
		expect(result.text).toContain("[REDACTED]");
		expect(result.text).toContain("파일: logs/jabbu.log · 이벤트 1건 · warn 1 · error 0");
	});

	test("상한을 넘으면 잘림 표지를 붙이고 상한 바이트 안에 맞춘다", () => {
		writeLogs(
			Array.from({ length: 40 }, (_, i) => `ts=2026-12-12T0${i % 9}:00:00.000Z level=info event=tick_${i} x=${i}`),
		);

		const result = collect({ maxBytes: 400 });

		expect(result.truncated).toBe(true);
		expect(byteLength(result.text)).toBeLessThanOrEqual(400);
		expect(result.text).toContain("(잘림: 상한 400바이트)");
	});

	test("잘림 안내 줄조차 안 들어가는 상한이면 안내 없이 상한 안에서 자른다", () => {
		writeLogs(
			Array.from({ length: 40 }, (_, i) => `ts=2026-12-12T0${i % 9}:00:00.000Z level=info event=tick_${i} x=${i}`),
		);

		const result = collect({ maxBytes: 20 });

		expect(result.truncated).toBe(true);
		expect(byteLength(result.text)).toBeLessThanOrEqual(20);
	});
});

/** 오늘 회고 파일 경로에 본문을 쓴다. */
function writeReflection(text: string): string {
	const path = reflectionPath(workspaceDir, NOW, TZ);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	return path;
}

describe("checkSelfRetro", () => {
	test("회고 파일이 없으면 missing_reflection", () => {
		expect(reflectionPath(workspaceDir, NOW, TZ)).toBe(join(workspaceDir, "reflections", `${DATE}.md`));
		expect(check()).toEqual({ ok: false, text: "SELF_PROBLEM missing_reflection" });
	});

	test("빈 회고 파일은 empty_reflection", () => {
		writeReflection("");
		expect(check()).toEqual({ ok: false, text: "SELF_PROBLEM empty_reflection" });
	});

	test("비밀 모양이 남으면 secret_shape", () => {
		writeReflection(`## 잘한 것\n- xoxb-TEST-0 를 지웠다\n`);
		expect(check()).toEqual({ ok: false, text: "SELF_PROBLEM secret_shape" });
	});

	test("candidates.jsonl의 깨진 줄은 줄 번호와 함께 candidates_bad_line", () => {
		writeReflection("# 회고\n- 정상\n");
		writeWorkspaceFile("candidates.jsonl", "{not json\n");
		expect(check()).toEqual({ ok: false, text: "SELF_PROBLEM candidates_bad_line:1" });
	});

	test("깨진 줄이 여럿이면 줄마다 candidates_bad_line을 낸다", () => {
		writeReflection("# 회고\n- 정상\n");
		writeWorkspaceFile("candidates.jsonl", "{not json\n\n{still not json\n");
		expect(check()).toEqual({
			ok: false,
			text: "SELF_PROBLEM candidates_bad_line:1\nSELF_PROBLEM candidates_bad_line:3",
		});
	});

	test("올바른 seen 줄만 있으면 SELF_OK", () => {
		writeReflection("# 회고\n- 정상\n");
		const ledgerPath = join(workspaceDir, "candidates.jsonl");
		appendEvent(ledgerPath, {
			v: 1,
			ts: "2026-12-12T00:00:00.000Z",
			key: KEY,
			event: "seen",
			day: "2026-12-12",
			kind: "fix",
			evidence: `reflections/${DATE}.md`,
			summary: "로그 폭주",
		});

		expect(check()).toEqual({ ok: true, text: "SELF_OK" });
	});
});

describe("후보 장부 연계", () => {
	test("같은 key의 seen 3일은 접으면 distinctDays 3이고 승인 카드가 그 key를 올린다", async () => {
		const ledgerPath = join(workspaceDir, "candidates.jsonl");
		const days = ["2026-12-10", "2026-12-11", "2026-12-12"];
		for (const day of days) {
			appendEvent(ledgerPath, {
				v: 1,
				ts: `${day}T00:00:00.000Z`,
				key: KEY,
				event: "seen",
				day,
				kind: "fix",
				evidence: `reflections/${day}.md`,
				summary: "로그 폭주",
			});
		}

		const folded = foldCandidates(parseLedger(readFileSync(ledgerPath, "utf8")), NOW, { windowDays: 14 });
		expect(folded).toHaveLength(1);
		expect(folded[0]?.distinctDays).toBe(3);

		const raised = await runCandidateProposals(
			{
				ledgerPath,
				experimentsPath: join(workspaceDir, "experiments.md"),
				settings: DEFAULT_CANDIDATES,
				timezone: TZ,
				now: () => NOW,
				requestApproval: async () => "timeout",
				log: createLogger({ sink: () => {}, clock: { now: () => NOW }, redact }),
			},
			{ frozen: false, draining: false, openCards: 0 },
		);
		expect(raised).toEqual([KEY]);
	});
});

describe("레지스트리·절차", () => {
	test("selfRetro는 구현으로 표시되고 collect·check·verify 단계가 내장 수집기·검사기를 부른다", () => {
		expect(ROUTINES.selfRetro.implemented).toBe(true);
		const ctx = routineContext("selfRetro", { homeDir, workspaceDir, timezone: TZ, now: NOW });

		const collected = ROUTINES.selfRetro.stage("collect", ctx);
		expect(collected.ok).toBe(true);
		expect(collected.text).toContain("## 로그");
		expect(collected.text).toContain("logs/jabbu.log 없음");

		expect(ROUTINES.selfRetro.stage("check", ctx).text).toBe("SELF_PROBLEM missing_reflection");
		expect(ROUTINES.selfRetro.stage("verify", ctx).ok).toBe(false);
	});

	test("--json은 상한·알림까지 한 줄 JSON으로 돌려준다", () => {
		const ctx = routineContext("selfRetro", {
			homeDir,
			workspaceDir,
			timezone: TZ,
			now: NOW,
			args: ["--json"],
		});

		const collected = ROUTINES.selfRetro.stage("collect", ctx);
		const parsed = JSON.parse(collected.text) as {
			ok: boolean;
			hours: number;
			truncated: boolean;
			text: string;
			alerts: Record<string, number>;
		};

		expect(parsed.ok).toBe(true);
		expect(parsed.hours).toBe(24);
		expect(parsed.truncated).toBe(false);
		expect(parsed.text).toContain("## 로그");
		expect(Object.keys(parsed.alerts).sort()).toEqual([
			"complaints",
			"recurringRules",
			"refutedExperiments",
			"repeatedFailures",
			"securityEvents",
		]);
	});

	test("절차문은 후보 장부·게이트·무음 표지를 실제 경로로 채운다", () => {
		const ctx = routineContext("selfRetro", { homeDir, workspaceDir, timezone: TZ, now: NOW });

		const prompt = ROUTINES.selfRetro.procedure(ctx);

		expect(prompt).toContain(homeDir);
		expect(prompt).toContain(workspaceDir);
		expect(prompt).toContain("candidates.jsonl");
		expect(prompt).toContain("routine check selfRetro");
		expect(prompt).toContain("[SILENT]");
	});
});
