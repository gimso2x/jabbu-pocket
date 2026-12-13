// 자체회고 수집: 로그·장부·세션 비용·교정 재발·실험·저장소 git을 한 글자로 모아 마스킹·상한 안에서 돌려준다.
// 결과는 던지지 않고 값으로 돌려준다(데몬 루프·CLI·테스트가 그대로 쓴다). 자료원 하나가 없어도 수집은 성공이다.
import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { byteLength, truncateUtf8 } from "../redact";
import { dateIn } from "../review/candidates";
import { splitExperiments } from "../review/experiments-rotate";
import { parseLedger } from "../review/ledger";
import { hasTable } from "../turn/gc-ledger";
import { ledgerReport } from "./correction-ledger";
import { hasSecretShape, maskRoutineText } from "./secret-shape";
import { reposSection } from "./self-retro-repos";
import { collectSessionRetro } from "./self-retro-sessions";

export const SELF_RETRO_MAX_BYTES = 24 * 1024;
export const SELF_RETRO_DEFAULT_HOURS = 24;

export interface SelfRetroOptions {
	homeDir: string;
	workspaceDir: string;
	now: number;
	timezone: string;
	hours?: number;
	maxBytes?: number;
	repos?: readonly string[];
}

export interface SelfRetroResult {
	/** 수집 자체가 실패했는가(자료원 하나라도 못 열면 false가 아니라, 홈이 통째로 없는 경우만 false). */
	ok: boolean;
	text: string;
	truncated: boolean;
	/** 알림 판정: 값이 하나라도 0이 아니면 요약이 필요하다. */
	alerts: SelfRetroAlerts;
}

export interface SelfRetroAlerts {
	/** inbound 실패·delivery 오류·monitor 실패 중 2 이상인 지표 수. */
	repeatedFailures: number;
	/** 14일 안에 3회 이상 재발한 교정 규칙 수. */
	recurringRules: number;
	/** experiments.md의 `반증` 실험 수. */
	refutedExperiments: number;
	/** 오너 불만 신호 문장 수. */
	complaints: number;
	/** 비밀·유출·무권한을 가리키는 warn/error 이벤트 수. */
	securityEvents: number;
}

export interface SelfRetroCheckOptions {
	workspaceDir: string;
	now: number;
	timezone: string;
}

const LOG_FILE = "logs/jabbu.log";
const DB_FILE = "jabbu.db";
const SESSIONS_DIR = "sessions";
const EXPERIMENTS_FILE = "experiments.md";
const CANDIDATES_FILE = "candidates.jsonl";
const REFLECTIONS_DIR = "reflections";

/** 줄 형식 `ts=<iso> level=<l> event=<e> k=v ...`의 앞 세 필드. */
const LOG_LINE = /^ts=(\S+) level=(\w+) event=(\S+)/u;
/** 이 이벤트는 데몬이 새로 떴다는 뜻이다. */
const RESTART_EVENTS: Record<string, true> = {
	daemon_start: true,
	daemon_start_failed: true,
	daemon_start_interrupted: true,
	daemon_stop: true,
	daemon_exit: true,
	daemon_fatal: true,
};
/** 이 크기를 넘는 로그는 끝부분만 읽는다(첫 줄이 잘렸으면 정규식에서 자연히 빠진다). */
const LOG_TAIL_BYTES = 8 * 1024 * 1024;
/** 비밀·유출·무권한을 가리키는 이벤트 이름. */
const SECURITY_EVENT = /secret|token|leak|unauthori[sz]ed|forbidden/iu;
/** 실험 항목 본문의 판정일. */
const DUE_DATE = /판정일[ \t]*:?[ \t]*(\d{4}-\d{2}-\d{2})/u;
/** `ledgerReport`의 규칙 줄(`  id\tN회\ttext`). */
const CORRECTION_ROW = /^\s{2}\S+\t(\d+)회\t/u;

const INBOUND_METRICS = `SELECT
	COALESCE(SUM(CASE WHEN state IN ('pending','sending','dispatched','uncertain') THEN 1 ELSE 0 END), 0) AS unanswered,
	COALESCE(SUM(CASE WHEN state = 'failed_notified' THEN 1 ELSE 0 END), 0) AS failed
	FROM inbound WHERE created_at >= ?`;
