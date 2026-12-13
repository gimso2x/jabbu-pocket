// 기억 교정 수집: Mnemopi 은행을 읽기 전용으로 열어 잡음·미검증 claim을 마크다운 네 절로 돌려준다.
// python 원본(examples/monitors/memory-audit/collect.py)의 출력을 그대로 옮겼고, 은행·state 파일은 쓰지 않는다.
// 절 순서는 고정이다: 소스 상태 → 지표 → 잡음 → 후보.
import type { Database } from "bun:sqlite";
import { basename, dirname } from "node:path";
import { offsetLabel } from "../time";
import {
	auditStateFile,
	expandHomePath,
	findMemoryBank,
	firstLine,
	isMemoryValid,
	MEMORY_AUDIT_DEFAULT_LIMIT,
	MEMORY_AUDIT_DEFAULT_RECHECK_DAYS,
	MEMORY_AUDIT_MAX_LIMIT,
	MEMORY_AUDIT_MAX_NOISE,
	MEMORY_AUDIT_MAX_OUTPUT_CHARS,
	MEMORY_AUDIT_PREVIEW_CHARS,
	memoryMinuteText,
	openMemoryBank,
	parseMemoryTime,
	readAuditState,
	recentlyAudited,
} from "./memory-audit-bank";
import { maskRoutineText } from "./secret-shape";

/** @public `routine collect memoryAudit` 입력. `now`는 epoch ms, `timezone`은 IANA 이름이다. */
export interface MemoryAuditCollectOptions {
	/** 명시한 `--bank <mnemopi.db>`. 없으면 banksRoot 아래에서 작업 공간이 맞는 은행을 고른다. */
	bank?: string | undefined;
	banksRoot?: string | undefined;
	workspaceDir: string;
	/** 검사 이력 파일. 기본은 `<workspace>/memory-audit/state.json`. */
	statePath?: string | undefined;
	/** 한 번에 보는 후보 수(기본 30, 1..40). */
	limit?: number | undefined;
	/** 같은 id·같은 내용을 다시 후보로 올리지 않는 기간(기본 30일). */
	recheckDays?: number | undefined;
	now: number;
	timezone: string;
}

/** @public 수집 결과. `text`는 네 절 마크다운이거나 은행 missing/error 한 절이다. */
export interface MemoryAuditCollectResult {
	ok: boolean;
	text: string;
}

/** 첫 사용자 메시지 표지와 그 뒤에 오는 '현재 요청' 표지. */
const ROLE_USER = "[role: user]";
const CURRENT_REQUEST = /^\[현재 요청\]/m;
/** 잡음 판정은 본문 앞 300자만 본다. */
const NOISE_HEAD_CHARS = 300;
const NOISE_SCHEDULED = "예약된 자동 실행";
/** 잘린 미리보기·생략된 후보에 붙이는 표시. */
const CUT = "…(잘림)";
const NO_CANDIDATES = "후보 없음";
const NO_NOISE = "잡음 없음";

const WORKING_ROWS =
	"SELECT id, content, source, timestamp, recall_count, valid_until, superseded_by FROM working_memory";
const EPISODIC_ROWS = "SELECT id, content, timestamp, recall_count, valid_until, superseded_by FROM episodic_memory";
const FACT_COUNTS = "SELECT subject, COUNT(*) AS n FROM facts WHERE subject IN ('version','iso_date') GROUP BY subject";

interface WorkingRow {
	id: string;
	content: string | null;
	source: string | null;
	timestamp: string | null;
	recall_count: number | null;
	valid_until: string | null;
	superseded_by: string | null;
}

interface EpisodicRow {
	id: string;
	content: string | null;
	timestamp: string | null;
	recall_count: number | null;
	valid_until: string | null;
	superseded_by: string | null;
}

interface MemoryRow {
	id: string;
	kind: "working" | "episodic";
	content: string;
	timestamp: string | null;
	recall: number;
	valid: boolean;
	noise: boolean;
}

/** `YYYY-MM-DD HH:MM`(설정 시간대). 시각으로 못 읽는 값은 python `str`처럼 글자로 쓴다(빈 값은 `None`). */
function minuteText(value: unknown, timezone: string): string {
	const ms = parseMemoryTime(value);
	if (ms !== undefined) return memoryMinuteText(ms, timezone);
	return value === null || value === undefined ? "None" : String(value);
}

