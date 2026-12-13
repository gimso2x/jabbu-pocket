// 관찰지(owner.md) 기계 검사와 편집 전 스냅샷. 형식·절 순서·날짜·상한·비밀 모양·사실 유실을 모두 모아 결과로 돌려주고
// 던지지 않는다. 검사는 읽기 전용이고, 스냅샷만 `owner-history/`에 하루 한 장씩(덮어쓰지 않음) 쓴다.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { localDay } from "../time";
import { hasSecretShape } from "./secret-shape";

/** @public 관찰지 크기 상한(바이트). 넘으면 세션 주입 때 잘릴 수 있다. */
export const OWNER_CHECK_DEFAULT_MAX_BYTES = 12288;
/** @public `결정 기록`에 둘 수 있는 항목 수 상한. */
export const OWNER_CHECK_DEFAULT_MAX_DECISIONS = 12;
/** @public 관찰지의 다섯 절 이름. 파일에 이 순서대로 있어야 한다. */
export const OWNER_SECTIONS = ["선호·말투", "지금 관심사", "결정 기록", "피할 것", "관찰 갱신 기록"] as const;

/** @public 검사·스냅샷 입력. `now`는 ms, `timezone`은 IANA 이름이다. */
export interface OwnerCheckOptions {
	workspaceDir: string;
	now: number;
	timezone: string;
	maxBytes?: number;
	maxDecisions?: number;
}

/** @public 검사 결과. `text`는 `OWNER_OK` 한 줄이거나 문제마다 `OWNER_PROBLEM <코드>` 한 줄이다. */
export interface OwnerCheckResult {
	ok: boolean;
	problems: string[];
	text: string;
}

const DAY_MS = 86_400_000;
const INTEREST_STALE_DAYS = 14;
const HISTORY_MAX_ITEMS = 7;
const FACT_LOST_PER_LINE = 5;

