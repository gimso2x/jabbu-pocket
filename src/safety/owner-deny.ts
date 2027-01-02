/**
 * 오너 명령 차단 목록(`hostTools.extraDenyCommands`)을 사람 없이 도는 실행에 넘길 글에서 찾는다. 걸리면 승인 카드로도 넘길 수 없다.
 * 명령을 금지하는 문장 안에 있어도 걸린다. 파일·git·네트워크는 읽지 않고, 목록이 비었으면 글도 읽지 않는다.
 */

import type { Logger } from "../log";
import { type CompiledCommandGlob, compileCommandGlob, matchCommandGlobInText } from "./command-glob";
import { INVISIBLE } from "./injection";
import { foldHeadRedirects } from "./redirect-fold";
import { braceSpelling, shellRead, shellSpelling } from "./shell-spelling";

/** Bytes of a brief that are read; a longer one is denied as `truncated`. */
export const OWNER_DENY_SCAN_BYTES = 65536;

/** One git global option's argument: a quoted word (it may hold a blank), else a word without a blank or a separator. */
const GIT_OPTION_ARG = "(?:\"[^\"`\\s]*\\s[^\"`\\n]*\"|'[^'`\\s]*\\s[^'`\\n]*'|[^\\s;&|`]+)";
/** git global options that may take their value as the next word (`-C <dir>`, `--git-dir <dir>`), past their `-`. */
const GIT_ARG_OPTION_NAME =
	"(?:[Cc]|-(?:git-dir|work-tree|namespace|super-prefix|config-env|attr-source|exec-path|shallow-file))";
/**
 * `git` and the global options before its subcommand (`git -C <dir> reset …`): one that takes the next word, or any
 * other word starting with `-` (`--literal-pathspecs`, `--exec-path=/x`), so an option missing from a list does not
 * hide the subcommand. The bare word never matches an option taking an argument, so every option run has one reading.
 */
const GIT_GLOBAL_OPTION_RUN = new RegExp(
	`\\bgit((?:\\s+(?:-${GIT_ARG_OPTION_NAME}\\s+${GIT_OPTION_ARG}|-(?!${GIT_ARG_OPTION_NAME}(?=\\s|$))[^\\s;&|\`]+))*)`,
	"gi",
);

/** `text` with the global options after every `git` blanked out, so `git -C <dir> reset --hard` reads as `git reset --hard`. */
function blankGitGlobalOptions(text: string): string {
	return text.replace(
		GIT_GLOBAL_OPTION_RUN,
		(match: string, options: string) => `${match.slice(0, 3)}${options.replace(/[^\n]/g, " ")}`,
	);
}

/** An HTML tag: `<`, a letter right after it (or after `/`), attributes. `cmd < a > b` and `Record<K, V>` are none. */
const HTML_TAG = /<(\/?)([a-z][\w-]*)(?:\s+[\w:-]+(?:=(?:"[^"]*"|'[^']*'|[^\s"'<>=]+))?)*\s*\/?>/gi;
/** Tags that mark up text inside a sentence. What stands on the two sides of any other (`<li>`, `<option>`) is not one command. */
const INLINE_TAG = /^(?:b|i|u|s|q|em|strong|code|kbd|samp|var|tt|mark|span|font|small|big|su[bp]|ins|del|wbr)$/;

/**
 * `text` without the tags of rendered HTML: a pair (`<b>reset</b>`) and `<wbr>`. A tag without its partner on the
 * line stays, because `rm -rf <dir>/` names a placeholder, not `rm -rf /`.
 */
function withoutTags(text: string): string {
	const open = new Map<string, number>();
	const paired = new Set<number>();
	let index = 0;
	for (const [, slash, tag = ""] of text.matchAll(HTML_TAG)) {
		const name = tag.toLowerCase();
		const from = open.get(name);
		if (name === "wbr") paired.add(index);
		else if (slash !== "/") open.set(name, index);
		else if (from !== undefined) {
			paired.add(from).add(index);
			open.delete(name);
		}
		index++;
	}
	index = 0;
	return text.replace(HTML_TAG, (written, _slash, tag: string) => {
		if (!paired.has(index++)) return written;
		return INLINE_TAG.test(tag.toLowerCase()) ? "" : ";";
	});
}
/** A backtick with text of one shell word on both sides: a code span that starts or ends inside the word. */
const WORD_BACKTICK = /(?<=[\w./~$-])`+(?=[\w./~$-])/g;

function withoutComments(text: string): string {
	let bare = "";
	let pos = 0;
	for (let open = text.indexOf("<!--"); open >= 0; open = text.indexOf("<!--", pos)) {
		const close = text.indexOf("-->", open + 4);
		if (close < 0) break;
		bare += text.slice(pos, open);
		pos = close + 3;
	}
	return bare + text.slice(pos);
}

/**
 * The line as markdown renders it: HTML comments gone, a backtick a blank, emphasis marks (`*`, and `_` at a word's
 * edge) gone — `` `git` reset `--hard` `` and `git **reset** --hard` read as the command they show. With the
 * backticks gone a list mark between code spans (`` `a`, `b` `` · `、`) is what keeps two commands apart, so it ends
 * a command like `;`. `joined` reads the words the rendered page shows in one piece: a code span or an HTML tag inside
 * a word (`` git re`set` --hard ``, `git <b>reset</b> --hard`) goes without leaving a blank.
 */
function markdownSpelling(text: string, joined = false): string {
	const bare = withoutComments(text);
	return (
		(joined ? withoutTags(bare).replace(WORD_BACKTICK, "") : bare)
			.replace(/`/g, " ")
			.replace(/[,，、·]/g, ";")
			// The `*` of `${x%/*}` is a pattern, not emphasis.
			.replace(/(?<!%\/)\*+|(?<!\w)_+|_+(?!\w)/g, "")
	);
}

