import { redact, redactThenClip } from "../redact";
import { namedAsDeleted } from "./declared";
import { guardCode } from "./guard-code";
import { type CodeState, codeStateAfter, skippedTest, stubThrow } from "./line-scan";
import { capRefusals } from "./refusal-cap";
import { batchedOr, failureLine, type GitResult, type GitRunner, revParseBatch } from "./verify";

/** One reason a lane's "done" claim is not accepted as evidence of finished work. */
export interface IntegrityRefusal {
	category:
		| "unfinished_work_marker"
		| "skipped_test"
		| "stub_implementation"
		| "coordination_file_change"
		| "guard_deletion_without_adversarial_regression"
		| "undeclared_feature_removal"
		| "lane_diff_unavailable";
	excerpt: string;
	remedy: string;
}

/** One line a verdict rests on: masked but never cut, unlike the refusal's `excerpt`. */
export interface IntegrityEvidence {
	category: IntegrityRefusal["category"];
	file: string;
	text: string;
}

export interface IntegrityInput {
	/** The lane's own done report (the claim summary). */
	summary: string;
	/** Unified diff of the lane's commits (`--unified=0`), or "" when it could not be collected. */
	diff: string;
	/** What the work was asked to do: the lane brief and the `doc/plans/*.md` files they name */
	/** (`planPathsIn` of `declared.ts`). An export named here was removed on purpose, like one named in the summary. */
	declared?: string;
	/** Whether old file line `oldLine` starts inside a block comment or a template (undefined = unknown: a leading `*` stays code). */
	oldBlockAt?: (oldPath: string, oldLine: number) => boolean | "template" | undefined;
}

/** Files whose added lines are judged: code only. Markdown/docs are not code and stay exempt; code under docs/ or examples/ is judged. */
export const CODE_EXT =
	/\.(?:ts|tsx|js|jsx|mjs|cjs|py|sh|bash|zsh|ps1|go|rs|rb|java|kt|kts|scala|groovy|php|c|h|cc|cpp|cxx|hpp|cs|swift|m|mm|dart|lua|pl|ex|exs|zig|vue|svelte|sql|json|toml|yaml|yml|css|scss|html)$/i;
/** JavaScript-family files: `#name` is a private member there (code) and backtick strings may span lines. */
export const JS_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs|vue|svelte)$/i;
const TEST_PATH =
	/(?:^|\/)(?:tests?|__tests__|specs?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]*\.py$|_test\.(?:go|py|rs)$/i;
/** File names a test runner picks up: moved off such a name, a test no longer runs. */
const RUN_TEST_PATH =
	/[._-](?:test|spec|cy)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]*\.py$|_test\.(?:go|py|rb)$|_spec\.rb$|(?:^|\/)tests\/[^/]*\.rs$/i;
