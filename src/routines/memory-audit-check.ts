// 기억 교정 판정 파일 게이트(check)·교체 메모 찾기(find)·반영 검증(verify)·검사 이력 기록(record).
// python 원본(examples/monitors/memory-audit/audit.py)의 check·find·verify·record를 그대로 옮겼다:
// 메시지 문구·줄 번호·정렬·state 병합이 원본과 같아야 CLI 출력이 같은 뜻이 된다. 은행 DB는 언제나 읽기만 한다.
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../atomic-write";
import * as bankFile from "./memory-audit-bank";
export interface MemoryAuditCheckResult {
	ok: boolean;
	text: string;
}

export interface MemoryAuditVerdictRow {
	id: string;
	kind: string;
	verdict: string;
	replacement: string;
}

/** 판정 파일 첫 줄: `# 기억 교정 YYYY-MM-DD`. */
const TITLE = /^# 기억 교정 \d{4}-\d{2}-\d{2}\s*$/u;
const MEMORY_ID = /^[0-9a-f]{16}$/u;
/** 근거 셀의 출처 태그. 전체 일치 문자열을 본다(python `EVIDENCE.findall`). */
const EVIDENCE = /\((코드 [^)]+|설정 [^)]+|DB [^)]+|파일 [^)]+|기록 \d{4}-\d{2}-\d{2}(?: [^)]+)?|잡음)\)/gu;
const COLUMNS = ["ID", "분류", "회상", "판정", "근거", "교체"];
const KINDS: Record<string, true> = { "noise-monitor": true, claim: true };
const VERDICTS: Record<string, true> = { 유지: true, 무효: true, 교체: true };
const SEPARATOR = /^:?-+:?$/u;
const ASCII_INTEGER = /^[0-9]+$/u;
const MAX_ROWS = 50;
const NO_CANDIDATES = "후보 없음";

interface BankTarget {
	bank?: string | undefined;
	banksRoot?: string | undefined;
	workspaceDir: string;
}

export interface MemoryAuditFindOptions extends BankTarget {
	since: number;
	now: number;
}

export interface MemoryAuditVerifyOptions extends BankTarget {
	file: string;
	statePath?: string | undefined;
	record: boolean;
	now: number;
	timezone: string;
}

/** 은행을 못 찾았을 때 `은행 없음: <where>`에 넣을 자리(python `resolve_bank`). */
function bankWhere(options: BankTarget): string {
	if (options.bank !== undefined) return options.bank;
	const root = options.banksRoot ?? bankFile.MEMORY_AUDIT_DEFAULT_BANKS_ROOT;
	return `${root} (cwd ${options.workspaceDir})`;
}

/** python `cells_of`: 양 끝 `|`를 떼고 셀마다 trim. */
function cellsOf(line: string): string[] {
	return line
		.trim()
		.slice(1, -1)
		.split("|")
		.map((cell) => cell.trim());
}

/**
 * `## 판정` 절의 표 행과 위반. 줄 인덱스는 0부터이고 메시지의 줄 번호는 1부터다.
 * 표는 첫 비-`|` 줄(빈 줄 포함)에서 끝나고, `후보 없음` 한 줄만 있는 파일도 받는다.
 */
