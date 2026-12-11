// 운영 세션 기록(읽기 전용)으로 새 대화 첫 호출의 토큰과 조각 크기를 모은다. 글 본문은 읽어도 내보내지 않는다(크기만).
// 표 출력은 `src/dev/prompt-size.ts --home`이 맡는다.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../src/omp/type-guards";

export type SessionKind = "Discord 대화" | "[TASK]" | "모니터";
const KINDS: readonly SessionKind[] = ["Discord 대화", "[TASK]", "모니터"];
const PINNED_FILE = "pinned-owner-docs.txt";
const DAY_MS = 86_400_000;

export interface SessionSample {
	kind: SessionKind;
	/** 첫 호출의 입력 + 캐시 읽기 + 캐시 쓰기(세션 기록의 실제 값). */
	firstCallTokens: number;
	/** 첫 호출에서 캐시로 읽은 토큰(첫 호출 토큰의 일부). */
	cacheReadTokens: number;
	cacheRead: boolean;
	pinnedBytes: number;
	firstUserBytes: number;
	/** 첫 호출 앞에 기록된 `custom_message`의 바이트 합. */
	customBytes: number;
	/** 둘째 호출의 입력 증가분 ÷ 그 사이 글 바이트. 둘째 호출이 없으면 `undefined`. */
	tokensPerByte: number | undefined;
}

interface Usage {
	total: number;
	cacheRead: number;
}

const bytesOf = (v: unknown): number => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v ?? ""));

function usageOf(message: Record<string, unknown>): Usage | undefined {
	const u = message.usage;
	if (!isRecord(u)) return undefined;
	const n = (key: string): number => (typeof u[key] === "number" ? u[key] : 0);
	return { total: n("input") + n("cacheRead") + n("cacheWrite"), cacheRead: n("cacheRead") };
}

/** 대화 종류. 레인·검토·그 밖의 키는 `undefined`(표에 없다). */
export function kindOfOrigin(origin: string): SessionKind | undefined {
	if (origin.startsWith("discord/")) return "Discord 대화";
	if (origin.startsWith("jabbu/task/")) return "[TASK]";
	if (origin.startsWith("monitor/")) return "모니터";
	return undefined;
}

/** The origin key a session directory name encodes; `undefined` for a name that does not decode (a broken `%` escape). */
function originOfDir(name: string): string | undefined {
	try {
		return decodeURIComponent(name);
	} catch {
		return undefined;
	}
}

/** 세션 파일 이름(`2026-12-06T13-38-23-686Z_<id>.jsonl`)의 시작 시각(ms). */
export function startOfFile(name: string): number | undefined {
	const m = /^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z_/.exec(name);
	const ms = m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : Number.NaN;
	return Number.isNaN(ms) ? undefined : ms;
}

/** 세션 기록 한 개의 표본. 모델 호출이 없었던 세션은 `undefined`. */
export function sampleOfRecords(kind: SessionKind, lines: readonly string[], pinnedBytes: number): SessionSample | undefined {
	let firstUserBytes = 0;
	let customBytes = 0;
	let first: Usage | undefined;
	let between = 0;
	let second: Usage | undefined;
	for (const line of lines) {
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(record)) continue;
		if (record.type === "custom_message" && first === undefined) customBytes += bytesOf(record.content);
		if (record.type !== "message" || !isRecord(record.message)) continue;
		const message = record.message;
		const usage = message.role === "assistant" ? usageOf(message) : undefined;
		if (first === undefined) {
			if (message.role === "user" && firstUserBytes === 0) firstUserBytes = bytesOf(message.content);
			if (usage !== undefined) {
				first = usage;
				between += bytesOf(message.content);
			}
		} else if (usage !== undefined) {
			second = usage;
			break;
		} else between += bytesOf(message.content);
	}
	if (first === undefined) return undefined;
	const grew = second === undefined ? 0 : second.total - first.total;
	return {
		kind,
		firstCallTokens: first.total,
		cacheReadTokens: first.cacheRead,
		cacheRead: first.cacheRead > 0,
		pinnedBytes,
		firstUserBytes,
		customBytes,
		tokensPerByte: second !== undefined && grew > 0 && between > 0 ? grew / between : undefined,
	};
}

