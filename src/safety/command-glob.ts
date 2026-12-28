// 오너 명령 차단 글로브(`hostTools.extraDenyCommands`): 경로 글로브(`Bun.Glob`은 `/`를 건너뜀)와 달리 `*`/`?`가 `/`를 포함한 모든 문자와 짝지어진다.

export type GlobToken =
	| { kind: "star" }
	| { kind: "any" }
	| { kind: "lit"; char: string }
	| { kind: "class"; negated: boolean; chars: Set<string>; ranges: Array<readonly [number, number]> };

export interface CompiledCommandGlob {
	pattern: string;
	literalHead: string;
	literalSuffix: string;
	literalRuns: readonly string[];
	match: (lowerText: string) => boolean;
	matchFrom: (lowerText: string, start: number) => boolean;
}

const MAX_GLOB_LEN = 256;
const WORD_BOUNDARY_BEFORE = /[\s;&|(`"':,]/;
const SEGMENT_SPLIT = /(?:&&|\|\||[;|\n])+/;
/** Also cuts at a lone `&`, `(`, `)` and a backtick; the `&` and `|` of a redirection (`2>&1`, `&>`, `>|`) are no cuts. */
const SUBCOMMAND_SPLIT = /(?:&&|\|\||[;\n()`]|(?<!>)\||(?<![<>])&(?!>))+/;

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

function matchTokensFrom(tokens: readonly GlobToken[], text: string, start: number): boolean {
	let pi = 0;
	let ti = start;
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
	const literalRuns: string[] = [];
	let run = "";
	for (const tok of tokens) {
		if (tok.kind === "lit") run += tok.char;
		else if (run !== "") {
			literalRuns.push(run);
			run = "";
		}
	}
	if (run !== "") literalRuns.push(run);
	const literalSuffix = tokens.at(-1)?.kind === "lit" ? (run === "" ? (literalRuns.at(-1) ?? "") : run) : "";
	return {
		pattern,
		literalHead,
		literalSuffix,
		literalRuns,
		match: (lowerText: string) => matchTokensFrom(tokens, lowerText, 0),
		matchFrom: (lowerText: string, start: number) => matchTokensFrom(tokens, lowerText, start),
	};
}

const atWordBoundary = (candidate: string, pos: number): boolean =>
	pos === 0 || candidate.charAt(pos - 1) === "/" || WORD_BOUNDARY_BEFORE.test(candidate.charAt(pos - 1));

function matchCandidateOffset(compiled: CompiledCommandGlob, candidate: string, maxStart = candidate.length): number {
	if (compiled.literalSuffix !== "" && !candidate.endsWith(compiled.literalSuffix)) return -1;
	for (const literal of compiled.literalRuns) if (!candidate.includes(literal)) return -1;
	if (compiled.match(candidate)) return 0;
	if (compiled.pattern.startsWith("*")) return -1;
	if (compiled.literalHead === "") {
		for (let pos = 1; pos <= maxStart && pos < candidate.length; pos += 1) {
			if (atWordBoundary(candidate, pos) && compiled.matchFrom(candidate, pos)) return pos;
		}
		return -1;
	}
	let pos = candidate.indexOf(compiled.literalHead);
	while (pos >= 0 && pos <= maxStart) {
		if (atWordBoundary(candidate, pos) && compiled.matchFrom(candidate, pos)) return pos;
		pos = candidate.indexOf(compiled.literalHead, pos + 1);
	}
	return -1;
}

/** Shell-escapes argv elements so an argument's own words/operators never look like command tokens. */
function escapedArgv(argv: readonly string[]): { line: string; headLength: number } {
	const parts = argv.map((arg) => arg.replace(/[^A-Za-z0-9_./:@%+=-]/g, "\\$&"));
	return { line: parts.join(" ").toLowerCase(), headLength: (parts[0] ?? "").length };
}

/** Whether a direct-exec `command` signal's argv is denied; only the executable path may begin a command token. */
export function matchDeniedArgv(compiled: CompiledCommandGlob, argv: readonly string[]): boolean {
	if (argv.length === 0) return false;
	const { line, headLength } = escapedArgv(argv);
	return matchCandidateOffset(compiled, line, headLength) >= 0;
}

