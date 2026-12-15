// 오너 명령 차단 글로브(`hostTools.extraDenyCommands`): 경로 글로브(`Bun.Glob`은 `/`를 건너뜀)와 달리 `*`/`?`가 `/`를 포함한 모든 문자와 짝지어진다.

export type GlobToken =
	| { kind: "star" }
	| { kind: "any" }
	| { kind: "lit"; char: string }
	| { kind: "class"; negated: boolean; chars: Set<string>; ranges: Array<readonly [number, number]> };

export interface CompiledCommandGlob {
	pattern: string;
	literalHead: string;
	match: (lowerText: string) => boolean;
}

const MAX_GLOB_LEN = 256;
const WORD_BOUNDARY_BEFORE = /[\s;&|(`"':,]/;
const SEGMENT_SPLIT = /(?:&&|\|\||[;|\n])+/;

function parseCharClass(
	lower: string,
	openAt: number,
): { token: Extract<GlobToken, { kind: "class" }>; next: number } | null {
	let i = openAt + 1;
	let negated = false;
	const lead = lower.charAt(i);
	if (lead === "!" || lead === "^") {
		negated = true;
		i += 1;
	}
	const chars = new Set<string>();
	const ranges: Array<readonly [number, number]> = [];
	while (i < lower.length && lower.charAt(i) !== "]") {
		const ch = lower.charAt(i);
		const startCode = ch.codePointAt(0);
		if (startCode === undefined) return null;
		if (i + 2 < lower.length && lower.charAt(i + 1) === "-" && lower.charAt(i + 2) !== "]") {
			const endCode = lower.charAt(i + 2).codePointAt(0);
			if (endCode === undefined || startCode > endCode) return null;
			ranges.push([startCode, endCode]);
			i += 3;
			continue;
		}
		chars.add(ch);
		i += 1;
	}
	if (i >= lower.length || (chars.size === 0 && ranges.length === 0)) return null;
	return { token: { kind: "class", negated, chars, ranges }, next: i + 1 };
}

function matchesClass(tok: Extract<GlobToken, { kind: "class" }>, ch: string): boolean {
	let hit = tok.chars.has(ch);
	if (!hit && tok.ranges.length > 0) {
		const code = ch.codePointAt(0);
		if (code !== undefined) hit = tok.ranges.some(([lo, hi]) => code >= lo && code <= hi);
	}
	return tok.negated ? !hit : hit;
}

function matchTokens(tokens: readonly GlobToken[], text: string): boolean {
	let pi = 0;
	let ti = 0;
	let starPi = -1;
	let starTi = 0;
	while (ti < text.length) {
		const tok = tokens[pi];
		if (tok?.kind === "star") {
			starPi = pi;
			starTi = ti;
			pi += 1;
			continue;
		}
		const ch = text.charAt(ti);
		const hit =
			tok !== undefined &&
			(tok.kind === "any" ||
				(tok.kind === "lit" && tok.char === ch) ||
				(tok.kind === "class" && matchesClass(tok, ch)));
		if (hit) {
			pi += 1;
			ti += 1;
			continue;
		}
		if (starPi >= 0) {
			starTi += 1;
			ti = starTi;
			pi = starPi + 1;
			continue;
		}
		return false;
	}
	while (tokens[pi]?.kind === "star") pi += 1;
	return pi === tokens.length;
}

/** fnmatch식 명령 글로브를 컴파일한다. 빈 값·길이 초과·제어문자·잘못된 `[...]` 클래스는 `null`. */
export function compileCommandGlob(raw: string): CompiledCommandGlob | null {
	const pattern = raw.trim();
	if (pattern.length === 0 || pattern.length > MAX_GLOB_LEN || /\p{Cc}/u.test(pattern)) return null;
	const lower = pattern.toLowerCase();
	const tokens: GlobToken[] = [];
	for (let i = 0; i < lower.length; ) {
		const ch = lower.charAt(i);
		if (ch === "*") {
			if (tokens.at(-1)?.kind !== "star") tokens.push({ kind: "star" });
			i += 1;
		} else if (ch === "?") {
			tokens.push({ kind: "any" });
			i += 1;
		} else if (ch === "[") {
			const parsed = parseCharClass(lower, i);
			if (parsed === null) return null;
			tokens.push(parsed.token);
			i = parsed.next;
		} else {
			tokens.push({ kind: "lit", char: ch });
			i += 1;
		}
	}
	let literalHead = "";
	for (const tok of tokens) {
		if (tok.kind !== "lit" || WORD_BOUNDARY_BEFORE.test(tok.char)) break;
		literalHead += tok.char;
	}
	return { pattern, literalHead, match: (lowerText: string) => matchTokens(tokens, lowerText) };
}

function matchCandidateOffset(compiled: CompiledCommandGlob, candidate: string): number {
	if (compiled.match(candidate)) return 0;
	if (compiled.literalHead === "") return -1;
	let pos = candidate.indexOf(compiled.literalHead);
	while (pos >= 0) {
		if ((pos === 0 || WORD_BOUNDARY_BEFORE.test(candidate.charAt(pos - 1))) && compiled.match(candidate.slice(pos))) {
			return pos;
		}
		pos = candidate.indexOf(compiled.literalHead, pos + 1);
	}
	return -1;
}

/**
 * `text` 전체(공백 압축·소문자화) 또는 셸 구획(`;`, `&`, `|`, 줄바꿈 분할)이 `compiled`에 걸리면
 * `text` 기준 근사 0-based 오프셋을, 안 걸리면 `-1`을 돌려준다.
 */
export function matchCommandGlobInText(compiled: CompiledCommandGlob, text: string): number {
	const norm = text
		.replace(/[ \t]+/g, " ")
		.trim()
		.toLowerCase();
	if (norm === "") return -1;
	const lowerText = text.toLowerCase();
	const approxOffset = (matchedText: string, innerOffset: number): number => {
		const needle = compiled.literalHead || matchedText.slice(innerOffset, innerOffset + 16).trim();
		if (needle === "") return 0;
		const at = lowerText.indexOf(needle);
		return Math.max(at, 0);
	};
	const fullAt = matchCandidateOffset(compiled, norm);
	if (fullAt >= 0) return approxOffset(norm, fullAt);
	for (const rawSeg of norm.split(SEGMENT_SPLIT)) {
		const seg = rawSeg.trim();
		if (seg === "") continue;
		const segAt = matchCandidateOffset(compiled, seg);
		if (segAt >= 0) return approxOffset(seg, segAt);
	}
	return -1;
}
