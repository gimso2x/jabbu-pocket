/**
 * One-line judgements of the integrity judge, written as forward scans. A diff can carry a generated or minified file on a
 * single 200k-character line, where `\b(?:test|it|describe)\b[^\n]*\{[^}]*\bskip\s*:\s*true\b` and
 * `\b(?:throw|raise|panic)\b.*not[ _-]?implemented` backtracked quadratically; these read the line with a cursor that
 * only moves forward.
 */

/** What a line starts in: code, a slash-star comment, or a backtick string that spans lines. */
export type CodeState = "code" | "block" | "template";

/** What a `/` follows when it opens a regular expression rather than dividing or closing a tag. */
const BEFORE_REGEX =
	/(?:^|[(,=:[!&|?{;*%~^]|(?<!\+)\+|(?<!-)-|=>|\b(?:return|typeof|case|in|of|do|else|void|delete|throw|await|yield))\s{0,80}$/;

/** Index of the `/` that closes the regular expression opened at `start` on this line, or -1; a `/` in `[…]` is text. */
function regexEnd(line: string, start: number): number {
	let inClass = false;
	for (let i = start + 1; i < line.length; i++) {
		const ch = line[i];
		if (ch === "\\") i += 1;
		else if (ch === "[") inClass = true;
		else if (ch === "]") inClass = false;
		else if (ch === "/" && !inClass) return i;
	}
	return -1;
}

/**
 * The state after `line`, which started in `state`. A comment and a backtick string exclude each other: a comment opener
 * inside a template is text, a backtick inside a comment opens nothing. Quoted strings, regular expressions, `<!-- -->`
 * and `//` comments end with their line; `js`: backtick strings and regular expressions exist in this file.
 */
export function codeStateAfter(line: string, state: CodeState, js: boolean): CodeState {
	let now = state;
	let noCloser = "";
	for (let i = 0; i < line.length; i++) {
		const ch = line[i] as string;
		if (now === "block") {
			const close = line.indexOf("*/", i);
			if (close < 0) return now;
			now = "code";
			i = close + 1;
		} else if (ch === "\\") {
			i += 1;
		} else if (now === "template") {
			if (ch === "`") now = "code";
		} else if (ch === "/" && line[i + 1] === "/") {
			return now;
		} else if (ch === "/" && line[i + 1] === "*") {
			now = "block";
			i += 1;
		} else if (js && ch === "/" && !noCloser.includes(ch) && BEFORE_REGEX.test(line.slice(Math.max(0, i - 90), i))) {
			const end = regexEnd(line, i);
			if (end >= 0) i = end;
			else noCloser += ch;
		} else if (ch === "<" && line.startsWith("<!--", i)) {
			const close = line.indexOf("-->", i + 4);
			if (close < 0) return now;
			i = close + 2;
		} else if (js && ch === "`") {
			now = "template";
		} else if ((ch === '"' || ch === "'") && !noCloser.includes(ch)) {
			let end = i + 1;
			while (end < line.length && line[end] !== ch) end += line[end] === "\\" ? 2 : 1;
			if (end < line.length) i = end;
			else noCloser += ch;
		}
	}
	return now;
}

/** `\w` of a pattern without the `u` flag, which is what `\b` looks at. */
function isWord(code: number): boolean {
	return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

/** `\s` of a pattern without the `u` flag: ASCII controls plus the Unicode spaces JavaScript counts as white. */
function isSpace(code: number): boolean {
	return (
		(code >= 9 && code <= 13) ||
		code === 32 ||
		code === 0xa0 ||
		code === 0x1680 ||
		(code >= 0x2000 && code <= 0x200a) ||
		code === 0x2028 ||
		code === 0x2029 ||
		code === 0x202f ||
		code === 0x205f ||
		code === 0x3000 ||
		code === 0xfeff
	);
}

/** Whether ASCII `word` sits at `at`, any case, without copying the line. */
function wordAt(text: string, at: number, word: string): boolean {
	if (at < 0 || at + word.length > text.length) return false;
	for (let i = 0; i < word.length; i++) if ((text.charCodeAt(at + i) | 0x20) !== word.charCodeAt(i)) return false;
	return true;
}

/** The end of the first whole-word match of `words` (`\b(?:…)\b`): an earlier one can match whatever a later one can. */
function keywordEnd(text: string, words: readonly string[]): number | undefined {
	for (let i = 0; i < text.length; i++) {
		if (i > 0 && isWord(text.charCodeAt(i - 1))) continue;
		for (const word of words) {
			if (!wordAt(text, i, word)) continue;
			if (!isWord(text.charCodeAt(i + word.length))) return i + word.length;
		}
	}
	return undefined;
}

const THROW_WORDS = ["throw", "raise", "panic"];
const TEST_WORDS = ["test", "it", "describe"];

/** `\b(?:throw|raise|panic)\b.*not[ _-]?implemented`, case-insensitive: a stub keyword ahead of that message. */
export function stubThrow(text: string): boolean {
	const end = keywordEnd(text, THROW_WORDS);
	if (end === undefined) return false;
	for (let i = end; i < text.length; i++) {
		if ((text.charCodeAt(i) | 0x20) !== 0x6e) continue; // n
		if (!wordAt(text, i, "not")) continue;
		let at = i + 3;
		const sep = text.charCodeAt(at);
		if (sep === 32 || sep === 95 || sep === 45) at += 1;
		if (wordAt(text, at, "implemented")) return true;
	}
	return false;
}

/** Skips that name their own call: a framework's modifier chain, its x-prefixed aliases, the Python markers and the Rust attribute. */
const SKIPPED_TEST_CALL =
	/\b(?:test|it|describe)(?:\.(?:concurrent|serial|failing|sequential))*\.(?:skip|only|todo|skipIf)(?:\(|\.)|\b(?:xit|xtest|xdescribe)\(|\bpytest\.(?:mark\.skip(?:if)?\b|skip\s*\()|@unittest\.skip|\bt\.Skip(?:Now|f)?\(|#\[ignore\b/;

/** `\b(?:test|it|describe)\b[^\n]*\{[^}]*\bskip\s*:\s*true\b`: `skip: true` inside a brace that no `}` closed. */
function skipTrueBlock(text: string): boolean {
	const end = keywordEnd(text, TEST_WORDS);
	if (end === undefined) return false;
	// `[^\n]*\{` takes any `{` after the keyword, so every later `{` reopens the window: a closed block does not end it.
	let inside = false;
	for (let i = end; i < text.length; i++) {
		const at = text.charCodeAt(i);
		if (at === 0x7b) {
			inside = true; // {
			continue;
		}
		if (at === 0x7d) {
			inside = false; // }
			continue;
		}
		if (!inside || at !== 0x73) continue; // s
		if (isWord(text.charCodeAt(i - 1)) || !text.startsWith("skip", i)) continue; // `askip:` has no `\b`
		let next = i + 4;
		while (isSpace(text.charCodeAt(next))) next += 1;
		if (text.charCodeAt(next) !== 0x3a) continue; // :
		next += 1;
		while (isSpace(text.charCodeAt(next))) next += 1;
		if (!text.startsWith("true", next)) continue;
		if (next + 4 >= text.length || !isWord(text.charCodeAt(next + 4))) return true;
	}
	return false;
}

/** `SKIPPED_TEST`: a test call that is skipped, made the only one or deferred, or whose options turn skipping on. */
export function skippedTest(text: string): boolean {
	return SKIPPED_TEST_CALL.test(text) || skipTrueBlock(text);
}
