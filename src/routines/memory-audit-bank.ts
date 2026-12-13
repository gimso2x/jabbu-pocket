// 기억 교정 공통부: Mnemopi 은행 고르기·읽기 전용 열기·기억 유효 판정·시각 읽기·state.json 읽기.
// 수집기(memory-audit-collect)·검증기(memory-audit-check)·스냅샷(memory-audit-snapshot)이 같은 규칙을 쓰도록
// python 원본(examples/monitors/memory-audit/{collect,audit}.py)의 판정을 한곳에 모았다. 은행 DB는 언제나 읽기만 한다.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, normalize } from "node:path";

/** `--banks-root` 기본값: omp 세션이 쓰는 Mnemopi 은행들이 사는 곳. */
export const MEMORY_AUDIT_DEFAULT_BANKS_ROOT = "~/.omp/agent/memories/mnemopi/banks";
/** `routine collect memoryAudit`가 한 번에 보는 claim 수(기본·상한). */
export const MEMORY_AUDIT_DEFAULT_LIMIT = 30;
export const MEMORY_AUDIT_MAX_LIMIT = 40;
/** 같은 id·같은 내용을 다시 후보로 올리지 않는 기간. */
export const MEMORY_AUDIT_DEFAULT_RECHECK_DAYS = 30;
/** 잡음은 모니터 턴 기록이라 많아 봐야 몇 개지만, 출력 폭주를 막으려 10개로 자른다. */
export const MEMORY_AUDIT_MAX_NOISE = 10;
/** 후보 하나의 미리보기 길이와 수집 출력 전체 상한. */
export const MEMORY_AUDIT_PREVIEW_CHARS = 1500;
export const MEMORY_AUDIT_MAX_OUTPUT_CHARS = 50_000;
/** 같은 은행의 스냅샷을 남기는 수. */
export const MEMORY_AUDIT_DEFAULT_KEEP_SNAPSHOTS = 4;
/** 교체 메모를 찾을 때 보는 source와 본문 접두. */
export const MEMORY_AUDIT_RETAIN_SOURCE = "coding-agent-retain";
export const MEMORY_AUDIT_RETAIN_PREFIX = "기억 교정 ";

export interface MemoryAuditBankOptions {
	/** 명시한 `--bank <mnemopi.db>`. 없으면 banksRoot 아래에서 고른다. */
	bank?: string | undefined;
	banksRoot?: string | undefined;
	/** working_memory.metadata_json의 `cwd`와 견줄 작업 공간 경로. */
	workspaceDir: string;
}

/** state.json의 한 항목: 마지막 검사 시각·본문 해시·판정. python `memory_audit`가 쓰는 모양 그대로다. */
export interface AuditStateEntry {
	audited_at?: unknown;
	sha256?: unknown;
	verdict?: unknown;
}

export type AuditState = Record<string, AuditStateEntry | undefined>;

/** `~`·`~/…`만 홈으로 편다(python `expanduser`와 같은 범위). */
export function expandHomePath(path: string): string {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	return path;
}

/**
 * 은행 고르기: `--bank`가 있으면 그 파일(없으면 undefined), 없으면 `--banks-root` 아래 `*​/mnemopi.db` 중
 * working_memory.metadata_json의 cwd가 workspaceDir인 행이 가장 많은 은행. 동률이면 경로순 첫째다.
 * 후보 은행을 못 열면 그 은행만 건너뛴다.
 */
export function findMemoryBank(options: MemoryAuditBankOptions): string | undefined {
	if (options.bank !== undefined) {
		const path = expandHomePath(options.bank);
		return existsSync(path) ? path : undefined;
	}
	const root = expandHomePath(options.banksRoot ?? MEMORY_AUDIT_DEFAULT_BANKS_ROOT);
	if (!existsSync(root)) return undefined;
	let best: { count: number; path: string } | undefined;
	for (const path of [...new Bun.Glob("*/mnemopi.db").scanSync(root)].map((name) => join(root, name)).sort()) {
		let db: Database | undefined;
		try {
			db = openMemoryBank(path);
			const rows = db
				.query<{ metadata_json: string | null }, []>(
					`SELECT metadata_json FROM working_memory WHERE metadata_json LIKE '%"cwd"%'`,
				)
				.all();
			let count = 0;
			for (const row of rows) {
				let metadata: unknown;
				try {
					metadata = JSON.parse(row.metadata_json ?? "");
				} catch {
					continue;
				}
				const cwd = (metadata as { cwd?: unknown } | null)?.cwd;
				if (
					typeof cwd === "string" &&
					normalize(expandHomePath(cwd)) === normalize(expandHomePath(options.workspaceDir))
				)
					count += 1;
			}
			if (count > 0 && (best === undefined || count > best.count)) best = { count, path };
		} catch {
			// 못 여는 은행은 후보에서 뺀다
		} finally {
			db?.close();
		}
	}
	return best?.path;
}