/** `home`의 세션 디렉터리에서 `days`일 안에 시작한 세션의 표본. 파일 이름의 시각으로 먼저 거르고 걸린 것만 읽는다. */
export function readSessions(home: string, days: number, now: number = Date.now()): SessionSample[] {
	const root = join(home, "sessions");
	if (!existsSync(root)) return [];
	const samples: SessionSample[] = [];
	for (const originDir of readdirSync(root)) {
		const origin = originOfDir(originDir);
		const kind = origin === undefined ? undefined : kindOfOrigin(origin);
		if (kind === undefined || !statSync(join(root, originDir)).isDirectory()) continue;
		for (const engine of readdirSync(join(root, originDir))) {
			const dir = join(root, originDir, engine);
			if (!statSync(dir).isDirectory()) continue;
			const pinned = join(dir, PINNED_FILE);
			const pinnedBytes = existsSync(pinned) ? statSync(pinned).size : 0;
			for (const file of readdirSync(dir)) {
				const start = startOfFile(file);
				if (start === undefined || start < now - days * DAY_MS || !file.endsWith(".jsonl")) continue;
				const sample = sampleOfRecords(kind, readFileSync(join(dir, file), "utf8").split("\n"), pinnedBytes);
				if (sample !== undefined) samples.push(sample);
			}
		}
	}
	return samples;
}

export function median(values: readonly number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2 === 1 ? (sorted[mid] ?? 0) : Math.round(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
}

/** 표본 전체의 캐시 히트율: 첫 호출 토큰 가운데 캐시로 읽은 몫. 잴 토큰이 없으면 `percent`는 `undefined`. */
export interface CacheHitRate {
	cacheReadTokens: number;
	totalTokens: number;
	/** 0..100, 소수 한 자리까지. */
	percent: number | undefined;
}

/** 표본의 첫 호출 토큰을 모두 더해 캐시 히트율을 낸다(세션별 비율의 평균이 아니라 토큰 합의 비율). */
export function cacheHitRate(samples: readonly SessionSample[]): CacheHitRate {
	const cacheReadTokens = samples.reduce((all, s) => all + s.cacheReadTokens, 0);
	const totalTokens = samples.reduce((all, s) => all + s.firstCallTokens, 0);
	return {
		cacheReadTokens,
		totalTokens,
		percent: totalTokens === 0 ? undefined : Math.round((cacheReadTokens / totalTokens) * 1000) / 10,
	};
}

/** 종류별 집계 표(Markdown). 표본이 없으면 "세션 0개" 한 줄이다. */
export function sessionTable(samples: readonly SessionSample[], days: number): string {
	if (samples.length === 0) return `운영 세션 기록: 최근 ${days}일에 시작한 세션 0개`;
	const ratio = median(samples.flatMap((s) => (s.tokensPerByte === undefined ? [] : [s.tokensPerByte * 1000]))) / 1000;
	const head = `운영 세션 기록: 최근 ${days}일에 시작한 세션 ${samples.length}개. 첫 호출 토큰은 기록의 실제 값, 조각 토큰은 바이트 × ${ratio.toFixed(3)}(둘째 호출의 증가분 ÷ 그 사이 글 바이트의 가운데값)의 추정이다.`;
	const rows = KINDS.flatMap((kind) => {
		const own = samples.filter((s) => s.kind === kind);
		if (own.length === 0) return [];
		const calls = own.map((s) => s.firstCallTokens);
		const pieces = (s: SessionSample): number => Math.round((s.pinnedBytes + s.firstUserBytes + s.customBytes) * ratio);
		const measured = median(own.map(pieces));
		return [
			`| ${kind} | ${own.length} | ${median(calls)} | ${Math.min(...calls)} | ${Math.max(...calls)} | ${own.filter((s) => s.cacheRead).length} | ${median(own.map((s) => s.pinnedBytes))} | ${median(own.map((s) => s.firstUserBytes))} | ${median(own.map((s) => s.customBytes))} | ${measured} | ${median(calls) - measured} | ${(cacheHitRate(own).percent ?? 0).toFixed(1)} |`,
		];
	});
	return [
		head,
		"| 종류 | 세션 | 첫 호출 가운데값 | 최소 | 최대 | 캐시 읽은 세션 | 고정 사본 바이트 | 첫 사용자 글 바이트 | 첫 호출 앞 custom_message 바이트 | 잰 조각의 합(토큰) | 나머지(토큰) | 캐시 히트율(%) |",
		"|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
		...rows,
	].join("\n");
}