const DELIVERY_METRICS = `SELECT
	COALESCE(SUM(CASE WHEN state IN ('failed_ambiguous','expired') THEN 1 ELSE 0 END), 0) AS errors,
	COALESCE(SUM(CASE WHEN redelivered = 1 THEN 1 ELSE 0 END), 0) AS redelivered
	FROM deliveries WHERE created_at >= ?`;
const APPROVAL_METRICS = `SELECT
	COALESCE(SUM(CASE WHEN status = 'denied' THEN 1 ELSE 0 END), 0) AS denied,
	COALESCE(SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END), 0) AS expired,
	COALESCE(SUM(CASE WHEN status = 'replied' THEN 1 ELSE 0 END), 0) AS replied,
	COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending
	FROM approvals WHERE created_at >= ?`;
const MONITOR_METRICS = `SELECT
	COALESCE(SUM(CASE WHEN stage IN ('failed','failed_no_retry') THEN 1 ELSE 0 END), 0) AS failed,
	COALESCE(SUM(CASE WHEN stage = 'skipped' THEN 1 ELSE 0 END), 0) AS skipped
	FROM monitor_events WHERE created_at >= ?`;
const TASK_METRICS = `SELECT
	COALESCE(SUM(CASE WHEN t.status = 'done' AND NOT EXISTS (
		SELECT 1 FROM task_transitions tt WHERE tt.task_id = t.task_id
		AND tt.to_status = 'working' AND tt.from_status IN ('blocked','review')
	) THEN 1 ELSE 0 END), 0) AS first_pass,
	COUNT(*) AS created
	FROM tasks t WHERE t.created_at >= ?`;

/** 숫자가 아니면 0. SQLite의 집계 결과를 그대로 믿지 않고 좁힌다. */
function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

interface LogScan {
	total: number;
	warn: number;
	error: number;
	restart: number;
	drain: number;
	stall: number;
	backfill: number;
	security: number;
	top: Array<{ name: string; count: number }>;
}

/** 로그 끝 `LOG_TAIL_BYTES`까지의 줄. 작은 로그는 전체를 읽는다. */
function readLogLines(path: string): string[] {
	const size = statSync(path).size;
	const start = size > LOG_TAIL_BYTES ? size - LOG_TAIL_BYTES : 0;
	const buffer = Buffer.alloc(size - start);
	const fd = openSync(path, "r");
	try {
		let offset = 0;
		while (offset < buffer.length) {
			const read = readSync(fd, buffer, offset, buffer.length - offset, start + offset);
			if (read <= 0) break;
			offset += read;
		}
		return buffer.subarray(0, offset).toString("utf8").split("\n");
	} finally {
		closeSync(fd);
	}
}

/** 창 안 이벤트만 세고 분류한다. `ts`를 못 읽는 줄은 ts가 없으니 창 판정 없이 센다. */
function scanLog(lines: readonly string[], sinceMs: number, now: number): LogScan {
	const scan: LogScan = {
		total: 0,
		warn: 0,
		error: 0,
		restart: 0,
		drain: 0,
		stall: 0,
		backfill: 0,
		security: 0,
		top: [],
	};
	const bumps = new Map<string, number>();
	for (const line of lines) {
		const match = LOG_LINE.exec(line);
		if (match === null) continue;
		const [, ts = "", level = "", event = ""] = match;
		const at = Date.parse(ts);
		if (Number.isFinite(at) && (at < sinceMs || at > now)) continue;
		scan.total += 1;
		if (level === "warn") scan.warn += 1;
		if (level === "error") scan.error += 1;
		if (RESTART_EVENTS[event] === true) scan.restart += 1;
		if (/^drain(?:$|_)/u.test(event)) scan.drain += 1;
		if (/stall/iu.test(event) || event === "event_loop_blocked") scan.stall += 1;
		if (/^backfill/u.test(event) || event === "discord_backfill") scan.backfill += 1;
		if (level === "warn" || level === "error") {
			bumps.set(event, (bumps.get(event) ?? 0) + 1);
			if (SECURITY_EVENT.test(event)) scan.security += 1;
		}
	}
	return {
		...scan,
		top: [...bumps.entries()]
			.map(([name, count]) => ({ name, count }))
			.sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
			.slice(0, 5),
	};
}