const SECTION_NAMES: readonly string[] = OWNER_SECTIONS;
/** 절 제목: `## <이름>`(뒤 공백 허용). */
const HEADING = /^## (.*)$/;
/** 항목: `- (MM-DD) 내용` 또는 `- (MM-DD에 … 대신) 내용`. */
const BULLET = /^- \((\d{2})-(\d{2})(?:에 .+ 대신)?\) .+/;
/** 항목 앞 `- (MM-DD…)` 꼬리표. 사실 토큰은 이 뒤 본문에서만 뽑는다. */
const BULLET_PREFIX = /^- \(\d{2}-\d{2}(?:에 .+ 대신)?\)\s*/;
/** 사실 토큰: 한글 낱말과 영숫자 낱말을 함께 본다(관찰지는 한국어라 한글만 보면 유실을 못 잡는다). */
const TOKEN = /[A-Za-z0-9가-힣][A-Za-z0-9가-힣._#/-]*/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

/** 관찰지 파일 경로(`<workspaceDir>/owner.md`). */
export function ownerNotesPath(workspaceDir: string): string {
	return join(workspaceDir, "owner.md");
}

/** 하루 한 장 스냅샷 경로: `<workspaceDir>/owner-history/<YYYY-MM-DD>.md`, 날짜는 `timezone` 기준이다. */
export function ownerSnapshotPath(workspaceDir: string, now: number, timezone: string): string {
	const day = localDay(now, timezone);
	return join(workspaceDir, "owner-history", `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}.md`);
}

interface OwnerBullet {
	text: string;
	month: number;
	day: number;
}

interface OwnerLayout {
	/** 파일에 나온 순서대로의 절 이름(중복 포함). */
	order: string[];
	/** 절 이름 → 항목들. 제목이 있는 절만 키를 가진다. */
	bullets: Map<string, OwnerBullet[]>;
	/** 형식이 틀린 줄의 앞 60자(파일 순서). */
	strayFormat: string[];
}

/** 줄 배열을 절·항목·형식 오류로 나눈다. 절 밖(제목·머리말)의 줄은 검사하지 않는다. */
function parseOwnerLines(lines: readonly string[]): OwnerLayout {
	const order: string[] = [];
	const bullets = new Map<string, OwnerBullet[]>();
	const strayFormat: string[] = [];
	let current: string | undefined;
	for (let index = 0; index < lines.length; index += 1) {
		const line = (lines[index] ?? "").replace(/\s+$/, "");
		const heading = HEADING.exec(line);
		if (heading) {
			const name = heading[1] ?? "";
			if (SECTION_NAMES.includes(name)) {
				order.push(name);
				if (!bullets.has(name)) bullets.set(name, []);
				current = name;
			} else {
				// 모르는 절이면 그 아래는 어느 알려진 절에도 속하지 않는다
				current = undefined;
			}
			continue;
		}
		if (line === "" || current === undefined) continue;
		const match = BULLET.exec(line);
		if (!match) {
			strayFormat.push(line.slice(0, 60));
			continue;
		}
		const list = bullets.get(current) ?? [];
		list.push({
			text: line,
			month: Number(match[1] ?? 0),
			day: Number(match[2] ?? 0),
		});
		bullets.set(current, list);
	}
	return { order, bullets, strayFormat };
}

interface LocalDayParts {
	year: number;
	month: number;
	day: number;
}

/** `timezone` 기준 오늘의 달력 날짜. */
function localDayParts(now: number, timezone: string): LocalDayParts {
	const day = localDay(now, timezone);
	return { year: Number(day.slice(0, 4)), month: Number(day.slice(4, 6)), day: Number(day.slice(6, 8)) };
}

/** `MM-DD`의 연도를 정한다: 그 해 같은 날이 `now`보다 31일 넘게 뒤면 작년으로 본다. */
function bulletDayMs(bullet: OwnerBullet, today: LocalDayParts, now: number): number {
	let year = today.year;
	if (Date.UTC(year, bullet.month - 1, bullet.day) - now > 31 * DAY_MS) year -= 1;
	return Date.UTC(year, bullet.month - 1, bullet.day);
}

/** `MM-DD` 표기(항목이 적은 두 자리를 그대로 쓴다). */
function bulletDateText(bullet: OwnerBullet): string {
	return `${String(bullet.month).padStart(2, "0")}-${String(bullet.day).padStart(2, "0")}`;
}

function toResult(problems: string[]): OwnerCheckResult {
	const text = problems.length === 0 ? "OWNER_OK" : problems.map((p) => `OWNER_PROBLEM ${p}`).join("\n");
	return { ok: problems.length === 0, problems, text };
}

/**
 * @public owner.md를 기계적으로 검사한다. 문제를 첫 하나에서 멈추지 않고 모두 모으고, 없는 파일도 결과로 답한다.
 */
export function checkOwnerNotes(options: OwnerCheckOptions): OwnerCheckResult {
	const path = ownerNotesPath(options.workspaceDir);
	const problems: string[] = [];
	if (!existsSync(path)) {
		problems.push(`missing: owner.md 없음(${path})`);
		return toResult(problems);
	}
	const maxBytes = options.maxBytes ?? OWNER_CHECK_DEFAULT_MAX_BYTES;
	const maxDecisions = options.maxDecisions ?? OWNER_CHECK_DEFAULT_MAX_DECISIONS;
	const size = statSync(path).size;
	if (size > maxBytes) problems.push(`size_over: ${size}B > ${maxBytes}B`);

	const text = readFileSync(path, "utf8");
	const lines = text.split("\n");
	const layout = parseOwnerLines(lines);

	// 절: 빠진 절과 순서 뒤바뀜을 따로 알린다
	for (const name of OWNER_SECTIONS) {
		if (!layout.bullets.has(name)) problems.push(`section_missing: ${name}`);
	}
	for (let i = 1; i < layout.order.length; i += 1) {
		const prev = layout.order[i - 1] ?? "";
		const name = layout.order[i] ?? "";
		if (SECTION_NAMES.indexOf(name) < SECTION_NAMES.indexOf(prev)) {
			problems.push(`section_order: ${name} after ${prev}`);
		}
	}
	for (const stray of layout.strayFormat) problems.push(`bullet_format: "${stray}"`);
	for (const name of OWNER_SECTIONS) {
		const items = layout.bullets.get(name);
		if (items !== undefined && items.length === 0) problems.push(`section_empty: ${name}`);
	}

	// 날짜: 미래 날짜는 어느 절이든, 관심사 노후는 `지금 관심사`만 본다
	const today = localDayParts(options.now, options.timezone);
	const todayMs = Date.UTC(today.year, today.month - 1, today.day);
	for (const name of OWNER_SECTIONS) {
		for (const bullet of layout.bullets.get(name) ?? []) {
			const dayMs = bulletDayMs(bullet, today, options.now);
			if (dayMs > todayMs) problems.push(`future_date: ${bulletDateText(bullet)}`);
			if (name === "지금 관심사" && options.now - dayMs > INTEREST_STALE_DAYS * DAY_MS) {
				problems.push(`interest_stale: ${bulletDateText(bullet)}`);
			}
		}
	}

	const decisions = layout.bullets.get("결정 기록") ?? [];
	if (decisions.length > maxDecisions) {
		problems.push(`decisions_over: ${decisions.length} > ${maxDecisions}`);
	}
	const history = layout.bullets.get("관찰 갱신 기록") ?? [];
	if (history.length > HISTORY_MAX_ITEMS) {
		problems.push(`history_over: ${history.length} > ${HISTORY_MAX_ITEMS}`);
	}

	// 비밀 모양·이메일: 줄마다 한 건만 알린다(비밀 모양이 이메일보다 먼저다)
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		if (hasSecretShape(line)) problems.push(`secret: ${index + 1}`);
		else if (EMAIL.test(line)) problems.push(`email: ${index + 1}`);
	}

	problems.push(...factLossProblems(options, text));

	return toResult(problems);
}

