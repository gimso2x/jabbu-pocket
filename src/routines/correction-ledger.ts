// 교정 장부(`workspace/corrections/`) 관리: 규칙은 rules.tsv, 기록은 ledger.jsonl에 한 줄씩 둔다.
// 파일이 없거나 깨졌거나 DB 조회가 실패해도 던지지 않고 LedgerResult로 돌려준다(데몬 루프를 멈추지 않는다).
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { localDay } from "../time";
import { hasSecretShape, maskRoutineText } from "./secret-shape";

export interface CorrectionLedgerOptions {
	homeDir: string;
	workspaceDir: string;
	now: number;
	timezone: string;
}

export interface LedgerResult {
	ok: boolean;
	messages: string[];
}

interface RuleInput {
	id: string;
	text: string;
	source: string;
}

interface InboundRow {
	origin_key: string;
	created_at: number;
	thread_ref: string | null;
	peer_user_id: string | null;
	text_ref: string;
}

interface LedgerLine {
	line: number;
	raw: string;
}

const RULES_FILE = "rules.tsv";
const LEDGER_FILE = "ledger.jsonl";
const RULES_HEADER = "id\ttext\tsource";
const RULE_ID = /^r-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RULE_SOURCE = /^(?:owner\.md|persona|soul|RULES §\d+|new)$/;
const LEDGER_DATE = /^\d{4}-\d{2}-\d{2}$/;
const QUOTE_MAX = 200;
const DEFAULT_DAYS = 14;
const DEFAULT_MIN = 1;
const DAY_MS = 86_400_000;

export function correctionsDir(workspaceDir: string): string {
	return join(workspaceDir, "corrections");
}

// rulesFile·ledgerFile은 여러 곳에서 같은 경로를 만들어야 해서 이름을 붙여 둔다.
const rulesFile = (workspaceDir: string): string => join(correctionsDir(workspaceDir), RULES_FILE);
const ledgerFile = (workspaceDir: string): string => join(correctionsDir(workspaceDir), LEDGER_FILE);

/** 오류에서 파일 시스템 코드만 뽑는다(원문 메시지에 비밀값이 섞일 수 있어 그대로 싣지 않는다). */
function errorCode(error: unknown): string {
	if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
		return error.code;
	}
	return "읽기 실패";
}

/** 파일이 없으면 `{}`, 읽을 수 없으면 `{ error }`, 있으면 `{ text }`(빈 파일은 `""`). */
function readText(path: string): { text?: string; error?: string } {
	if (!existsSync(path)) return {};
	try {
		return { text: readFileSync(path, "utf8") };
	} catch (error) {
		return { error: errorCode(error) };
	}
}

