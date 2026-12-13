// 자체회고 세션 집계: <homeDir>/sessions 아래 최상위 세션 전사만 읽어 모델×컨텍스트 호출·비용과 오너 발화 신호를 센다.
// 결과는 던지지 않고 값으로 돌려준다(데몬 루프를 멈추지 않게). 하위 에이전트 전사(더 깊은 경로)는 읽지 않는다.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../omp/type-guards";

export const SESSION_BUCKETS = ["<100k", "100-300k", ">300k"] as const;
export type SessionBucket = (typeof SESSION_BUCKETS)[number];
/** `usage.cacheWrite`가 이 값 이상인 호출을 "무거운 캐시 쓰기"로 센다. */
export const CACHE_WRITE_HEAVY_TOKENS = 150_000;
/** 오너 불만 신호로 보는 부분 문자열(소문자 비교). */
export const USER_COMPLAINT_SIGNALS: readonly string[] = [
	"다시 해",
	"안 됐",
	"안됐",
	"안 돼",
	"안돼",
	"왜 ",
	"똑같",
	"또 실패",
	"이상해",
	"실패했",
	"오류",
];
/** 한 번에 읽는 최상위 세션 파일 상한(최근 수정 순). */
export const SESSION_RETRO_MAX_FILES = 200;

/** 최상위 세션 파일 모양: `<origin>/e<숫자>/<파일>.jsonl`. 하위 전사는 칸이 더 많다. */
const SESSION_FILE_SHAPE = /^[^/]+\/e[1-9]\d*\/[^/]+\.jsonl$/;
/** 정규화한 user 문장이 이보다 짧으면 재전송·불만 집계에서 뺀다. */
const MIN_SENTENCE_CHARS = 8;

export interface SessionRetroOptions {
	homeDir: string;
	now: number;
	/** 훑을 기간(시간). */
	hours: number;
	/** 기본 {@link SESSION_RETRO_MAX_FILES}. */
	maxFiles?: number;
}

export interface SessionBucketRow {
	model: string;
	bucket: SessionBucket;
	calls: number;
	/** `usage.cost.total` 합(달러). */
	costUsd: number;
}

export interface SessionRetroStats {
	/** 읽은 최상위 세션 파일 수. */
	files: number;
	/** `message.stopReason`이 `aborted`인 assistant 호출 수. */
	aborted: number;
	/** `message.stopReason`이 `error`인 assistant 호출 수. */
	errored: number;
	/** 같은 파일에서 같은 정규화 문장을 2회 이상 보낸 묶음 수. */
	resent: number;
	/** 불만 신호에 걸린 user 문장 수. */
	complaints: number;
	/** `usage.cacheWrite >= CACHE_WRITE_HEAVY_TOKENS` 호출 수. */
	cacheWriteHeavy: number;
	/** model×bucket, `calls` 내림차순 → `model` 오름차순 → `SESSION_BUCKETS` 순서. */
	rows: SessionBucketRow[];
}

interface SessionFile {
	path: string;
	mtimeMs: number;
}

/** 숫자만 쓰고 그 밖(undefined·NaN·Infinity·문자열)은 0으로 접는다. */
function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** user 본문: 문자열이면 그대로, 배열이면 `type: "text"` part만 줄바꿈으로 잇는다(다른 part는 무시). */
function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (isRecord(part) && part.type === "text" && typeof part.text === "string") parts.push(part.text);
	}
	return parts.join("\n");
}

/** prompt 토큰(input+cacheRead+cacheWrite)을 컨텍스트 버킷으로 가른다. */
function bucketOf(prompt: number): SessionBucket {
	if (prompt < 100_000) return "<100k";
	if (prompt <= 300_000) return "100-300k";
	return ">300k";
}

/** 한 줄을 레코드로 읽는다. JSON이 아니거나 객체가 아니면 undefined. */
function parseRecord(line: string): Record<string, unknown> | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return undefined;
	}
	return isRecord(parsed) ? parsed : undefined;
}