function verdictRows(lines: string[]): { rows: Array<[number, string]>; problems: Array<[number, string]> } {
	const problems: Array<[number, string]> = [];
	const start = lines.findIndex((line) => line.trim() === "## 판정");
	if (start < 0) return { rows: [], problems: [[1, "'## 판정' 절 없음"]] };
	const next = lines.findIndex((line, index) => index > start && line.startsWith("#"));
	const end = next < 0 ? lines.length : next;
	const body = lines.slice(start + 1, end).flatMap((line, at) => (line.trim() === "" ? [] : [start + 1 + at]));
	if (body.length === 0)
		return { rows: [], problems: [[start + 1, `'## 판정' 아래에 표나 '${NO_CANDIDATES}'가 없음`]] };
	const first = body[0] ?? 0;
	if ((lines[first] ?? "").trim() === NO_CANDIDATES) {
		for (const index of body.slice(1)) problems.push([index + 1, `'${NO_CANDIDATES}' 뒤에 다른 내용이 있음`]);
		return { rows: [], problems };
	}
	const header = lines[first] ?? "";
	if (!header.trim().startsWith("|") || cellsOf(header).join(" | ") !== COLUMNS.join(" | ")) {
		return { rows: [], problems: [[first + 1, `판정 표 머리글이 '| ${COLUMNS.join(" | ")} |'가 아님`]] };
	}
	const separator = first + 1;
	if (separator >= end || !cellsOf(lines[separator] ?? "").every((cell) => SEPARATOR.test(cell))) {
		return { rows: [], problems: [[separator + 1, "판정 표 구분 줄(|---|…) 없음"]] };
	}
	const rows: Array<[number, string]> = [];
	for (let index = separator + 1; index < end; index += 1) {
		const line = lines[index] ?? "";
		if (!line.trim().startsWith("|")) {
			if (line.trim() !== "") problems.push([index + 1, "판정 표 뒤에 표가 아닌 내용이 있음"]);
			break;
		}
		rows.push([index, line]);
	}
	if (rows.length === 0) problems.push([first + 1, `판정 행 없음 (0건이면 '${NO_CANDIDATES}' 한 줄)`]);
	if (rows.length > MAX_ROWS)
		problems.push([(rows[MAX_ROWS]?.[0] ?? 0) + 1, `판정 ${rows.length}행 (최대 ${MAX_ROWS})`]);
	return { rows, problems };
}

/** 판정 파일 한 글자를 형식 검사한다(은행은 보지 않는다). 통과면 problems가 빈 배열이다. */
export function validateMemoryAuditVerdict(text: string): {
	rows: MemoryAuditVerdictRow[];
	problems: Array<[number, string]>;
} {
	const lines = text.split("\n");
	const problems: Array<[number, string]> = [];
	if (!TITLE.test(lines[0] ?? "")) problems.push([1, "제목 줄이 '# 기억 교정 YYYY-MM-DD' 형식이 아님"]);
	for (const prefix of ["은행:", "스냅샷:"]) {
		if (!lines.some((line) => line.startsWith(prefix) && line.slice(prefix.length).trim() !== "")) {
			problems.push([1, `'${prefix}' 줄 없음`]);
		}
	}
	const table = verdictRows(lines);
	problems.push(...table.problems);
	const rows: MemoryAuditVerdictRow[] = [];
	const seen = new Set<string>();
	for (const [index, line] of table.rows) {
		const number = index + 1;
		const stripped = line.trim();
		if (!stripped.endsWith("|") || stripped.includes("\\|")) {
			problems.push([number, "행이 '|'로 끝나지 않거나 셀 안에 '|'가 있음"]);
			continue;
		}
		const cells = cellsOf(line);
		if (cells.length !== COLUMNS.length) {
			problems.push([number, `열 ${cells.length}개 (6개여야 함, 셀 안 '|' 금지)`]);
			continue;
		}
		const [memoryId = "", kind = "", recall = "", verdict = "", evidence = "", replacement = ""] = cells;
		if (!MEMORY_ID.test(memoryId)) problems.push([number, `ID '${memoryId}'가 16자리 소문자 16진수가 아님`]);
		if (seen.has(memoryId)) problems.push([number, `ID '${memoryId}' 중복`]);
		seen.add(memoryId);
		if (KINDS[kind] !== true) problems.push([number, `분류 '${kind}'가 noise-monitor|claim이 아님`]);
		if (!ASCII_INTEGER.test(recall)) problems.push([number, `회상 '${recall}'이 0 이상 정수가 아님`]);
		if (VERDICTS[verdict] !== true) {
			problems.push([number, `판정 '${verdict}'이 유지|무효|교체가 아님`]);
		} else if (kind === "noise-monitor" && verdict !== "무효") {
			problems.push([number, `noise-monitor 행의 판정은 '무효'만 (지금 '${verdict}')`]);
		}
		const tags = [...evidence.matchAll(EVIDENCE)].map((match) => match[0]);
		if (tags.length === 0) {
			problems.push([number, "근거 셀에 출처 태그 '(코드 …|설정 …|DB …|파일 …|기록 YYYY-MM-DD…|잡음)' 없음"]);
		} else if (tags.includes("(잡음)") && kind !== "noise-monitor") {
			problems.push([number, "'(잡음)' 태그는 noise-monitor 행에만 쓸 수 있음"]);
		}
		if (verdict === "교체") {
			if (!MEMORY_ID.test(replacement)) {
				problems.push([number, `교체 행의 교체 id '${replacement}'가 16자리 소문자 16진수가 아님`]);
			} else if (replacement === memoryId) {
				problems.push([number, "교체 id가 행 ID와 같음"]);
			}
		} else if (replacement !== "-") {
			problems.push([number, `판정 '${verdict}' 행의 교체 셀은 '-'여야 함 (지금 '${replacement}')`]);
		}
		rows.push({ id: memoryId, kind, verdict, replacement });
	}
	problems.sort((a, b) => a[0] - b[0] || (a[1] === b[1] ? 0 : a[1] < b[1] ? -1 : 1));
	return { rows, problems };
}