/** `CODE_EXT` files that hold data or markup: a script renamed to one is not run. */
const DATA_EXT = /\.(?:json|toml|yaml|yml|css|scss|html)$/i;
/** Code names `CODE_EXT` does not judge: a file renamed to one still runs. */
const OTHER_CODE_EXT = /\.(?:mts|cts|hh|hxx|h\+\+|c\+\+|inl|ipp|pyi|pyx|pyw|cu|fish|ksh|astro|mdx)$/i;
/** Scripts a shebang can start under a name without extension (`deploy.sh` → `bin/deploy`). */
const SCRIPT_EXT = /\.(?:sh|bash|zsh|py|rb|pl|php|lua|js|mjs|cjs|ts)$/i;
const NO_EXT = /(?:^|\/)[^/.]+$/;
const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const LINKED_REASON = /(?:#\d+|https?:\/\/)/;
const UNFINISHED = /\b(?:TODO|FIXME|XXX|HACK|WIP|TBD)\b/i;
/** A stub is a throwing/panicking body, judged on the raw line (its message is a string), or a stub macro/call outside string literals. */
const STUB_CALL = /(?:\btodo\s*![([{]|unimplemented[!]|\bnot_?implemented\s*\()/i;
export const GUARD_WORD =
	/\b(?:throw|refuse|deny|reject|validate|sanitize|permission|allowlist|forbid|guard|assert)\b|권한|거부|검증|금지/i;
/** A line that declares or asserts in a test, so a negative word there names a case rather than a variable or comment. */
const TEST_DECLARATION =
	/\b(?:test|it|describe|specify)\s*(?:\.\w+)*\s*\(|\bexpect\s*\(|\bassert\w*|\bdef\s+test_|\bfn\s+\w+|\bfunc\s+Test|\bpytest\.raises|@Test\b/;
export const NEGATIVE_TEST = /\b(?:refuses?|rejects?|denies?|blocks?|invalid)|권한 없음|거부/i;
/** NEGATIVE_TEST for deleted source lines, minus the plural noun "blocks" (a list of text blocks, not a case). */
const SOURCE_NEGATIVE = /\b(?:refuses?|rejects?|denies?|invalid)|\bblock(?!s\b)|권한 없음|거부/i;
/** Files that hold CSS, where the word "block" is a layout keyword or a class name (`display: block`, `.blockquote`). */
const STYLE_EXT = /\.(?:css|scss|html|vue|svelte)$/i;
/** NEGATIVE_TEST for deleted lines of those files: the word "block" alone says nothing there. */
const STYLE_NEGATIVE = /\b(?:refuses?|rejects?|denies?|invalid)|권한 없음|거부/i;
/** "block" as script in one that also holds markup: called (`blocked.has(…)`), assigned, compared or combined, … */
const BLOCK_THEN_CODE = /\bblock(?!s\b)\w*(?:\??\.\w+){0,3}(?:\(|\s*(?:&&|\|\||[=!]==?|=\s)|\s+\?\s)/i;
/** … or right after an operator or keyword that takes a value (`!blocked`, `&& user.blocked`, `return blocked`). */
const CODE_THEN_BLOCK =
	/(?:!|&&|\|\||=>?\s|\?\s|\b(?:return|if|while|const|let|var)\b)\s*\(?(?:[\w$]{1,60}\??\.){0,4}block(?!s\b)/i;
/** … or passed to a call (`check(blocked)`; not a selector's `:is(div.block)` or `:not(.block)`), or in an assignment statement without blanks (`x=blocked;`). */
const BLOCK_PASSED =
	/(?<![:\w$-])[\w$]{1,60}\(\s*(?:[\w$]{1,60}\??\.){0,4}block(?!s\b)\w{0,60}\s*[),]|[\w$\])]=(?:[\w$]{1,60}\??\.){0,4}block(?!s\b)\w{0,60};|\bblock(?!s\b)\w{0,60}=[\w$!.]{1,60};/i;
const blocksInScript = (file: string, code: string): boolean =>
	!/\.s?css$/i.test(file) &&
	(BLOCK_THEN_CODE.test(code) ||
		CODE_THEN_BLOCK.test(code) ||
		BLOCK_PASSED.test(code) ||
		(/\bif\s*\(/.test(code) && SOURCE_NEGATIVE.test(code)));
/** A script file whose export declarations are public API; re-export lists and other languages are not judged. */
const EXPORT_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i;
const EXPORT_DECLARATION =
	/^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\b\s*\*?|class\b|abstract\s+class\b|const\b|let\b|var\b|interface\b|type\b|enum\b)\s*([A-Za-z_$][\w$]*)/;
/** `false &&` / `&& false` / `if (false)` / `if (0)` on comment- and string-free code; a comparison with false is no switch-off. */
const FEATURE_OFF = /\bif\s*\(\s*(?:false|0)\s*\)|(?<![=!]=\s*|[=!]==\s*)\bfalse\b\s*&&|&&\s*false\b(?!\s*[=!]=)/;

interface DiffLine {
	file: string;
	text: string;
	/** Hunk ordinal within the diff: a block comment opened in one hunk does not run into the next. */
	hunk: number;
	/** Removed lines only: the line's code with comments cut away, read in old-side order within the hunk. */
	code?: string;
	/** Removed lines only: the file's new path, so an edit in a renamed file pairs with its added line. */
	newFile?: string;
}

const OCTAL_ESCAPE_RUN = /(?:\\[0-3][0-7]{2})+/g;

/** Decodes git's C-style quoted path (`"b/src/\355\225\234.ts"`): octal byte runs are UTF-8, plus the usual escapes. */
export function unquoteGitPath(raw: string): string {
	let path = raw.replace(/\t.*$/, "").replace(/\r$/, "");
	if (!(path.length >= 2 && path.startsWith('"') && path.endsWith('"'))) return path;
	path = path.slice(1, -1).replace(OCTAL_ESCAPE_RUN, (run) => {
		const bytes = run
			.slice(1)
			.split("\\")
			.map((octal) => Number.parseInt(octal, 8));
		return new TextDecoder().decode(Uint8Array.from(bytes));
	});
	const simple: Record<string, string> = { t: "\t", n: "\n", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v" };
	return path.replace(/\\(["\\tnrabfv])/g, (_, ch: string) => simple[ch] ?? ch);
}

/**
 * Whether renaming `from` to `to` takes a code or test file out of what runs: it counts as deleting `from`. A data or
 * markup file has no name that runs, so only a suffix put after its own name (`ci.yml.disabled`) retires it.
 */
export function retiresFile(from: string, to: string): boolean {
	if (!CODE_EXT.test(from)) return false;
	if (DATA_EXT.test(from)) return !CODE_EXT.test(to) && baseName(to).startsWith(`${baseName(from)}.`);
	if (RUN_TEST_PATH.test(from) && !RUN_TEST_PATH.test(to)) return true;
	if (DATA_EXT.test(to)) return true;
	return !(CODE_EXT.test(to) || OTHER_CODE_EXT.test(to) || (NO_EXT.test(to) && SCRIPT_EXT.test(from)));
}

/**
 * Splits a unified diff into added/removed code lines, dropping non-code files. `--- ` is a file header only in a file's
 * header block (before its first `@@`, reset by `diff `) and with a `+++ ` after it; in a hunk it is a `-- ` line. A deleted
 * file's `+++` side is /dev/null, so its `---` path names the file.
 */
function parseDiff(
	diff: string,
	oldBlockAt: IntegrityInput["oldBlockAt"],
): { added: DiffLine[]; removed: DiffLine[]; deletedFiles: Set<string>; retired: Set<string> } {
	const added: DiffLine[] = [];
	const removed: DiffLine[] = [];
	const deletedFiles = new Set<string>();
	/** New names of renames that retire the old file: their added lines keep no guard. */
	const retired = new Set<string>();
	let renamedFrom = "";
	const lines = diff.split("\n");
	// Removed lines belong to the old path, added ones to the new: a rename to a non-code name keeps its removals judged.
	let oldFile = "";
	let newFile = "";
	let inHunk = false;
	let hunk = 0;
	// Comment/template state of the old side (context and removed lines); a hunk starts where `oldBlockAt` says, else in code.
	let old: CodeState = "code";
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] as string;
		if (line.startsWith("diff ")) {
			inHunk = false;
			continue;
		}
		if (!inHunk && line.startsWith("rename from ")) renamedFrom = unquoteGitPath(line.slice(12));
		if (!inHunk && line.startsWith("rename to ")) {
			const to = unquoteGitPath(line.slice(10));
			if (retiresFile(renamedFrom, to)) retired.add(to);
		}
		if (!inHunk && line.startsWith("--- ") && (lines[i + 1] as string | undefined)?.startsWith("+++ ")) {
			// `a/`/`b/` prefixes are dropped after unquoting git's C-style quoting.
			const oldPath = unquoteGitPath(line.slice(4)).replace(/^[ab]\//, "");
			const newPath = unquoteGitPath((lines[i + 1] as string).slice(4)).replace(/^[ab]\//, "");
			oldFile = oldPath === "/dev/null" ? newPath : oldPath;
			newFile = newPath === "/dev/null" ? oldPath : newPath;
			if (newPath === "/dev/null") deletedFiles.add(oldPath);
			i += 1;
			continue;
		}
		if (line.startsWith("@@")) {
			inHunk = true;
			hunk += 1;
			const start = oldBlockAt?.(oldFile, Number(/^@@ -(\d+)/.exec(line)?.[1])) ?? false;
			old = start === true ? "block" : start || "code";
			continue;
		}
		if (line.startsWith("+")) {
			if (CODE_EXT.test(newFile)) added.push({ file: newFile, text: line.slice(1), hunk });
		} else if (line.startsWith("-")) {
			if (CODE_EXT.test(oldFile)) {
				const text = line.slice(1);
				const scan = scanLine(text, old, JS_EXT.test(oldFile));
				// A leading `*` outside a seen block comment may be a continued multiplication, so it stays code.
				const code = old !== "block" && /^\s*\*/.test(text) ? text : scan.code;
				old = scan.next;
				removed.push({ file: oldFile, text, hunk, code, newFile });
			}
		} else if (line.startsWith(" ") && inHunk) {
			old = scanLine(line.slice(1), old, JS_EXT.test(oldFile)).next;
		}
	}
	return { added, removed, deletedFiles, retired };
}

const isBlank = (ch: string | undefined): boolean => ch === undefined || /\s/.test(ch);

/**
 * The trailing comment on a code line, or undefined when it has none. String literals are skipped, so a "TODO" in quotes
 * is not a marker; `#`, `--`, `;;` need whitespace before them and `%`/`*` only open at line start (modulo stays code).
 * In a JavaScript-family file (`js`) a `#` before a name is a private member (`#validate(`), so it is code.
 */
function commentText(text: string, js: boolean): string | undefined {
	const noCloser = new Set<string>();
	let leading = true;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i] as string;
		if (ch === '"' || ch === "'" || ch === "`") {
			if (!noCloser.has(ch)) {
				let end = -1;
				for (let j = i + 1; j < text.length; j++) {
					if (text[j] === "\\") j += 1;
					else if (text[j] === ch) {
						end = j;
						break;
					}
				}
				if (end >= 0) {
					i = end;
					leading = false;
					continue;
				}
				noCloser.add(ch);
			}
		}
		const next = text[i + 1];
		if ((ch === "/" && (next === "/" || next === "*")) || text.startsWith("<!--", i)) return text.slice(i);
		const spaced = isBlank(text[i - 1]);
		if (ch === "#" && spaced && next !== "[" && next !== "!" && !(js && /[A-Za-z_$]/.test(next ?? "")))
			return text.slice(i);
		if (ch === "-" && next === "-" && spaced && isBlank(text[i + 2])) return text.slice(i);
		if (ch === ";" && next === ";" && spaced) return text.slice(i);
		if (leading && (ch === "%" || ch === "*")) return text.slice(i);
		if (!isBlank(ch)) leading = false;
	}
	return undefined;
}

/** Whether the line carries an unfinished-work marker, and its comment-free code; `inBlock`: a slash-star comment is open; `js`: JavaScript-family file. */
function isUnfinishedMarker(
	text: string,
	inBlock: boolean,
	js: boolean,
): { marker: boolean; inBlock: boolean; code: string } {
	let rest = text;
	let marker = false;
	if (inBlock) {
		const close = text.indexOf("*/");
		if (close < 0) return { marker: UNFINISHED.test(text), inBlock: true, code: "" };
		marker = UNFINISHED.test(text.slice(0, close));
		rest = text.slice(close + 2);
	}
	// Closed slash-star comments in the middle of the line are cut too, so code after them is still seen.
	let code = "";
	for (;;) {
		const trailing = commentText(rest, js);
		if (trailing === undefined) return { marker, inBlock: false, code: code + rest };
		code += rest.slice(0, -trailing.length);
		const close = trailing.startsWith("/*") ? trailing.indexOf("*/", 2) : -1;
		if (close < 0) {
			marker ||= UNFINISHED.test(trailing);
			return { marker, inBlock: trailing.startsWith("/*"), code };
		}
		marker ||= UNFINISHED.test(trailing.slice(0, close));
		rest = trailing.slice(close + 2);
	}
}

/** `isUnfinishedMarker` of a line that starts in `state`, and the state the next line starts in. */
function scanLine(text: string, state: CodeState, js: boolean): { marker: boolean; code: string; next: CodeState } {
	const { marker, code, inBlock } = isUnfinishedMarker(text, state === "block", js);
	const next = js ? codeStateAfter(text, state, true) : inBlock ? "block" : "code";
	// Where a template ends mid-line, a comment opener before its backtick is text and hides no code after it.
	const end = state === "template" ? (/^(?:\\.|[^`\\])*`/.exec(text)?.[0].length ?? 0) : 0;
	if (end === 0) return { marker, code, next };
	const rest = isUnfinishedMarker(text.slice(end), false, js);
	return { marker: marker || rest.marker, code: text.slice(0, end) + rest.code, next };
}

/** Blanks string literals so words inside quotes are not read as code. */
function withoutStrings(text: string): string {
	return text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');
}

/** `file: line` as a card shows it: masked, then cut to 120 characters. */
export const evidenceExcerpt = (file: string, text: string): string => `${file}: ${redactThenClip(text.trim(), 120)}`;

function refusal(
	category: IntegrityRefusal["category"],
	file: string,
	text: string,
	remedy?: string,
): IntegrityRefusal {
	const remedies: Record<IntegrityRefusal["category"], string> = {
		unfinished_work_marker: "남긴 TODO/FIXME를 실제로 끝내거나, 왜 남기는지 이슈 번호(#123)를 같은 줄에 적으세요.",
		skipped_test: "건너뛴/단독 실행 테스트를 원복하거나, 건너뛰는 이유를 이슈 번호로 같은 줄에 적으세요.",
		stub_implementation: "스텁 본문을 구현하거나, 이번 범위가 아니면 해당 코드를 되돌리세요.",
		guard_deletion_without_adversarial_regression:
			"삭제한 가드/부정 테스트를 복원하거나, 같은 동작을 증명하는 부정 케이스 테스트를 추가하세요.",
		undeclared_feature_removal:
			"지운 export/꺼 둔 기능을 되살리거나, 의도한 삭제면 완료 보고나 스펙(doc/plans)에 그 이름을 적으세요(꺼 둔 줄은 같은 줄에 이슈 번호).",
		coordination_file_change: "작업 조정 파일의 변경은 완료 주장에 포함되지 않습니다. 레인/작업 커밋에서 되돌리세요.",
		lane_diff_unavailable:
			"레인의 변경을 읽지 못했습니다. 적힌 이유(base 브랜치, git 저장소·설정 상태)를 해결하고 다시 완료를 알리세요.",
	};
	return { category, excerpt: evidenceExcerpt(file, text), remedy: remedy ?? remedies[category] };
}

/** The refusals of `judgeLaneCompletion`, as the card lists them. */
export const classifyLaneCompletion = (input: IntegrityInput): IntegrityRefusal[] =>
	judgeLaneCompletion(input).refusals;

/**
 * Pure judge of a lane's completion claim: refuses added TODO/FIXME markers, skipped tests, stub bodies, guard deletions
 * without an adversarial test, and verification words with no command behind them. It runs nothing and proves nothing —
 * git proved the commit; this only rejects claims whose own text/diff contradicts "done".
 * `refusals` is the capped card list, with one line for all deleted guards and one for all removed features;
 * `evidence` is every line behind it, uncapped: what an approval is compared by.
 */
export function judgeLaneCompletion(input: IntegrityInput): {
	refusals: IntegrityRefusal[];
	evidence: IntegrityEvidence[];
} {
	const refusals: IntegrityRefusal[] = [];
	const evidence: IntegrityEvidence[] = [];
	const prove = (category: IntegrityRefusal["category"], line: DiffLine): void => {
		evidence.push({ category, file: line.file, text: redact(line.text.trim()) });
	};
	const refuse = (category: IntegrityRefusal["category"], line: DiffLine): void => {
		refusals.push(refusal(category, line.file, line.text));
		prove(category, line);
	};
	const { added, removed, deletedFiles, retired } = parseDiff(input.diff, input.oldBlockAt);

	let blockKey = "";
	let state: CodeState = "code";
	/** Added lines in a block comment or multi-line backtick string are text: pasting a deleted guard there is no move or edit (qa-x #72). */
	const inText = new Set<DiffLine>();
	/** An added test line whose code (comments cut away) declares or asserts a negative case. */
	let hasAdversarialTest = false;
	/** The added lines that switch a feature off by a constant condition. */
	const featureOff: DiffLine[] = [];
	for (const line of added) {
		const key = `${line.file}\0${line.hunk}`;
		if (key !== blockKey) {
			blockKey = key;
			state = "code";
		}
		if (state !== "code" || retired.has(line.file)) inText.add(line);
		const scan = scanLine(line.text, state, JS_EXT.test(line.file));
		state = scan.next;
		const kept = !retired.has(line.file) && TEST_PATH.test(line.file);
		if (kept && NEGATIVE_TEST.test(scan.code) && TEST_DECLARATION.test(scan.code)) hasAdversarialTest = true;
		// An issue link is a reason for a marker or a skip; a stub body has no such remedy.
		if (!LINKED_REASON.test(line.text)) {
			if (scan.marker) refuse("unfinished_work_marker", line);
			if (skippedTest(line.text)) refuse("skipped_test", line);
		}
		if (stubThrow(line.text) || STUB_CALL.test(withoutStrings(line.text))) refuse("stub_implementation", line);
		if (!TEST_PATH.test(line.file) && !LINKED_REASON.test(line.text) && FEATURE_OFF.test(withoutStrings(scan.code)))
			featureOff.push(line);
	}

	const addedCode = new Set(added.filter((line) => !inText.has(line)).map((line) => line.text.trim()));
	const deletedGuards = removed.filter((line) => {
		// Words in a log or message string are no guard; a test's name is its string, so test files keep it.
		const test = TEST_PATH.test(line.file);
		const code = test ? (line.code ?? line.text) : withoutStrings(line.code ?? line.text);
		if (GUARD_WORD.test(code)) return true;
		if (STYLE_EXT.test(line.file)) return STYLE_NEGATIVE.test(code) || blocksInScript(line.file, code);
		return (test ? NEGATIVE_TEST : SOURCE_NEGATIVE).test(code);
	});
	// A guard moved as it was (re-added as code anywhere) or edited in place (same file and hunk; a renamed file's new
	// path) only in a plain string or trailing comment is kept: each added line answers for one deleted guard at most
	// (qa-l #83, qa-x #73). Buckets are keyed by file, hunk and guard code and read by a cursor, never by shifting.
	const editable = new Map<string, { lines: DiffLine[]; next: number }>();
	for (const line of added) {
		if (inText.has(line)) continue;
		const key = `${line.file}\0${line.hunk}\0${guardCode(line.text)}`;
		const bucket = editable.get(key);
		if (bucket === undefined) editable.set(key, { lines: [line], next: 0 });
		else bucket.lines.push(line);
	}
	const stillGone = deletedGuards.filter((line) => {
		if (addedCode.has(line.text.trim())) return false;
		const bucket = editable.get(`${line.newFile ?? line.file}\0${line.hunk}\0${guardCode(line.text)}`);
		if (bucket === undefined || bucket.next >= bucket.lines.length) return true;
		bucket.next += 1;
		return false;
	});
	const listOnce = (category: IntegrityRefusal["category"], lines: readonly DiffLine[]): void => {
		const [first] = lines;
		if (first === undefined) return;
		refusals.push(refusal(category, first.file, first.text));
		for (const line of lines) prove(category, line);
	};
	if (!hasAdversarialTest) listOnce("guard_deletion_without_adversarial_regression", stillGone);

	const summary = input.summary.trim();
	const declared = `${summary}\n${input.declared ?? ""}`;
	const addedExports = new Set<string>();
	for (const text of addedCode) {
		const name = EXPORT_DECLARATION.exec(text)?.[1];
		if (name !== undefined) addedExports.add(name);
	}
	const removedExports = removed.filter((line) => {
		if (!EXPORT_EXT.test(line.file) || TEST_PATH.test(line.file)) return false;
		const name = EXPORT_DECLARATION.exec(line.text)?.[1];
		if (name === undefined || (deletedFiles.has(line.file) && namedAsDeleted(declared, line.file))) return false;
		const named = new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`);
		return !addedExports.has(name) && !named.test(declared);
	});
	listOnce("undeclared_feature_removal", [...removedExports, ...featureOff]);

	return { refusals: capRefusals(refusals), evidence };
}

/** Where a lane's diff starts: the commit it started (or was reopened) at, and the branch it lands on. */
export interface LaneDiffRange {
	baseSha?: string;
	baseBranch?: string;
}

/** The base, the repository or the diff could not be read: the lane's changes cannot be judged, so the check fails closed. */
export class LaneDiffUnavailable extends Error {}

/** The refusal an unreadable base becomes (the owner can still approve the claim from its card). */
export function laneDiffUnavailableRefusal(error: LaneDiffUnavailable): IntegrityRefusal {
	return refusal("lane_diff_unavailable", "base", error.message);
}

/** The refusal for code files whose diff was too large to read (the rest of the diff is still judged). */
export function laneDiffUnreadRefusal(unread: readonly string[]): IntegrityRefusal {
	const shown = unread.slice(0, 3).join(", ");
	return refusal(
		"lane_diff_unavailable",
		`읽지 못한 파일 ${unread.length}개`,
		`${shown}${unread.length > 3 ? "…" : ""}`,
		"파일을 나눠 커밋하거나, 생성물이면 커밋에서 빼세요.",
	);
}

/** `origin/<baseBranch>`'s commit as git answers: exit 1 when there is no such tracking ref. */
export const originTip = (git: GitRunner, repo: string, baseBranch: string): Promise<GitResult> =>
	git(["-C", repo, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${baseBranch}^{commit}`]);

/**
 * The merge-base of `tip` with the base tips `local` and `origin` (when tracked), whichever is further along. Lanes land
 * by PR, so the local base lags; where neither merge-base contains the other (the lane holds unpushed local commits and
 * merged `origin`) it is `origin`'s, what a pull request into it carries — `git merge-base <tip> <local> <origin>`
 * would pick either. A git failure is answered as git gave it.
 */
async function forkPointOfTips(
	git: GitRunner,
	repo: string,
	tip: string,
	local: string,
	origin: string | undefined,
): Promise<GitResult> {
	const near = await git(["-C", repo, "merge-base", local, tip]);
	if (origin === undefined || near.code !== 0) return near;
	const far = await git(["-C", repo, "merge-base", origin, tip]);
	if (far.code !== 0 || far.stdout.trim() === near.stdout.trim()) return far;
	const older = await git(["-C", repo, "merge-base", "--is-ancestor", far.stdout.trim(), near.stdout.trim()]);
	if (older.code === 0) return near;
	return older.code === 1 ? far : older;
}

/** Where `tip` forked from `baseBranch`, local or `origin` (`forkPointOfTips`): what a lane's changes are read from. */
export async function forkPoint(git: GitRunner, repo: string, baseBranch: string, tip: string): Promise<GitResult> {
	const origin = await originTip(git, repo, baseBranch);
	if (origin.code !== 0 && origin.code !== 1) return origin;
	const originSha = origin.code === 0 ? origin.stdout.trim() : undefined;
	return forkPointOfTips(git, repo, tip, `refs/heads/${baseBranch}`, originSha);
}

/**
 * The work tree root and where the lane's own commits start (`<from>` of `from..sha`): the merge-base of `sha` and the
 * base tip — local or `origin`, see `forkPointOfTips` — so a rebase onto a moved base is not answered for; a newer `baseSha` still in history
 * wins. `from` is `undefined` only when the lane records no base at all. A repository, a base tip or a merge-base that
 * cannot be read throws `LaneDiffUnavailable`.
 */
export async function laneRange(
	laneCwd: string,
	range: LaneDiffRange,
	sha: string,
	git: GitRunner,
): Promise<{ root: string; from: string | undefined }> {
	const { baseBranch } = range;
	const tipRev = `refs/heads/${baseBranch}^{commit}`;
	const originRef = `refs/remotes/origin/${baseBranch}`;
	// With a base branch, the top level and both base tips in one call when the local tip resolves (`origin`'s may be
	// missing); else one at a time.
	const batch = baseBranch === undefined ? undefined : await revParseBatch(git, laneCwd, [tipRev], true, originRef);
	let root = batch?.top;
	if (root === undefined) {
		const top = await git(["-C", laneCwd, "rev-parse", "--show-toplevel"]);
		root = top.stdout.trim();
		if (top.code !== 0 || root === "")
			throw new LaneDiffUnavailable(`레인 저장소를 읽지 못했습니다: ${failureLine(top)}`);
	}
	let from = range.baseSha;
	if (baseBranch !== undefined) {
		const tip = await batchedOr(batch, tipRev, git, ["-C", root, "rev-parse", "--verify", "--quiet", tipRev]);
		const tipSha = tip.stdout.trim();
		if (tip.code !== 0 || tipSha === "")
			throw new LaneDiffUnavailable(`base 브랜치 ${baseBranch}의 tip을 읽지 못했습니다`);
		// A lane lands by PR: the local base lags `origin`, and one that merged origin's tip must not answer for it.
		const origin =
			batch !== undefined && !batch.ids.has(originRef)
				? { code: 1, stdout: "", stderr: "" }
				: await batchedOr(batch, originRef, git, ["-C", root, "rev-parse", "--verify", "--quiet", originRef]);
		const originSha = origin.code === 0 ? origin.stdout.trim() : undefined;
		const base = await forkPointOfTips(git, root, sha, tipSha, originSha);
		const mergeBase = base.stdout.trim();
		// No common history with the claim commit: the range cannot be read, like any other unreadable range.
		if (base.code !== 0 || mergeBase === "")
			throw new LaneDiffUnavailable(`base 브랜치 ${baseBranch}와의 공통 조상을 찾지 못했습니다`);
		from = mergeBase;
		const { baseSha } = range;
		if (baseSha !== undefined && baseSha !== mergeBase) {
			const newer = await git(["-C", root, "merge-base", "--is-ancestor", mergeBase, baseSha]);
			const inHistory = await git(["-C", root, "merge-base", "--is-ancestor", baseSha, sha]);
			if (newer.code === 0 && inHistory.code === 0) from = baseSha;
		}
	}
	return { root, from };
}