/** `## 로그` 절. 없는·못 읽는 파일은 한 줄로 알린다. */
function logSection(homeDir: string, sinceMs: number, now: number): { body: string; security: number } {
	const path = join(homeDir, LOG_FILE);
	if (!existsSync(path)) return { body: `## 로그\n${LOG_FILE} 없음`, security: 0 };
	let lines: string[];
	try {
		lines = readLogLines(path);
	} catch {
		return { body: `## 로그\n${LOG_FILE} 읽기 실패`, security: 0 };
	}
	const scan = scanLog(lines, sinceMs, now);
	const top = scan.top.length === 0 ? "없음" : scan.top.map((row) => `${row.name} ${row.count}`).join(", ");
	const body = [
		"## 로그",
		`파일: ${LOG_FILE} · 이벤트 ${scan.total}건 · warn ${scan.warn} · error ${scan.error}`,
		`재시작 ${scan.restart} · drain ${scan.drain} · stall ${scan.stall} · backfill ${scan.backfill}`,
		`warn/error 상위: ${top}`,
	].join("\n");
	return { body, security: scan.security };
}

/** `## 장부` 절. 없는 테이블은 그 지표 줄을 내지 않고 마지막에 한 줄로 모은다. */
function ledgerSection(homeDir: string, sinceMs: number): { body: string; repeatedFailures: number } {
	const dbPath = join(homeDir, DB_FILE);
	if (!existsSync(dbPath)) return { body: `## 장부\n${DB_FILE} 없음`, repeatedFailures: 0 };
	let db: Database | undefined;
	try {
		db = new Database(dbPath, { readonly: true, strict: true });
		db.run("PRAGMA busy_timeout = 5000");
		const lines = ["## 장부"];
		const missing: string[] = [];
		let inboundFailed = 0;
		let deliveryErrors = 0;
		let monitorFailed = 0;
		if (hasTable(db, "inbound")) {
			const row = db.query(INBOUND_METRICS).all(sinceMs)[0] as { unanswered?: unknown; failed?: unknown } | undefined;
			lines.push(`inbound 미응답 ${num(row?.unanswered)} · 실패 ${num(row?.failed)}`);
			inboundFailed = num(row?.failed);
		} else missing.push("inbound");
		if (hasTable(db, "deliveries")) {
			const row = db.query(DELIVERY_METRICS).all(sinceMs)[0] as { errors?: unknown; redelivered?: unknown } | undefined;
			lines.push(`delivery 오류 ${num(row?.errors)} · 재전송 ${num(row?.redelivered)}`);
			deliveryErrors = num(row?.errors);
		} else missing.push("deliveries");
		if (hasTable(db, "approvals")) {
			const row = db.query(APPROVAL_METRICS).all(sinceMs)[0] as
				| { denied?: unknown; expired?: unknown; replied?: unknown; pending?: unknown }
				| undefined;
			lines.push(
				`approval 거부 ${num(row?.denied)} · 만료 ${num(row?.expired)} · 답장 ${num(row?.replied)} · 대기 ${num(row?.pending)}`,
			);
		} else missing.push("approvals");
		if (hasTable(db, "monitor_events")) {
			const row = db.query(MONITOR_METRICS).all(sinceMs)[0] as { failed?: unknown; skipped?: unknown } | undefined;
			lines.push(`monitor 실패 ${num(row?.failed)} · 건너뜀 ${num(row?.skipped)}`);
			monitorFailed = num(row?.failed);
		} else missing.push("monitor_events");
		if (!hasTable(db, "tasks")) missing.push("tasks");
		if (!hasTable(db, "task_transitions")) missing.push("task_transitions");
		if (hasTable(db, "tasks") && hasTable(db, "task_transitions")) {
			const row = db.query(TASK_METRICS).all(sinceMs)[0] as { first_pass?: unknown; created?: unknown } | undefined;
			lines.push(`TASK 첫 시도 통과 ${num(row?.first_pass)}/${num(row?.created)}`);
		}
		if (missing.length > 0) lines.push(`(없는 테이블: ${missing.join(", ")})`);
		const repeatedFailures = [inboundFailed, deliveryErrors, monitorFailed].filter((count) => count >= 2).length;
		return { body: lines.join("\n"), repeatedFailures };
	} catch {
		return { body: `## 장부\n${DB_FILE} 읽기 실패`, repeatedFailures: 0 };
	} finally {
		db?.close();
	}
}