/** 판정 파일 형식 게이트: 위반이 있으면 `줄 <n>: <사유>`를 개행으로 잇는다. */
export function checkMemoryAuditFile(path: string): MemoryAuditCheckResult {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		return { ok: false, text: `오류: 파일을 읽을 수 없음: ${path}: ${bankFile.firstLine(error)}` };
	}
	const { problems } = validateMemoryAuditVerdict(text);
	if (problems.length === 0) return { ok: true, text: "" };
	return { ok: false, text: problems.map(([number, message]) => `줄 ${number}: ${message}`).join("\n") };
}

interface RetainRow {
	id: string;
	content: string | null;
	timestamp: string | null;
	valid_until: string | null;
	superseded_by: string | null;
}

/**
 * 교체 메모 id 찾기: `source='coding-agent-retain'`, 본문이 `기억 교정 `으로 시작, `timestamp >= since`,
 * 아직 유효한 working 행 중 가장 최근 하나. 없으면 실패로 돌려준다(python은 종료 코드 1).
 */
export function findMemoryAuditReplacement(options: MemoryAuditFindOptions): MemoryAuditCheckResult {
	const path = bankFile.findMemoryBank(options);
	if (path === undefined) return { ok: false, text: `오류: 은행 없음: ${bankWhere(options)}` };
	let db: Database | undefined;
	try {
		db = bankFile.openMemoryBank(path);
		const rows = db
			.query<RetainRow, [string]>(
				"SELECT id, content, timestamp, valid_until, superseded_by FROM working_memory WHERE source = ?",
			)
			.all(bankFile.MEMORY_AUDIT_RETAIN_SOURCE);
		let best: { at: number; id: string } | undefined;
		for (const row of rows) {
			const at = bankFile.parseMemoryTime(row.timestamp);
			if (at === undefined || at < options.since) continue;
			if (!(row.content ?? "").startsWith(bankFile.MEMORY_AUDIT_RETAIN_PREFIX)) continue;
			if (!bankFile.isMemoryValid(row.valid_until, row.superseded_by, options.now)) continue;
			if (best === undefined || at > best.at) best = { at, id: row.id };
		}
		if (best === undefined) return { ok: false, text: "교체 메모를 찾지 못함" };
		return { ok: true, text: best.id };
	} catch (error) {
		return { ok: false, text: `오류: ${bankFile.firstLine(error)}` };
	} finally {
		db?.close();
	}
}

interface AuditMemory {
	table: "working_memory" | "episodic_memory";
	content: string;
	validUntil: unknown;
	supersededBy: unknown;
	summaryOf: string[];
}