/** JSON.parse 결과가 객체인지 확인하는 경계 판정기(배열·null 제외). */
function isJsonObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 줄바꿈으로 나누고 마지막 개행이 만든 빈 줄과 CRLF의 `\r`을 지운다. */
function splitLines(raw: string): string[] {
	if (raw === "") return [];
	const lines = raw.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/** 디렉터리를 만들고 한 줄을 덧붙인다. 실패하면 오류 코드 문구. */
function appendLine(path: string, text: string): string | undefined {
	try {
		mkdirSync(dirname(path), { recursive: true });
		appendFileSync(path, text.endsWith("\n") ? text : `${text}\n`);
		return undefined;
	} catch (error) {
		return errorCode(error);
	}
}

/** rules.tsv를 헤더까지 검사해 읽는다. 없으면 빈 목록, 헤더가 다르면 오류. */
function readRules(workspaceDir: string): { ok: true; rows: RuleInput[] } | { ok: false; messages: string[] } {
	const read = readText(rulesFile(workspaceDir));
	if (read.error !== undefined) return { ok: false, messages: [`${RULES_FILE}: 읽기 실패 (${read.error})`] };
	if (read.text === undefined || read.text === "") return { ok: true, rows: [] };
	const lines = splitLines(read.text);
	if (lines[0] !== RULES_HEADER) return { ok: false, messages: [`${RULES_FILE}:1: 헤더가 아니다 (${RULES_HEADER})`] };
	const rows: RuleInput[] = [];
	const seen = new Set<string>();
	for (let index = 1; index < lines.length; index += 1) {
		const line = index + 1;
		const columns = (lines[index] ?? "").split("\t");
		if (columns.length !== 3) {
			return { ok: false, messages: [`${RULES_FILE}:${line}: 열 ${columns.length}개 (3개 필요)`] };
		}
		const [id = "", text = "", source = ""] = columns;
		if (seen.has(id)) return { ok: false, messages: [`${RULES_FILE}:${line}: 규칙 id 중복: ${id}`] };
		seen.add(id);
		rows.push({ id, text, source });
	}
	return { ok: true, rows };
}

/** 보고용 규칙 id→text 지도. 깨진 행은 건너뛰고 헤더가 없으면 첫 줄부터 데이터로 본다. */
function ruleTextMap(workspaceDir: string): { map: Map<string, string>; error?: string } {
	const read = readText(rulesFile(workspaceDir));
	if (read.error !== undefined) return { map: new Map<string, string>(), error: read.error };
	const map = new Map<string, string>();
	if (read.text === undefined) return { map };
	const lines = splitLines(read.text);
	const start = lines[0] === RULES_HEADER ? 1 : 0;
	for (const line of lines.slice(start)) {
		const columns = line.split("\t");
		if (columns.length !== 3) continue;
		const [id = "", text = ""] = columns;
		if (!map.has(id)) map.set(id, text);
	}
	return { map };
}

/** ledger.jsonl의 비어 있지 않은 줄(줄 번호와 원문). 없으면 빈 목록, 읽을 수 없으면 오류. */
function ledgerLines(workspaceDir: string): { lines?: LedgerLine[]; error?: string; needsSeparator?: boolean } {
	const read = readText(ledgerFile(workspaceDir));
	if (read.error !== undefined) return { error: read.error };
	if (read.text === undefined) return { lines: [], needsSeparator: false };
	const lines: LedgerLine[] = [];
	for (const [index, raw] of splitLines(read.text).entries()) {
		if (raw.trim() === "") continue;
		lines.push({ line: index + 1, raw });
	}
	return { lines, needsSeparator: read.text !== "" && !read.text.endsWith("\n") };
}

/** JSON 한 줄을 객체로 읽는다. 객체가 아니거나 깨진 줄은 undefined. */
function parseLedgerEntry(raw: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(raw);
		return isJsonObject(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** 발췌: 마스킹한 뒤 공백을 한 칸으로 접고 200자에서 자른다(자르면 `…`). */
function quoteOf(textRef: string): string {
	const collapsed = maskRoutineText(textRef).replace(/\s+/g, " ").trim();
	const chars = [...collapsed];
	return chars.length > QUOTE_MAX ? `${chars.slice(0, QUOTE_MAX).join("")}…` : collapsed;
}

/** inbound 한 행을 읽기 전용 DB에서 가져온다. 장부가 없거나 조회가 실패하면 오류 문구. */
function readInbound(
	homeDir: string,
	inboundId: number,
): { ok: true; row: InboundRow } | { ok: false; message: string } {
	const dbPath = join(homeDir, "jabbu.db");
	if (!existsSync(dbPath)) return { ok: false, message: `장부 없음: ${dbPath}` };
	let db: Database | undefined;
	try {
		db = new Database(dbPath, { readonly: true, strict: true });
		db.run("PRAGMA busy_timeout = 5000");
		const row = db
			.query("SELECT origin_key, created_at, thread_ref, peer_user_id, text_ref FROM inbound WHERE inbound_id = ?")
			.get(inboundId) as InboundRow | null;
		if (row === null) return { ok: false, message: `inbound 없음: ${inboundId}` };
		return { ok: true, row };
	} catch (error) {
		return { ok: false, message: `inbound 조회 실패: ${errorCode(error)}` };
	} finally {
		db?.close();
	}
}

/** 규칙 한 줄을 rules.tsv에 더한다. 같은 id는 다시 넣지 않고, 비밀 모양은 마스킹해 쓴다. */
export function ruleAdd(
	options: CorrectionLedgerOptions,
	input: { id: string; text: string; source: string },
): LedgerResult {
	const { id, text, source } = input;
	if (!RULE_ID.test(id)) return { ok: false, messages: [`규칙 id 형식 오류: ${id}`] };
	if (text.trim() === "") return { ok: false, messages: [`규칙 text가 비었다: ${id}`] };
	if (/[\t\r\n]/.test(text)) return { ok: false, messages: [`규칙 text에 탭·줄바꿈이 있다: ${id}`] };
	if (!RULE_SOURCE.test(source)) return { ok: false, messages: [`규칙 source 형식 오류: ${source}`] };

	const read = readText(rulesFile(options.workspaceDir));
	if (read.error !== undefined) return { ok: false, messages: [`${RULES_FILE}: 읽기 실패 (${read.error})`] };
	const existing = read.text ?? "";
	const lines = existing === "" ? [] : splitLines(existing);
	if (lines.length > 0 && lines[0] !== RULES_HEADER)
		return { ok: false, messages: [`${RULES_FILE}:1: 헤더가 아니다 (${RULES_HEADER})`] };
	const ids = new Set<string>();
	for (const line of lines.slice(1)) {
		const columns = line.split("\t");
		ids.add(columns[0] ?? "");
	}
	if (ids.has(id)) return { ok: false, messages: [`규칙 id 중복: ${id}`] };

	// 파일이 없거나 비어 있으면 헤더부터 쓴다. 기존 마지막 줄에 개행이 없으면 먼저 띄운다.
	const prefix = lines.length === 0 ? `${RULES_HEADER}\n` : existing.endsWith("\n") ? "" : "\n";
	const row = `${prefix}${id}\t${maskRoutineText(text)}\t${source}`;
	const writeError = appendLine(rulesFile(options.workspaceDir), row);
	if (writeError !== undefined) return { ok: false, messages: [`${RULES_FILE}: 쓰기 실패 (${writeError})`] };
	return { ok: true, messages: [`규칙 추가: ${id}`] };
}

/** 교정 한 건을 ledger.jsonl에 기록한다. 피어봇 발화·중복 inbound·비밀 모양은 거절한다. */
export function correctionAdd(
	options: CorrectionLedgerOptions,
	input: { inboundId: number; rule: string; miss: string },
): LedgerResult {
	const { inboundId, rule, miss } = input;
	if (!Number.isInteger(inboundId) || inboundId <= 0)
		return { ok: false, messages: [`inbound id가 양의 정수가 아니다: ${inboundId}`] };

	const rules = readRules(options.workspaceDir);
	if (!rules.ok) return { ok: false, messages: rules.messages };
	if (!rules.rows.some((row) => row.id === rule)) return { ok: false, messages: [`규칙 없음: ${rule}`] };

	if (miss.trim() === "") return { ok: false, messages: ["miss가 비었다"] };
	if (/[\r\n]/.test(miss)) return { ok: false, messages: ["miss는 한 줄이어야 한다"] };
	if (hasSecretShape(miss)) return { ok: false, messages: ["비밀 모양이 남았다"] };

	const ledger = ledgerLines(options.workspaceDir);
	if (ledger.error !== undefined) return { ok: false, messages: [`${LEDGER_FILE}: 읽기 실패 (${ledger.error})`] };
	const duplicate = (ledger.lines ?? []).some((line) => parseLedgerEntry(line.raw)?.inboundId === inboundId);
	if (duplicate) return { ok: false, messages: [`이미 기록된 inbound: ${inboundId}`] };

	const inbound = readInbound(options.homeDir, inboundId);
	if (!inbound.ok) return { ok: false, messages: [inbound.message] };
	const { row } = inbound;
	if (row.peer_user_id !== null)
		return { ok: false, messages: [`피어봇 발화는 교정 장부에 넣지 않는다: ${inboundId}`] };

	// localDay는 YYYYMMDD를 주므로 대시를 넣어 장부의 YYYY-MM-DD로 만든다.
	const compact = localDay(row.created_at, options.timezone);
	const date = `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;
	// 키 순서(inboundId, date, rule, miss, threadRef, quote)를 그대로 유지해 한 줄로 쓴다.
	const entry = {
		inboundId,
		date,
		rule,
		miss: maskRoutineText(miss),
		threadRef: row.thread_ref,
		quote: quoteOf(row.text_ref),
	};
	const prefix = ledger.needsSeparator === true ? "\n" : "";
	const writeError = appendLine(ledgerFile(options.workspaceDir), `${prefix}${JSON.stringify(entry)}`);
	if (writeError !== undefined) return { ok: false, messages: [`${LEDGER_FILE}: 쓰기 실패 (${writeError})`] };
	return { ok: true, messages: [`기록: inbound ${inboundId} -> ${rule}`] };
}

/** rules.tsv와 ledger.jsonl을 검사한다. 문제마다 `파일:줄: 사유` 한 줄, 없으면 정상 요약. */
export function ledgerValidate(options: CorrectionLedgerOptions): LedgerResult {
	const problems: string[] = [];
	const ruleIds = new Set<string>();

	const rulesRead = readText(rulesFile(options.workspaceDir));
	if (rulesRead.error !== undefined) {
		problems.push(`${RULES_FILE}: 읽기 실패 (${rulesRead.error})`);
	} else if (rulesRead.text !== undefined) {
		const lines = splitLines(rulesRead.text);
		if (lines[0] !== RULES_HEADER) problems.push(`${RULES_FILE}:1: 헤더가 아니다 (${RULES_HEADER})`);
		for (let index = 1; index < lines.length; index += 1) {
			const line = index + 1;
			const columns = (lines[index] ?? "").split("\t");
			if (columns.length !== 3) {
				problems.push(`${RULES_FILE}:${line}: 열 ${columns.length}개 (3개 필요)`);
				continue;
			}
			const [id = "", text = ""] = columns;
			if (!RULE_ID.test(id)) problems.push(`${RULES_FILE}:${line}: 규칙 id 형식 오류: ${id}`);
			if (ruleIds.has(id)) problems.push(`${RULES_FILE}:${line}: 규칙 id 중복: ${id}`);
			ruleIds.add(id);
			if (text.trim() === "") problems.push(`${RULES_FILE}:${line}: 규칙 text가 비었다`);
			if (hasSecretShape(text)) problems.push(`${RULES_FILE}:${line}: 비밀 모양이 남았다`);
		}
	}

	const ledgerRead = ledgerLines(options.workspaceDir);
	let entries = 0;
	if (ledgerRead.error !== undefined) {
		problems.push(`${LEDGER_FILE}: 읽기 실패 (${ledgerRead.error})`);
	} else {
		const seen = new Set<number>();
		for (const { line, raw } of ledgerRead.lines ?? []) {
			entries += 1;
			const entry = parseLedgerEntry(raw);
			if (entry === undefined) {
				problems.push(`${LEDGER_FILE}:${line}: JSON 객체가 아니다`);
				continue;
			}
			const inboundId = entry.inboundId;
			const date = entry.date;
			const rule = entry.rule;
			const miss = entry.miss;
			if (typeof inboundId !== "number" || !Number.isInteger(inboundId) || inboundId <= 0) {
				problems.push(`${LEDGER_FILE}:${line}: inboundId가 양의 정수가 아니다`);
			} else if (seen.has(inboundId)) {
				problems.push(`${LEDGER_FILE}:${line}: inbound 중복: ${inboundId}`);
			} else {
				seen.add(inboundId);
			}
			if (typeof date !== "string" || !LEDGER_DATE.test(date)) problems.push(`${LEDGER_FILE}:${line}: date 형식 오류`);
			if (typeof rule !== "string" || !ruleIds.has(rule))
				problems.push(`${LEDGER_FILE}:${line}: 규칙 없음: ${String(rule)}`);
			if (typeof miss !== "string" || miss.trim() === "") {
				problems.push(`${LEDGER_FILE}:${line}: miss가 비었다`);
			} else {
				if (/[\r\n]/.test(miss)) problems.push(`${LEDGER_FILE}:${line}: miss가 한 줄이 아니다`);
				if (hasSecretShape(miss)) problems.push(`${LEDGER_FILE}:${line}: 비밀 모양이 남았다`);
			}
		}
	}

	if (problems.length > 0) return { ok: false, messages: problems };
	return { ok: true, messages: [`장부 정상: 규칙 ${ruleIds.size} · 기록 ${entries}`] };
}

/** 최근 `days`일 규칙 위반을 규칙별로 세어 표나 JSON 한 덩어리로 돌려준다. */
export function ledgerReport(
	options: CorrectionLedgerOptions,
	input: { days?: number; min?: number; json?: boolean },
): LedgerResult {
	const days =
		typeof input.days === "number" && Number.isInteger(input.days) && input.days > 0 ? input.days : DEFAULT_DAYS;
	const min = typeof input.min === "number" && Number.isInteger(input.min) && input.min >= 0 ? input.min : DEFAULT_MIN;

	const rules = ruleTextMap(options.workspaceDir);
	if (rules.error !== undefined) return { ok: false, messages: [`${RULES_FILE}: 읽기 실패 (${rules.error})`] };
	const ledger = ledgerLines(options.workspaceDir);
	if (ledger.error !== undefined) return { ok: false, messages: [`${LEDGER_FILE}: 읽기 실패 (${ledger.error})`] };

	const cutoff = options.now - days * DAY_MS;
	const counts = new Map<string, { count: number; lastDate: string }>();
	let total = 0;
	for (const { raw } of ledger.lines ?? []) {
		const entry = parseLedgerEntry(raw);
		if (entry === undefined) continue;
		const date = entry.date;
		const rule = entry.rule;
		if (typeof date !== "string" || typeof rule !== "string") continue;
		const at = Date.parse(`${date}T00:00:00Z`);
		if (!Number.isFinite(at) || at < cutoff) continue;
		total += 1;
		const current = counts.get(rule) ?? { count: 0, lastDate: "" };
		current.count += 1;
		if (date > current.lastDate) current.lastDate = date;
		counts.set(rule, current);
	}

	const rows = [...counts.entries()]
		.filter(([, value]) => value.count >= min)
		.map(([id, value]) => ({ id, text: rules.map.get(id) ?? "", count: value.count, lastDate: value.lastDate }))
		.sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

	if (input.json === true) return { ok: true, messages: [JSON.stringify({ days, min, rules: rows })] };

	const lines = [`최근 ${days}일 규칙 위반 ${total}건`];
	if (rows.length === 0) lines.push("  (해당 없음)");
	for (const row of rows) lines.push(`  ${row.id}\t${row.count}회\t${row.text}`);
	return { ok: true, messages: lines };
}