/** 오늘 스냅샷의 `결정 기록` 항목이 지금 관찰지(또는 결정 보관본)에서 사라졌는지 토큰 단위로 본다. */
function factLossProblems(options: OwnerCheckOptions, currentText: string): string[] {
	const problems: string[] = [];
	const snapshotPath = ownerSnapshotPath(options.workspaceDir, options.now, options.timezone);
	if (!existsSync(snapshotPath)) return problems;
	const snapshot = parseOwnerLines(readFileSync(snapshotPath, "utf8").split("\n"));
	const archivePath = join(options.workspaceDir, "owner-decisions-archive.md");
	const archive = existsSync(archivePath) ? readFileSync(archivePath, "utf8") : undefined;
	for (const bullet of snapshot.bullets.get("결정 기록") ?? []) {
		const trimmed = bullet.text.trim();
		if (currentText.includes(trimmed)) continue;
		if (archive?.includes(trimmed)) continue;
		const body = trimmed.replace(BULLET_PREFIX, "");
		const lost: string[] = [];
		for (const token of body.match(TOKEN) ?? []) {
			if (token.length >= 2 && !currentText.includes(token)) lost.push(token);
		}
		for (const token of lost.slice(0, FACT_LOST_PER_LINE)) problems.push(`decision_fact_lost: ${token}`);
		if (lost.length > FACT_LOST_PER_LINE) problems.push("decision_fact_lost: …");
	}
	return problems;
}

/**
 * @public 편집 전 스냅샷을 남긴다. 오늘 것이 이미 있으면 덮어쓰지 않고, owner.md가 없으면 실패로 답한다.
 */
export function snapshotOwnerNotes(options: OwnerCheckOptions): {
	ok: boolean;
	path: string;
	created: boolean;
	text: string;
} {
	const path = ownerSnapshotPath(options.workspaceDir, options.now, options.timezone);
	mkdirSync(dirname(path), { recursive: true });
	if (existsSync(path)) return { ok: true, path, created: false, text: `스냅샷 이미 있음: ${path}` };
	const ownerPath = ownerNotesPath(options.workspaceDir);
	if (!existsSync(ownerPath)) {
		return { ok: false, path, created: false, text: `스냅샷 실패: owner.md 없음(${ownerPath})` };
	}
	writeFileSync(path, readFileSync(ownerPath));
	return { ok: true, path, created: true, text: `스냅샷 저장: ${path}` };
}