/** 무효화 대상 행을 working_memory → episodic_memory 순으로 읽는다(python `fetch`). */
function fetchMemory(db: Database, table: AuditMemory["table"], id: string): AuditMemory | undefined {
	const summary = table === "episodic_memory" ? "summary_of" : "NULL";
	const row = db
		.query<{ content: string | null; valid_until: unknown; superseded_by: unknown; summary: string | null }, [string]>(
			`SELECT content, valid_until, superseded_by, ${summary} AS summary FROM ${table} WHERE id = ?`,
		)
		.get(id);
	if (row === null) return undefined;
	return {
		table,
		content: row.content ?? "",
		validUntil: row.valid_until,
		supersededBy: row.superseded_by,
		summaryOf: (row.summary ?? "")
			.split(",")
			.map((part) => part.trim())
			.filter((part) => part !== ""),
	};
}

/** 행이 지금 무효화돼 있는가. 아니면 그 사유를 돌려준다(python `invalidated_by_now`). */
function invalidatedByNow(memory: AuditMemory, now: number): string | undefined {
	if (memory.validUntil === null || memory.validUntil === undefined) return "valid_until이 NULL (무효화되지 않음)";
	const until = bankFile.parseMemoryTime(memory.validUntil);
	if (until === undefined) return `valid_until '${String(memory.validUntil)}'을 시각으로 읽을 수 없음`;
	if (until > now) return `valid_until ${String(memory.validUntil)}이 기준 시각 뒤`;
	return undefined;
}

/** 객체 키를 깊이 정렬한다(python `json.dump(..., sort_keys=True)`와 같은 순서). */
function sortedJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((item) => sortedJson(item));
	if (typeof value === "object" && value !== null) {
		const sorted: Record<string, unknown> = {};
		for (const key of Object.keys(value).sort()) sorted[key] = sortedJson((value as Record<string, unknown>)[key]);
		return sorted;
	}
	return value;
}

/**
 * state.json에 이번 검사 결과를 합쳐 원자적으로 쓴다: 기존 파일이 있으면 읽어 합치고, 파일 mode는 보존하며
 * 새 파일은 0600이다. 반쯤 쓴 파일은 남기지 않는다(writeFileAtomic). 실패면 `오류: …` 문장을 돌려준다.
 */
function recordAuditState(
	path: string,
	rows: MemoryAuditVerdictRow[],
	memories: Map<string, AuditMemory | undefined>,
	now: number,
): string | undefined {
	const target = bankFile.expandHomePath(path);
	const read = bankFile.readAuditState(target);
	if (read.status !== "ok" && read.status !== "missing") {
		const detail = read.status.startsWith("error: ") ? read.status.slice("error: ".length) : read.status;
		if (detail === "JSON 객체가 아님") return `오류: state가 JSON 객체가 아님: ${target}`;
		return `오류: state를 읽을 수 없음: ${target}: ${detail}`;
	}
	const state: Record<string, unknown> = { ...read.state };
	const auditedAt = bankFile.utcStamp(now);
	for (const row of rows) {
		const memory = memories.get(row.id);
		if (memory === undefined) return `오류: ${row.id} 기억 본문을 읽지 못함`;
		const sha256 = Bun.CryptoHasher.hash("sha256", memory.content, "hex");
		state[row.id] = { audited_at: auditedAt, sha256, verdict: row.verdict };
	}
	try {
		mkdirSync(dirname(target), { recursive: true });
		const mode = existsSync(target) ? statSync(target).mode & 0o7777 : 0o600;
		writeFileAtomic(target, `${JSON.stringify(sortedJson(state), null, 1)}\n`, { mode, fsync: true });
	} catch (error) {
		return `오류: state를 쓸 수 없음: ${target}: ${bankFile.firstLine(error)}`;
	}
	return undefined;
}

/**
 * 판정과 은행 상태를 대조한다: 무효·교체 행은 `valid_until <= now`·`superseded_by` 기대값·교체 id 유효성,
 * 유지 행은 무효화되지 않았거나 같은 파일의 무효·교체 working id로 설명되는 episodic 연쇄인지를 본다.
 * 통과하면 `연쇄 <id>` 줄 다음 `검증 통과 <N>행`. record면 state.json을 합쳐 쓴다.
 */