/** 후보 파일: 창 안 mtime인 최상위 세션 파일을 최근 수정 순으로 `maxFiles`개까지. 읽기 실패는 뺀다. */
function sessionFiles(sessionsRoot: string, since: number, maxFiles: number): SessionFile[] {
	let names: string[];
	try {
		names = [...new Bun.Glob("*/*/*.jsonl").scanSync({ cwd: sessionsRoot })];
	} catch {
		return [];
	}
	const found: SessionFile[] = [];
	for (const name of names) {
		const rel = name.replaceAll("\\", "/");
		if (!SESSION_FILE_SHAPE.test(rel)) continue;
		const path = join(sessionsRoot, rel);
		try {
			const stat = statSync(path);
			if (stat.mtimeMs >= since) found.push({ path, mtimeMs: stat.mtimeMs });
		} catch {
			// 못 여는 파일은 후보에서 뺀다(files에도 세지 않는다).
		}
	}
	found.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return found.slice(0, maxFiles);
}

/** rows 정렬: calls 내림차순 → model 오름차순 → SESSION_BUCKETS 순서. */
function compareRows(a: SessionBucketRow, b: SessionBucketRow): number {
	if (a.calls !== b.calls) return b.calls - a.calls;
	if (a.model !== b.model) return a.model < b.model ? -1 : 1;
	return SESSION_BUCKETS.indexOf(a.bucket) - SESSION_BUCKETS.indexOf(b.bucket);
}

export function collectSessionRetro(options: SessionRetroOptions): SessionRetroStats {
	const sessionsRoot = join(options.homeDir, "sessions");
	const stats: SessionRetroStats = {
		files: 0,
		aborted: 0,
		errored: 0,
		resent: 0,
		complaints: 0,
		cacheWriteHeavy: 0,
		rows: [],
	};
	if (!existsSync(sessionsRoot)) return stats;

	const since = options.now - options.hours * 3_600_000;
	const maxFiles = options.maxFiles ?? SESSION_RETRO_MAX_FILES;
	const rows = new Map<string, SessionBucketRow>();

	for (const file of sessionFiles(sessionsRoot, since, maxFiles)) {
		let lines: string[];
		try {
			lines = readFileSync(file.path, "utf8").split("\n");
		} catch {
			continue; // 못 읽는 파일은 files에 세지 않는다.
		}
		stats.files += 1;

		// 재전송은 같은 파일 안에서만 센다.
		const sentences = new Map<string, number>();
		for (const line of lines) {
			if (line.trim() === "") continue;
			const record = parseRecord(line);
			if (record === undefined || record.type !== "message") continue;
			const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
			if (Number.isNaN(at) || at < since || at > options.now) continue;
			const message = record.message;
			if (!isRecord(message)) continue;

			if (message.role === "user") {
				const sentence = contentText(message.content).replace(/\s+/gu, " ").trim().toLowerCase();
				if (sentence.length < MIN_SENTENCE_CHARS) continue;
				sentences.set(sentence, (sentences.get(sentence) ?? 0) + 1);
				if (USER_COMPLAINT_SIGNALS.some((signal) => sentence.includes(signal))) stats.complaints += 1;
				continue;
			}

			if (message.role !== "assistant") continue;
			// stopReason은 usage가 없어도 센다.
			if (message.stopReason === "aborted") stats.aborted += 1;
			if (message.stopReason === "error") stats.errored += 1;

			const usage = message.usage;
			if (!isRecord(usage)) continue;
			const prompt = num(usage.input) + num(usage.cacheRead) + num(usage.cacheWrite);
			const bucket = bucketOf(prompt);
			const model = typeof message.model === "string" && message.model !== "" ? message.model : "model";
			if (num(usage.cacheWrite) >= CACHE_WRITE_HEAVY_TOKENS) stats.cacheWriteHeavy += 1;

			const key = `${model}\u0000${bucket}`;
			const row = rows.get(key);
			if (row === undefined) {
				rows.set(key, {
					model,
					bucket,
					calls: 1,
					costUsd: isRecord(usage.cost) ? num(usage.cost.total) : 0,
				});
			} else {
				row.calls += 1;
				row.costUsd += isRecord(usage.cost) ? num(usage.cost.total) : 0;
			}
		}

		for (const count of sentences.values()) {
			if (count >= 2) stats.resent += 1;
		}
	}

	stats.rows = [...rows.values()].sort(compareRows);
	return stats;
}