/** `## 세션` 절: 상위 5행만 요약한다. */
function sessionsSection(homeDir: string, now: number, hours: number): { body: string; complaints: number } {
	if (!existsSync(join(homeDir, SESSIONS_DIR))) return { body: `## 세션\n${SESSIONS_DIR}/ 없음`, complaints: 0 };
	try {
		const stats = collectSessionRetro({ homeDir, now, hours });
		const first = `파일 ${stats.files}개 · aborted ${stats.aborted} · error ${stats.errored} · 오너 재전송 ${stats.resent} · 불만 ${stats.complaints} · cacheWrite≥150k ${stats.cacheWriteHeavy}`;
		const rows = stats.rows
			.slice(0, 5)
			.map((row) => `${row.model} ${row.bucket} ${row.calls}회 $${row.costUsd.toFixed(2)}`)
			.join(" · ");
		const second = `모델×컨텍스트: ${rows.length === 0 ? "없음" : rows}`;
		return { body: ["## 세션", first, second].join("\n"), complaints: stats.complaints };
	} catch {
		return { body: `## 세션\n${SESSIONS_DIR}/ 읽기 실패`, complaints: 0 };
	}
}

/** `## 교정 재발` 절: `ledgerReport` 메시지를 그대로 쓴다. */
function correctionsSection(options: SelfRetroOptions): { body: string; recurringRules: number } {
	const report = ledgerReport(
		{ homeDir: options.homeDir, workspaceDir: options.workspaceDir, now: options.now, timezone: options.timezone },
		{ days: 14, min: 3 },
	);
	const body = ["## 교정 재발", report.messages.join("\n")].join("\n");
	const recurringRules = report.ok ? report.messages.filter((line) => CORRECTION_ROW.test(line)).length : 0;
	return { body, recurringRules };
}

/** `## 실험` 절: `대기`/`none` 가운데 판정일이 도래한 항목만 줄에 쓴다. */
function experimentsSection(workspaceDir: string, now: number): { body: string; refuted: number } {
	const path = join(workspaceDir, EXPERIMENTS_FILE);
	if (!existsSync(path)) return { body: `## 실험\n${EXPERIMENTS_FILE} 없음`, refuted: 0 };
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return { body: `## 실험\n${EXPERIMENTS_FILE} 읽기 실패`, refuted: 0 };
	}
	const entries = splitExperiments(text).entries;
	const refuted = entries.filter((entry) => entry.verdict === "반증").length;
	const due = entries.filter((entry) => {
		if (entry.verdict !== "대기" && entry.verdict !== "none") return false;
		const day = DUE_DATE.exec(entry.raw)?.[1] ?? entry.settledOn;
		const at = Date.parse(`${day}T00:00:00Z`);
		return Number.isFinite(at) && at <= now;
	});
	const line =
		due.length === 0 ? "판정일 도래 없음" : `판정일 도래: ${due.map((e) => `E-${e.id} (${e.verdict})`).join(", ")}`;
	return { body: ["## 실험", line].join("\n"), refuted };
}

/** `## 알림 판정` 절. 다섯 값이 모두 0이면 SILENT. */
function alertsSection(alerts: SelfRetroAlerts): string {
	const quiet = Object.values(alerts).every((count) => count === 0);
	return [
		"## 알림 판정",
		`결론: ${quiet ? "SILENT" : "요약"}`,
		`반복 실패 ${alerts.repeatedFailures} · 재발 규칙 ${alerts.recurringRules} · 실험 반증 ${alerts.refutedExperiments} · 불만 ${alerts.complaints} · 보안 ${alerts.securityEvents}`,
	].join("\n");
}

