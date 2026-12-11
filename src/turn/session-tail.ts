// 세션 `.jsonl` 파일의 꼬리만 읽어 커서(`afterEntryId`/`since`)가 있는 줄부터 끝까지 찾는다. 세션 파일은
// append-only라 커서가 보통 꼬리 근처에 있다: 64 KiB 창에서 시작해 ×4로 키우며, 커서를 찾으면 그 줄부터
// 반환하고, 창이 파일 전체를 덮었는데도 없으면 못 찾았다고 알린다. 창 경계에서 잘린 첫 줄은 버린다 — 잘린
// 줄이 커서 자체이면 다음 창으로 넘어가 찾고, 커서보다 앞선 줄이면 어차피 잘려 나가므로 결과는 같다
// (엔트리 id는 세션 안에서 유일하다).
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { open } from "node:fs/promises";
import { rawNeedle, skipsLine } from "../omp/session-line-gate";

/** 첫 꼬리 창의 크기. 커서가 보통 꼬리 근처에 있어 한 번의 읽기로 충분하다. */
export const SESSION_TAIL_INITIAL_BYTES = 64 * 1024;
/** 커서를 못 찾았을 때 창을 키우는 배수. */
export const SESSION_TAIL_GROWTH = 4;

export interface SessionTailOptions {
	/** 첫 창의 크기(바이트). 기본값은 `SESSION_TAIL_INITIAL_BYTES`. */
	initialBytes?: number;
}

/** 꼬리 탐색 결과: `found`가 참이면 `lines`는 커서 줄부터 파일 끝까지의 원문 줄이다. */
export interface SessionTail {
	found: boolean;
	lines: string[];
}

/** 창 텍스트를 줄로 나눈다. 끝 개행이 만든 빈 꼬리는 줄이 아니니 빼고, 창 시작점이 0보다 크면 첫 줄은 경계에서 잘렸을 수 있어 버린다. */
export function tailWindowLines(text: string, start: number): string[] {
	const lines = text.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	return start === 0 ? lines : lines.slice(1);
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

/** `readWindow(start, end)`가 읽은 창으로 커서를 찾는다. 못 찾으면 창을 키워 다시 읽는다. */
function searchTailWindows(
	size: number,
	cursorId: string,
	initialBytes: number,
	readWindow: (start: number, end: number) => string,
): SessionTail {
	let window = initialBytes;
	for (;;) {
		const start = Math.max(0, size - window);
		const lines = tailWindowLines(readWindow(start, size), start);
		const at = findCursorLine(lines, cursorId);
		if (at !== -1) return { found: true, lines: lines.slice(at) };
		if (start === 0) return { found: false, lines: [] };
		window *= SESSION_TAIL_GROWTH;
	}
}

/**
 * `file`의 꼬리에서 `cursorId` 줄을 찾아 그 줄부터 끝까지의 원문 줄을 반환한다. 파일을 열거나 읽을 수
 * 없으면 그 오류를 그대로 던진다(호출자가 없는 파일·읽기 실패를 구분한다).
 */
export async function readSessionTailLines(
	file: string,
	cursorId: string,
	options: SessionTailOptions = {},
): Promise<SessionTail> {
	const handle = await open(file, "r");
	try {
		const size = (await handle.stat()).size;
		const initialBytes = options.initialBytes ?? SESSION_TAIL_INITIAL_BYTES;
		let window = initialBytes;
		for (;;) {
			const start = Math.max(0, size - window);
			const buffer = Buffer.alloc(size - start);
			await handle.read(buffer, 0, buffer.length, start);
			const lines = tailWindowLines(buffer.toString("utf8"), start);
			const at = findCursorLine(lines, cursorId);
			if (at !== -1) return { found: true, lines: lines.slice(at) };
			if (start === 0) return { found: false, lines: [] };
			window *= SESSION_TAIL_GROWTH;
		}
	} finally {
		await handle.close();
	}
}

/** `readSessionTailLines`의 동기판. 파일을 열거나 읽을 수 없으면 그 오류를 그대로 던진다. */
export function readSessionTailLinesSync(
	file: string,
	cursorId: string,
	options: SessionTailOptions = {},
): SessionTail {
	const fd = openSync(file, "r");
	try {
		const size = fstatSync(fd).size;
		return searchTailWindows(size, cursorId, options.initialBytes ?? SESSION_TAIL_INITIAL_BYTES, (start, end) => {
			const buffer = Buffer.alloc(end - start);
			readSync(fd, buffer, 0, buffer.length, start);
			return buffer.toString("utf8");
		});
	} finally {
		closeSync(fd);
	}
}
