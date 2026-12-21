// 세션 `.jsonl` 파일의 꼬리만 읽어 커서(`afterEntryId`/`since`)가 있는 줄부터 끝까지 찾는다. 세션 파일은
// append-only라 커서가 보통 꼬리 근처에 있다: 64 KiB 창에서 시작해 ×4로 키우며, 커서를 찾으면 그 줄부터
// 반환하고, 창이 파일 전체를 덮었는데도 없으면 못 찾았다고 알린다. 창 경계에서 잘린 첫 줄은 버린다 — 잘린
// 줄이 커서 자체이면 다음 창으로 넘어가 찾고, 커서보다 앞선 줄이면 어차피 잘려 나가므로 결과는 같다
// (엔트리 id는 세션 안에서 유일하다).
import { closeSync, fstatSync, openSync } from "node:fs";
import { open } from "node:fs/promises";
import { rawNeedle, skipsLine } from "../omp/session-line-gate";
import { readFdRange } from "../omp/tail-scan";

/** 첫 꼬리 창의 크기. 커서가 보통 꼬리 근처에 있어 한 번의 읽기로 충분하다. */
const SESSION_TAIL_INITIAL_BYTES = 64 * 1024;
/** 창을 키우는 배수. */
const SESSION_TAIL_GROWTH = 4;

export interface SessionTailOptions {
	/** 첫 창의 크기(바이트). 기본값은 64 KiB. */
	initialBytes?: number;
}

/** 꼬리 탐색 결과: `found`가 참이면 `lines`는 커서 줄부터 파일 끝까지의 원문 줄이다. */
export interface SessionTail {
	found: boolean;
	lines: string[];
}

/** 창 텍스트를 줄로 나눈다. 끝 개행이 만든 빈 꼬리는 줄이 아니니 빼고, 창 시작점이 0보다 크면 첫 줄은 경계에서 잘렸을 수 있어 버린다. */
function tailWindowLines(text: string, start: number): string[] {
	const lines = text.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	return start === 0 ? lines : lines.slice(1);
}

/**
 * 파일 꼬리를 `initialBytes`(기본 64 KiB)부터 ×4로 키운 창으로 읽으며 `judge`가 결과를 낼 때까지 반복한다. `judge`는 창의
 * 온전한 줄과 창 시작 위치(0이면 파일 처음부터)를 받아, 더 읽어야 하면 undefined를 낸다 — 창이 파일 전체(start 0)이면
 * 반드시 결과를 내야 한다. 파일을 열거나 읽을 수 없으면 그 오류를 그대로 던진다.
 */
export async function scanTailWindows<T>(
	file: string,
	judge: (lines: string[], start: number) => T | undefined,
	initialBytes = SESSION_TAIL_INITIAL_BYTES,
): Promise<T> {
	const handle = await open(file, "r");
	try {
		const size = (await handle.stat()).size;
		for (let window = initialBytes; ; window *= SESSION_TAIL_GROWTH) {
			const start = Math.max(0, size - window);
			const buffer = Buffer.alloc(size - start);
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
			const result = judge(tailWindowLines(buffer.subarray(0, bytesRead).toString("utf8"), start), start);
			if (result !== undefined) return result;
		}
	} finally {
		await handle.close();
	}
}

/** `scanTailWindows`의 동기판. */
function scanTailWindowsSync<T>(
	file: string,
	judge: (lines: string[], start: number) => T | undefined,
	initialBytes = SESSION_TAIL_INITIAL_BYTES,
): T {
	const fd = openSync(file, "r");
	try {
		const size = fstatSync(fd).size;
		for (let window = initialBytes; ; window *= SESSION_TAIL_GROWTH) {
			const start = Math.max(0, size - window);
			const result = judge(tailWindowLines(readFdRange(fd, start, size).toString("utf8"), start), start);
			if (result !== undefined) return result;
		}
	} finally {
		closeSync(fd);
	}
}

/** `id`가 `cursorId`인 줄의 위치. 파싱에 실패한 줄은 커서가 아니다(손상 여부는 호출자가 판단한다). */
function findCursorLine(lines: readonly string[], cursorId: string): number {
	// The id is compared on the parsed record, so a line that cannot hold it as text — a long, closed record without
	// the id (the id needs no JSON escape, else there are no needles and nothing is skipped) — is not the cursor line.
	const needles = rawNeedle(cursorId);
	return lines.findIndex((line) => {
		if (skipsLine(line, needles)) return false;
		try {
			const parsed: unknown = JSON.parse(line);
			return typeof parsed === "object" && parsed !== null && "id" in parsed && parsed.id === cursorId;
		} catch {
			return false;
		}
	});
}

/** 창 하나의 판정: 커서 줄부터 끝까지, 창이 파일 전체인데 없으면 못 찾음, 아니면 undefined(창을 키운다). */
function judgeCursor(cursorId: string): (lines: string[], start: number) => SessionTail | undefined {
	return (lines, start) => {
		const at = findCursorLine(lines, cursorId);
		if (at !== -1) return { found: true, lines: lines.slice(at) };
		return start === 0 ? { found: false, lines: [] } : undefined;
	};
}

/**
 * `file`의 꼬리에서 `cursorId` 줄을 찾아 그 줄부터 끝까지의 원문 줄을 반환한다. 파일을 열거나 읽을 수
 * 없으면 그 오류를 그대로 던진다(호출자가 없는 파일·읽기 실패를 구분한다).
 */
export function readSessionTailLines(
	file: string,
	cursorId: string,
	options: SessionTailOptions = {},
): Promise<SessionTail> {
	return scanTailWindows(file, judgeCursor(cursorId), options.initialBytes);
}

/** `readSessionTailLines`의 동기판. 파일을 열거나 읽을 수 없으면 그 오류를 그대로 던진다. */
export function readSessionTailLinesSync(
	file: string,
	cursorId: string,
	options: SessionTailOptions = {},
): SessionTail {
	return scanTailWindowsSync(file, judgeCursor(cursorId), options.initialBytes);
}