/** 상한을 넘으면 마지막 줄바꿈까지 자르고 잘림 줄을 덧붙인다(잘림 줄까지 상한 안에 든다). */
function clipToBytes(text: string, maxBytes: number): string {
	const note = `\n(잘림: 상한 ${maxBytes}바이트)`;
	// 안내 줄조차 안 들어가는 상한이면 안내 없이 자른다(상한이 언제나 이긴다).
	if (byteLength(note) >= maxBytes) return truncateUtf8(text, maxBytes);
	// 코드 포인트를 쪼개지 않는 기존 잘림으로 먼저 상한 안에 맞춘 뒤, 반쯤 남은 마지막 줄을 버린다.
	const head = truncateUtf8(text, Math.max(0, maxBytes - byteLength(note)));
	const cut = head.lastIndexOf("\n");
	return `${cut >= 0 ? head.slice(0, cut) : head}${note}`;
}

export function collectSelfRetro(options: SelfRetroOptions): SelfRetroResult {
	if (!existsSync(options.homeDir)) {
		const alerts = { repeatedFailures: 0, recurringRules: 0, refutedExperiments: 0, complaints: 0, securityEvents: 0 };
		return { ok: false, text: maskRoutineText(`홈 디렉터리 없음: ${options.homeDir}`), truncated: false, alerts };
	}
	const hours = options.hours ?? SELF_RETRO_DEFAULT_HOURS;
	const maxBytes = options.maxBytes ?? SELF_RETRO_MAX_BYTES;
	const sinceMs = options.now - hours * 3_600_000;
	const log = logSection(options.homeDir, sinceMs, options.now);
	const ledger = ledgerSection(options.homeDir, sinceMs);
	const sessions = sessionsSection(options.homeDir, options.now, hours);
	const corrections = correctionsSection(options);
	const experiments = experimentsSection(options.workspaceDir, options.now);
	const alerts: SelfRetroAlerts = {
		repeatedFailures: ledger.repeatedFailures,
		recurringRules: corrections.recurringRules,
		refutedExperiments: experiments.refuted,
		complaints: sessions.complaints,
		securityEvents: log.security,
	};
	const header = `최근 ${hours}시간 자체회고 자료 · ${dateIn(options.now, options.timezone)}`;
	const raw = [
		header,
		log.body,
		ledger.body,
		sessions.body,
		corrections.body,
		experiments.body,
		reposSection(options.repos, sinceMs),
		alertsSection(alerts),
	].join("\n\n");
	const text = maskRoutineText(raw);
	if (byteLength(text) <= maxBytes) return { ok: true, text, truncated: false, alerts };
	return { ok: true, text: clipToBytes(text, maxBytes), truncated: true, alerts };
}

/** `<workspaceDir>/reflections/<YYYY-MM-DD>.md` (날짜는 `dateIn(now, timezone)`). */
export function reflectionPath(workspaceDir: string, now: number, timezone: string): string {
	return join(workspaceDir, REFLECTIONS_DIR, `${dateIn(now, timezone)}.md`);
}

/** 있으면 본문, 없거나 못 읽으면 undefined(검사는 던지지 않는다). */
function readText(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

/** 오늘 회고 파일과 `candidates.jsonl`을 검사한다. 통과는 정확히 `SELF_OK` 한 줄. */
export function checkSelfRetro(options: SelfRetroCheckOptions): { ok: boolean; text: string } {
	const problems: string[] = [];
	const reflection = readText(reflectionPath(options.workspaceDir, options.now, options.timezone));
	if (reflection === undefined) problems.push("missing_reflection");
	else {
		if (reflection.trim() === "") problems.push("empty_reflection");
		if (hasSecretShape(reflection)) problems.push("secret_shape");
	}
	const ledger = readText(join(options.workspaceDir, CANDIDATES_FILE));
	if (ledger !== undefined) {
		ledger.split("\n").forEach((line, index) => {
			if (line.trim() !== "" && parseLedger(line).length !== 1) problems.push(`candidates_bad_line:${index + 1}`);
		});
		if (hasSecretShape(ledger)) problems.push("candidates_secret");
	}
	if (problems.length === 0) return { ok: true, text: "SELF_OK" };
	return { ok: false, text: problems.map((problem) => `SELF_PROBLEM ${problem}`).join("\n") };
}