function rawEndsWithNormalizedSuffix(text: string, suffix: string): boolean {
	// 비ASCII(예: İ → "i\u0307")나 연속 공백이 섞이면 전체 norm 경로로 폴백해 기준 구현과 일치시킨다.
	if (suffix.includes("  ")) return true;
	for (let i = 0; i < suffix.length; i += 1) if (suffix.charCodeAt(i) > 0x7f) return true;
	let ti = text.length;
	while (ti > 0 && /\s/.test(text.charAt(ti - 1))) ti -= 1;
	let si = suffix.length;
	while (si > 0) {
		const sc = suffix.charAt(si - 1);
		if (sc === " ") {
			if (ti === 0 || !/[ \t]/.test(text.charAt(ti - 1))) return false;
			while (ti > 0 && /[ \t]/.test(text.charAt(ti - 1))) ti -= 1;
			si -= 1;
		} else {
			if (ti === 0) return false;
			const code = text.charCodeAt(ti - 1);
			if (code > 0x7f) return true;
			const lowerCode = code >= 65 && code <= 90 ? code + 32 : code;
			if (lowerCode !== sc.charCodeAt(0)) return false;
			ti -= 1;
			si -= 1;
		}
	}
	return true;
}

/** `segment` (words split by one space) without the redirections at its end, such as `> log 2>&1` or `>/tmp/x`. */
function withoutTrailingRedirects(segment: string): string {
	const words = segment.split(" ");
	let end = words.length;
	while (end > 0) {
		const word = words[end - 1] ?? "";
		const at = word.search(/[<>]/);
		if (at < 0) {
			if (!/[<>][&|]?$/.test(words[end - 2] ?? "")) break; // not the target of an operator before it
			end -= 1;
			continue;
		}
		// What precedes the operator stays unless it is its file descriptor (`2>`) or the `&` of `&>`.
		const head = word.slice(0, at).replace(/^\d+$|&$/, "");
		if (head === "") end -= 1;
		else words[end - 1] = head;
	}
	return words.slice(0, end).join(" ");
}

/**
 * `text` 전체(공백 압축·소문자화) 또는 셸 구획(`;`, `&`, `|`, 괄호, 백틱, 줄바꿈 분할, 끝의 리다이렉션을 뗀 것 포함)이 `compiled`에 걸리면
 * `text` 기준 근사 0-based 오프셋을, 안 걸리면 `-1`을 돌려준다.
 */
export function matchCommandGlobInText(compiled: CompiledCommandGlob, text: string): number {
	const hasSeparator = /[;&|\n()`<>]/.test(text);
	if (compiled.literalSuffix !== "" && !hasSeparator && !rawEndsWithNormalizedSuffix(text, compiled.literalSuffix))
		return -1;
	const norm = text
		.replace(/[ \t]+/g, " ")
		.trim()
		.toLowerCase();
	if (norm === "") return -1;
	let lowerText: string | undefined;
	const approxOffset = (matchedText: string, innerOffset: number): number => {
		const needle = compiled.literalHead || matchedText.slice(innerOffset, innerOffset + 16).trim();
		if (needle === "") return 0;
		lowerText ??= text.toLowerCase();
		const at = lowerText.indexOf(needle);
		return Math.max(at, 0);
	};
	const fullAt = matchCandidateOffset(compiled, norm);
	if (fullAt >= 0) return approxOffset(norm, fullAt);
	if (!hasSeparator) return -1;
	// A set: the three readings of a command are mostly one string, and a multi-`*` glob compares it in quadratic time.
	const segments = new Set(norm.split(SEGMENT_SPLIT).map((segment) => segment.trim()));
	for (const part of norm.split(SUBCOMMAND_SPLIT)) {
		const command = part.trim();
		segments.add(command).add(withoutTrailingRedirects(command));
	}
	for (const seg of segments) {
		if (seg === "") continue;
		const segAt = matchCandidateOffset(compiled, seg);
		if (segAt >= 0) return approxOffset(seg, segAt);
	}
	return -1;
}