/** 모니터 턴 기록: 첫 사용자 메시지가 '[모니터 '로 시작하고 앞 300자 안에 '예약된 자동 실행'이 있는 transcript. */
function isNoise(content: string, source: string | null): boolean {
	if (source !== "coding-agent-transcript") return false;
	const head = content.slice(0, NOISE_HEAD_CHARS);
	const at = head.indexOf(ROLE_USER);
	if (at < 0) return false;
	const first = head.slice(at + ROLE_USER.length).trimStart();
	return first.startsWith("[모니터 ") && first.includes(NOISE_SCHEDULED);
}

/** 주입된 회상(첫 [role: user] 다음부터 [현재 요청] 줄 앞까지)을 빼고, 토큰을 가리고, 1500자로 자른다. */
function preview(content: string): string {
	let text = content;
	const at = text.indexOf(ROLE_USER);
	if (at >= 0) {
		const request = text.slice(at).search(CURRENT_REQUEST);
		if (request >= 0) text = `${text.slice(0, at + ROLE_USER.length)}\n${text.slice(at + request)}`;
	}
	// 글자 수는 python `len`처럼 코드 포인트로 센다(서로게이트 쌍이 1자).
	const masked = Array.from(maskRoutineText(text.trim()));
	if (masked.length <= MEMORY_AUDIT_PREVIEW_CHARS) return masked.join("");
	return `${masked.slice(0, MEMORY_AUDIT_PREVIEW_CHARS).join("")}${CUT}`;
}

/** 두 표를 읽어 기억 목록으로 만든다(python `collect`의 memories). 표를 못 읽으면 던진다. */
function readMemories(db: Database, now: number): MemoryRow[] {
	const memories: MemoryRow[] = [];
	for (const row of db.query<WorkingRow, []>(WORKING_ROWS).all()) {
		const content = row.content ?? "";
		memories.push({
			id: row.id,
			kind: "working",
			content,
			timestamp: row.timestamp,
			recall: row.recall_count ?? 0,
			valid: isMemoryValid(row.valid_until, row.superseded_by, now),
			noise: isNoise(content, row.source),
		});
	}
	for (const row of db.query<EpisodicRow, []>(EPISODIC_ROWS).all()) {
		memories.push({
			id: row.id,
			kind: "episodic",
			content: row.content ?? "",
			timestamp: row.timestamp,
			recall: row.recall_count ?? 0,
			valid: isMemoryValid(row.valid_until, row.superseded_by, now),
			noise: false,
		});
	}
	return memories;
}

/** facts의 subject별 수는 보고만 한다: 표가 없거나 못 읽어도 수집은 성공이다. */
function factsLine(db: Database): string {
	try {
		const counts = new Map<string, number>();
		for (const row of db.query<{ subject: string; n: number }, []>(FACT_COUNTS).all()) counts.set(row.subject, row.n);
		return `- facts subject(보고만): version ${counts.get("version") ?? 0} · iso_date ${counts.get("iso_date") ?? 0}`;
	} catch (error) {
		return `- facts: error: ${firstLine(error)}`;
	}
}

/** `--limit`을 1..40으로 좁힌다(python argparse와 같은 범위). */
function clampLimit(value: number | undefined): number {
	const limit = value ?? MEMORY_AUDIT_DEFAULT_LIMIT;
	if (!Number.isFinite(limit)) return MEMORY_AUDIT_DEFAULT_LIMIT;
	return Math.min(MEMORY_AUDIT_MAX_LIMIT, Math.max(1, Math.trunc(limit)));
}

interface Sections {
	stateStatus: string;
	metrics: string;
	noise: string;
	blocks: string[];
}