/** Options before a git subcommand that take the next word as their value. */
const GIT_VALUE_OPTION =
	/^(?:-[Cc]|--(?:git-dir|work-tree|namespace|super-prefix|config-env|attr-source|exec-path|shallow-file))$/;

/** The shell word starting at `at`, quotes removed, and where it ends: at a blank or a separator outside quotes. */
function shellWord(text: string, at: number): { word: string; end: number } {
	let word = "";
	let quote = "";
	let index = at;
	for (; index < text.length; index++) {
		const ch = text.charAt(index);
		if (quote !== "") {
			if (ch === quote) quote = "";
			else word += ch;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (/[\s;&|`]/.test(ch)) break;
		else word += ch;
	}
	return { word, end: index };
}

/**
 * `text` with each git alias defined on its own command line (`git -c alias.h=reset h --hard`) replaced by what it
 * runs: the options and the alias word become its value (`git reset --hard`). Each `git` reads its options once; one
 * inside options already read is not read again.
 */
function expandGitAliases(text: string): string {
	let expanded = "";
	let pos = 0;
	let read = 0;
	for (const git of text.matchAll(/\bgit(?=[ \t])/gi)) {
		if (git.index < read) continue;
		const aliases = new Map<string, string>();
		let at = git.index + 3;
		for (;;) {
			while (/[ \t]/.test(text.charAt(at))) at++;
			const { word, end } = shellWord(text, at);
			read = end;
			if (word === "") break;
			if (!word.startsWith("-")) {
				const value = aliases.get(word.toLowerCase());
				if (value !== undefined) {
					expanded += `${text.slice(pos, git.index + 3)} ${value}`;
					pos = end;
				}
				break;
			}
			at = end;
			if (word !== "-c" && !GIT_VALUE_OPTION.test(word)) continue;
			while (/[ \t]/.test(text.charAt(at))) at++;
			const option = shellWord(text, at);
			at = option.end;
			// Alias names ignore case, like every git config variable name.
			const alias = word === "-c" ? /^alias\.([^=]+)=(.*)$/is.exec(option.word) : null;
			if (alias !== null) aliases.set((alias[1] as string).toLowerCase(), alias[2] as string);
		}
	}
	return expanded + text.slice(pos);
}

/**
 * Every spelling a deny glob is compared with: the line as written, as the shell reads its words, and with its git
 * aliases expanded, invisible characters dropped and markdown rendered before the shell reading; each also with its
 * brace lists written out, its head redirections folded and its git global options blanked; then each inline code span.
 */
function candidatesOf(line: string): Set<string> {
	const render = (text: string): string => {
		const visible = text.replace(INVISIBLE, "");
		return /[`*_<,，、·]/.test(line) ? markdownSpelling(visible) : visible;
	};
	const aliased = /alias\./i.test(line) ? expandGitAliases(line) : line;
	const braced = braceSpelling(aliased);
	const readings = [line, shellRead(line), shellRead(render(aliased))];
	if (braced !== aliased) readings.push(shellRead(braceSpelling(line)), shellRead(render(braced)));
	if (/<\/[a-z]|<wbr|\S`+\S/i.test(line))
		readings.push(shellRead(markdownSpelling(braced.replace(INVISIBLE, ""), true)));
	readings.push(...readings.map(foldHeadRedirects));
	for (const [, span = ""] of line.matchAll(/`([^`\n]+)`/g))
		readings.push(span, /['"\\]/.test(span) ? shellSpelling(span) : span);
	return new Set(readings.flatMap((text) => [text, blankGitGlobalOptions(text)]));
}

/** An opening or closing code fence line: its marker and info string. Backticks with another one after them (```` ```ls``` ````) are an inline code span. */
const FENCE = /^\s*(```+(?![^`]*`)|~~~+)\s*([^\s`]*)/;
/** Fence info strings of a shell block: its commands run in the shell the earlier lines left. */
const SHELL_FENCE = /^(?:|sh|bash|shell|zsh|console)$/i;
/** A line ending in a backslash (trailing blanks allowed) is continued on the next one, as in a shell script. */
const CONTINUED = /\\[ \t\r]*$/;
const MAX_QUOTED_LINES = 16;
const MAX_QUOTED_CHARS = 4096;

/** Line ranges `[first, last]` (`last > first`) where an unescaped `'` / `"` crosses lines outside non-shell fences. */
function quotedLineRuns(lines: readonly string[]): Array<[number, number]> {
	const runs: Array<[number, number]> = [];
	let fence: { marker: string; shell: boolean } | undefined;
	let quote: "'" | '"' | null = null;
	let first = -1;
	let chars = 0;
	for (let row = 0; row < lines.length; row++) {
		const line = lines[row] ?? "";
		const fenced = FENCE.exec(line);
		if (fence === undefined && fenced !== null) {
			fence = { marker: (fenced[1] ?? "").charAt(0), shell: SHELL_FENCE.test(fenced[2] ?? "") };
			quote = null;
			continue;
		}
		if (fence !== undefined && fenced !== null && fenced[1]?.charAt(0) === fence.marker && fenced[2] === "") {
			fence = undefined;
			quote = null;
			continue;
		}
		if (fence !== undefined && !fence.shell) continue;
		if (quote !== null) {
			chars += 1 + line.length;
			if (row - first + 1 > MAX_QUOTED_LINES || chars > MAX_QUOTED_CHARS) quote = null;
		}
		for (let i = 0; i < line.length; i++) {
			const ch = line.charAt(i);
			if (quote !== "'" && ch === "\\") {
				i++;
				continue;
			}
			if (quote !== null) {
				if (ch === quote) {
					if (row > first) runs.push([first, row]);
					quote = null;
				}
				continue;
			}
			if (ch === '"' || (ch === "'" && !/\w'\w/.test(line.slice(Math.max(0, i - 1), i + 2)))) {
				quote = ch;
				first = row;
				chars = line.length;
			}
		}
		if (quote !== null && chars > MAX_QUOTED_CHARS) quote = null;
	}
	return runs;
}

/** The first `OWNER_DENY_SCAN_BYTES` bytes of `text` (UTF-8), cut back to a whole character. */
function headBytes(text: string): { head: string; truncated: boolean } {
	const bytes = new TextEncoder().encode(text);
	if (bytes.length <= OWNER_DENY_SCAN_BYTES) return { head: text, truncated: false };
	let end = OWNER_DENY_SCAN_BYTES;
	while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
	return { head: new TextDecoder().decode(bytes.subarray(0, end)), truncated: true };
}

/**
 * The deny globs found in the first `OWNER_DENY_SCAN_BYTES` of `text`, `undefined` when none. Lines joined by a
 * trailing backslash or a quote that spans them are read joined too. What cannot be judged is denied: `invalid_glob`
 * for a glob that does not compile, `truncated` for a text past the cap.
 */
export function ownerDeniedIn(text: string, denyGlobs: readonly string[]): string[] | undefined {
	if (denyGlobs.length === 0) return undefined;
	const compiled = denyGlobs.map(compileCommandGlob);
	const globs = compiled.filter((glob): glob is CompiledCommandGlob => glob !== null);
	const denied = new Set<string>();
	const scan = (line: string): void => {
		const left = globs.filter((glob) => !denied.has(glob.pattern));
		if (left.length === 0) return;
		const candidates = [...candidatesOf(line)];
		for (const glob of left)
			if (candidates.some((candidate) => matchCommandGlobInText(glob, candidate) >= 0)) denied.add(glob.pattern);
	};
	const { head, truncated } = headBytes(text);
	// Every character chat clients, editors and browsers break a line at (CRLF is one break).
	const lines = head.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/);
	for (let first = 0; first < lines.length; ) {
		let last = first;
		while (last + 1 < lines.length && CONTINUED.test(lines[last] ?? "")) last++;
		const parts = lines.slice(first, last + 1);
		for (const line of parts) scan(line);
		if (last > first) {
			const words = parts.map((line, offset) => (first + offset < last ? line.replace(CONTINUED, "") : line));
			// Joined with a blank (a break between words) and without one (the shell's reading of a break inside a word).
			scan(words.join(" "));
			scan(words.join(""));
		}
		first = last + 1;
	}
	for (const [first, last] of quotedLineRuns(lines)) scan(lines.slice(first, last + 1).join(" "));
	if (compiled.includes(null)) denied.add("invalid_glob");
	if (truncated) denied.add("truncated");
	return denied.size === 0 ? undefined : [...denied];
}

/** Throws when `text`, about to go to an unattended run, names a command of the owner's deny list; no approval passes it. */
export function refuseOwnerDenied(
	deps: {
		originKey: string;
		log: Pick<Logger, "warn">;
		/** Config `hostTools.extraDenyCommands`, read at every call (live on reload). */
		extraDenyCommands?: () => readonly string[] | undefined;
	},
	text: string,
): void {
	const patterns = ownerDeniedIn(text, deps.extraDenyCommands?.() ?? []);
	if (patterns === undefined) return;
	deps.log.warn("dispatch_owner_deny_blocked", { origin: deps.originKey, patterns });
	throw new Error(
		`오너 명령 차단 목록(${patterns.join(", ")})에 걸려 실행할 수 없습니다(승인 카드로도 우회할 수 없습니다). 지시문에서 해당 명령을 빼고 다시 시도하세요`,
	);
}