/** 은행을 읽기 전용으로 연다. 쓰기 연결은 만들지 않는다(`-wal`·`-journal`도 생기지 않는다). */
export function openMemoryBank(path: string): Database {
	return new Database(path, { readonly: true, strict: true });
}

/** Mnemopi 시각 문자열(UTC ISO, `Z` 접미)을 epoch ms로. 시간대가 없으면 UTC로 본다(파싱 실패는 undefined). */
export function parseMemoryTime(value: unknown): number | undefined {
	if (value === null || value === undefined) return undefined;
	const text = String(value).trim();
	if (text === "") return undefined;
	const zoned = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(text) ? text : `${text}Z`;
	const ms = Date.parse(zoned);
	return Number.isNaN(ms) ? undefined : ms;
}

/** `timezone`에서의 UTC 오프셋(ms). DST가 있는 지역도 그 시각의 오프셋을 쓴다. */
function zoneOffsetMs(ms: number, timezone: string): number {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: timezone,
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	}).formatToParts(ms);
	const get = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
	const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
	return wall - Math.floor(ms / 1000) * 1000;
}

/**
 * `--now`·`--since`용 ISO8601 읽기: 시간대가 없으면 봇 시간대(`timezone`)의 벽시계로 본다(python `parse_now`).
 * 잘못된 값은 undefined.
 */
export function parseZonedTime(value: string, timezone: string): number | undefined {
	const text = value.trim();
	if (text === "") return undefined;
	if (/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(text)) {
		const ms = Date.parse(text);
		return Number.isNaN(ms) ? undefined : ms;
	}
	const wall = Date.parse(`${text}Z`);
	if (Number.isNaN(wall)) return undefined;
	// 오프셋은 그 시각에 따라 달라지므로 한 번 되돌려 다시 잰다(DST 경계).
	const first = wall - zoneOffsetMs(wall, timezone);
	return wall - zoneOffsetMs(first, timezone);
}

/** `YYYY-MM-DDTHH:MM:SSZ`: state의 audited_at과 문자열 비교용 UTC 표기. */
export function utcStamp(ms: number): string {
	return `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19)}Z`;
}

/**
 * Mnemopi 회상과 같은 유효 조건: `superseded_by`가 없고 `valid_until`이 비었거나 `now` 뒤다.
 * 시각으로 못 읽는 값은 python처럼 UTC 문자열 비교로 판정한다.
 */
export function isMemoryValid(validUntil: unknown, supersededBy: unknown, now: number): boolean {
	if (supersededBy !== null && supersededBy !== undefined) return false;
	if (validUntil === null || validUntil === undefined) return true;
	const until = parseMemoryTime(validUntil);
	return until === undefined ? String(validUntil) > utcStamp(now) : until > now;
}

/** `YYYY-MM-DD HH:MM`(설정 시간대): 수집 출력의 시각 표기. */
export function memoryMinuteText(ms: number, timezone: string): string {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: timezone,
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	}).formatToParts(ms);
	const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? "00";
	return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

/** 오류 문장의 첫 줄(빈 줄 건너뜀). stderr·경고 한 줄에 그대로 쓴다. */
export function firstLine(text: unknown): string {
	for (const line of String(text).split("\n")) {
		if (line.trim() !== "") return line.trim();
	}
	return "";
}

/** `<workspace>/memory-audit/state.json`: 검사 이력의 기본 자리. */
export function auditStateFile(workspaceDir: string): string {
	return join(workspaceDir, "memory-audit", "state.json");
}

/** state.json을 읽는다. 없으면 `missing`, 깨졌으면 `error: <첫 줄>`(python `load_state`). */
export function readAuditState(path: string): { state: AuditState; status: string } {
	if (!existsSync(path)) return { state: {}, status: "missing" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		return { state: {}, status: `error: ${firstLine(error)}` };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { state: {}, status: "error: JSON 객체가 아님" };
	}
	return { state: parsed as AuditState, status: "ok" };
}

/** 같은 id·같은 내용을 `days`일 안에 검사했는가: sha256이 같고 audited_at이 창 안이어야 한다. */
export function recentlyAudited(state: AuditState, id: string, content: string, now: number, days: number): boolean {
	const entry = state[id];
	if (typeof entry !== "object" || entry === null) return false;
	if (entry.sha256 !== Bun.CryptoHasher.hash("sha256", content, "hex")) return false;
	const audited = parseMemoryTime(entry.audited_at);
	return audited !== undefined && now - audited < days * 86_400_000;
}
