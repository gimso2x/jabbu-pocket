// 3-way 보수적 영속 상태 로더(horon failover_budget 패턴):
// 파일/텍스트 없음(missing) · 정상 복원(ok) · 손상/읽기 실패(unreadable)를 구분해
// 손상된 상태가 조용히 빈 상태로 리셋되지 않게 한다.
import { readRegularText } from "./stamp";

export type StateLoadResult<T> =
	| { kind: "missing" }
	| { kind: "ok"; value: T }
	| { kind: "unreadable"; reason: "io" | "corrupt"; detail: string };

function errorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
	return typeof error.code === "string" ? error.code : undefined;
}

function errorDetail(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** JSON 문자열을 3-way 결과로 복원한다. undefined는 missing, 파싱·형식 실패는 unreadable(corrupt). */
export function loadJsonTextState<T>(
	raw: string | undefined,
	parse: (parsed: unknown) => T | undefined,
): StateLoadResult<T> {
	if (raw === undefined) return { kind: "missing" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return { kind: "unreadable", reason: "corrupt", detail: errorDetail(error) };
	}
	const value = parse(parsed);
	if (value === undefined) return { kind: "unreadable", reason: "corrupt", detail: "unexpected shape" };
	return { kind: "ok", value };
}

/** 정규 파일 JSON을 3-way 결과로 읽는다. ENOENT만 missing, 나머지 IO 오류·비정규 파일은 unreadable(io). */
export function loadJsonFileState<T>(path: string, parse: (parsed: unknown) => T | undefined): StateLoadResult<T> {
	let text: string;
	try {
		text = readRegularText(path);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return { kind: "missing" };
		return { kind: "unreadable", reason: "io", detail: errorDetail(error) };
	}
	return loadJsonTextState(text, parse);
}