export function verifyMemoryAudit(options: MemoryAuditVerifyOptions): MemoryAuditCheckResult {
	let text: string;
	try {
		text = readFileSync(options.file, "utf8");
	} catch (error) {
		return { ok: false, text: `오류: 파일을 읽을 수 없음: ${options.file}: ${bankFile.firstLine(error)}` };
	}
	const { rows, problems } = validateMemoryAuditVerdict(text);
	if (problems.length > 0) return { ok: false, text: problems.map(([n, m]) => `줄 ${n}: ${m}`).join("\n") };
	const path = bankFile.findMemoryBank(options);
	if (path === undefined) return { ok: false, text: `오류: 은행 없음: ${bankWhere(options)}` };
	let db: Database | undefined;
	const memories = new Map<string, AuditMemory | undefined>();
	const replacements = new Map<string, AuditMemory | undefined>();
	try {
		db = bankFile.openMemoryBank(path);
		for (const row of rows) {
			memories.set(row.id, fetchMemory(db, "working_memory", row.id) ?? fetchMemory(db, "episodic_memory", row.id));
			if (row.verdict === "교체") replacements.set(row.replacement, fetchMemory(db, "working_memory", row.replacement));
		}
	} catch (error) {
		return { ok: false, text: `오류: ${bankFile.firstLine(error)}` };
	} finally {
		db?.close();
	}
	// 같은 파일에서 무효·교체된 working id → Mnemopi가 연쇄 episodic 행에 함께 쓰는 superseded_by 값.
	const cascades = new Map<string, string | null>();
	for (const row of rows) {
		if (row.verdict === "유지" || memories.get(row.id)?.table !== "working_memory") continue;
		cascades.set(row.id, row.verdict === "교체" ? row.replacement : null);
	}
	const failures: string[] = [];
	const chained: string[] = [];
	for (const row of rows) {
		const memory = memories.get(row.id);
		if (memory === undefined) {
			failures.push(`${row.id}: working_memory·episodic_memory 어디에도 없음`);
			continue;
		}
		if (row.verdict !== "유지") {
			const reason = invalidatedByNow(memory, options.now);
			if (reason !== undefined) failures.push(`${row.id}: ${row.verdict} 행인데 ${reason}`);
			const expected = row.verdict === "교체" ? row.replacement : null;
			if (memory.supersededBy !== expected) {
				const current = String(memory.supersededBy ?? "None");
				failures.push(`${row.id}: superseded_by가 ${current} (기대 ${expected ?? "None"})`);
			}
			if (row.verdict === "교체") {
				const replacement = replacements.get(row.replacement);
				if (replacement === undefined) {
					failures.push(`${row.id}: 교체 id ${row.replacement}가 working_memory에 없음`);
				} else if (replacement.validUntil !== null || replacement.supersededBy !== null) {
					failures.push(`${row.id}: 교체 id ${row.replacement}가 무효화돼 있음`);
				}
			}
			continue;
		}
		if (memory.validUntil === null && memory.supersededBy === null) continue;
		const sources = memory.summaryOf.filter((source) => cascades.has(source));
		const explained =
			memory.table === "episodic_memory" &&
			invalidatedByNow(memory, options.now) === undefined &&
			sources.some((source) => memory.supersededBy === cascades.get(source));
		if (explained) {
			chained.push(row.id);
			continue;
		}
		const validUntil = memory.validUntil === null ? "None" : String(memory.validUntil);
		const supersededBy = memory.supersededBy === null ? "None" : String(memory.supersededBy);
		failures.push(
			`${row.id}: 유지 행인데 무효화돼 있음 (valid_until ${validUntil}, ` +
				`superseded_by ${supersededBy}, 같은 파일의 무효·교체 working id로 설명되지 않음)`,
		);
	}
	if (failures.length > 0) return { ok: false, text: failures.join("\n") };
	if (options.record) {
		const recorded = recordAuditState(
			options.statePath ?? bankFile.auditStateFile(options.workspaceDir),
			rows,
			memories,
			options.now,
		);
		if (recorded !== undefined) return { ok: false, text: recorded };
	}
	const lines = chained.map((id) => `연쇄 ${id}`);
	lines.push(`검증 통과 ${rows.length}행`);
	return { ok: true, text: lines.join("\n") };
}