/** (state 상태, 지표, 잡음, 후보 블록) 섹션(python `collect`). */
function sectionsOf(db: Database, statePath: string, options: MemoryAuditCollectOptions): Sections {
	const { state, status } = readAuditState(statePath);
	const memories = readMemories(db, options.now);
	const recheckDays = options.recheckDays ?? MEMORY_AUDIT_DEFAULT_RECHECK_DAYS;

	const lines = ["## 지표"];
	for (const kind of ["working", "episodic"] as const) {
		const rows = memories.filter((memory) => memory.kind === kind);
		const valid = rows.filter((memory) => memory.valid).length;
		const recalled = rows.filter((memory) => memory.recall > 0).length;
		lines.push(`- ${kind}: 전체 ${rows.length} · 유효 ${valid} · 무효화 ${rows.length - valid} · 회상>0 ${recalled}`);
	}
	// 잡음: 회상 내림차순, 같으면 timestamp 문자열 오름차순(python `sorted(key=(-recall, str(timestamp)))`).
	const noise = memories
		.filter((memory) => memory.valid && memory.noise)
		.sort((a, b) => {
			if (a.recall !== b.recall) return b.recall - a.recall;
			const left = a.timestamp === null ? "None" : String(a.timestamp);
			const right = b.timestamp === null ? "None" : String(b.timestamp);
			if (left === right) return 0;
			return left < right ? -1 : 1;
		});
	const claims = memories.filter((memory) => memory.valid && !memory.noise);
	const unaudited = claims.filter(
		(memory) => !recentlyAudited(state, memory.id, memory.content, options.now, recheckDays),
	);
	lines.push(`- 유효 분류: noise-monitor ${noise.length} · claim ${claims.length}`);
	lines.push(`- 검사 안 한 유효 claim 중 회상>0: ${unaudited.filter((memory) => memory.recall > 0).length}`);
	lines.push(factsLine(db));

	const noiseLines = ["## 잡음"];
	for (const memory of noise.slice(0, MEMORY_AUDIT_MAX_NOISE)) {
		const when = minuteText(memory.timestamp, options.timezone);
		noiseLines.push(`- ${memory.id} · 회상 ${memory.recall} · ${when}`);
	}
	if (noiseLines.length === 1) noiseLines.push(NO_NOISE);

	// 후보: 회상 내림차순, 같으면 timestamp 오름차순(못 읽는 시각은 맨 뒤: python `datetime.max`).
	unaudited.sort((a, b) => {
		if (a.recall !== b.recall) return b.recall - a.recall;
		const left = parseMemoryTime(a.timestamp) ?? Number.MAX_SAFE_INTEGER;
		const right = parseMemoryTime(b.timestamp) ?? Number.MAX_SAFE_INTEGER;
		return left - right;
	});
	const blocks: string[] = [];
	for (const memory of unaudited.slice(0, clampLimit(options.limit))) {
		const when = minuteText(memory.timestamp, options.timezone);
		blocks.push(`### ${memory.id} · ${memory.kind} · 회상 ${memory.recall} · ${when}\n${preview(memory.content)}`);
	}
	return { stateStatus: status, metrics: lines.join("\n"), noise: noiseLines.join("\n"), blocks };
}

/** 은행을 열어 네 절을 만든다. 열기·읽기 오류는 값으로 돌려준다(던지지 않는다). */
function loadSections(
	bank: string,
	statePath: string,
	options: MemoryAuditCollectOptions,
): Sections | { error: string } {
	let db: Database | undefined;
	try {
		db = openMemoryBank(bank);
		return sectionsOf(db, statePath, options);
	} catch (error) {
		return { error: firstLine(error) };
	} finally {
		db?.close();
	}
}

/**
 * 수집 결과 전체를 만든다. 은행을 못 찾거나 못 읽어도 `ok: true`로 소스 상태 한 절만 돌려준다
 * (python과 같이 종료 코드는 0이다). 출력이 상한을 넘으면 뒤 후보 블록부터 버린다.
 */
export function collectMemoryAudit(options: MemoryAuditCollectOptions): MemoryAuditCollectResult {
	const bank = findMemoryBank(options);
	if (bank === undefined) return { ok: true, text: "## 소스 상태\n- 은행: missing\n" };
	const statePath = expandHomePath(options.statePath ?? auditStateFile(options.workspaceDir));
	const sections = loadSections(bank, statePath, options);
	if ("error" in sections) return { ok: true, text: `## 소스 상태\n- 은행: error: ${sections.error}\n` };

	const head = [
		"## 소스 상태",
		`- 은행: ${bank} (${basename(dirname(bank))})`,
		`- state: ${sections.stateStatus}`,
		`- 기준 시각: ${memoryMinuteText(options.now, options.timezone)} ${offsetLabel(options.now, options.timezone)}`,
	].join("\n");
	const fixed = [head, sections.metrics, sections.noise, "## 후보"].join("\n\n");
	if (sections.blocks.length === 0) return { ok: true, text: `${fixed}\n${NO_CANDIDATES}\n` };

	const kept = [...sections.blocks];
	let output = "";
	for (;;) {
		const dropped = sections.blocks.length - kept.length;
		const tail = dropped > 0 ? [`…(잘림: 후보 ${dropped}개 생략)`] : [];
		output = `${fixed}\n${[...kept, ...tail].join("\n\n")}\n`;
		// python `len`처럼 코드 포인트로 센다.
		if (Array.from(output).length <= MEMORY_AUDIT_MAX_OUTPUT_CHARS || kept.length <= 1) break;
		kept.pop();
	}
	return { ok: true, text: output };
}
