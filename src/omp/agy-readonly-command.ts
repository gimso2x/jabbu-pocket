/**
 * Allowlist check for a shell command a half-finished turn already ran: true only when every pipeline or `&&` segment
 * is a known read-only command. Anything the scanner cannot read for certain (expansion, substitution, grouping,
 * redirection into a file, unbalanced quotes) is false.
 */

interface Word {
	value: string;
	/** Carries an unquoted glob character, so the shell may rewrite it into another word. */
	glob: boolean;
}

/** Splits `command` into the argument lists of its segments, or undefined when it is not plainly readable. */
function parseSegments(command: string): Word[][] | undefined {
	// Newlines separate commands; other control characters have no business in a command we vouch for.
	if (/[^\P{Cc}\t]/u.test(command)) return undefined;
	const segments: Word[][] = [];
	let words: Word[] = [];
	let word: Word | undefined;
	const grow = (text: string, glob = false): void => {
		word ??= { value: "", glob: false };
		word.value += text;
		word.glob ||= glob;
	};
	const endWord = (): void => {
		if (word !== undefined) words.push(word);
		word = undefined;
	};
	// The only redirections that write no file.
	const harmlessRedirect = /(?:&1|>?[ \t]*\/dev\/null)(?=$|[ \t|&])/y;
	let i = 0;
	while (i < command.length) {
		const ch = command.charAt(i);
		i += 1;
		if (ch === " " || ch === "\t") {
			endWord();
		} else if (ch === "'") {
			const end = command.indexOf("'", i);
			if (end < 0) return undefined;
			grow(command.slice(i, end));
			i = end + 1;
		} else if (ch === '"') {
			grow("");
			for (;;) {
				if (i >= command.length) return undefined;
				const inner = command.charAt(i);
				i += 1;
				if (inner === '"') break;
				if (inner === "`") return undefined;
				if (inner === "$" && /[\w({[*@#?$!-]/.test(command.charAt(i))) return undefined;
				if (inner === "\\" && /["\\$`]/.test(command.charAt(i))) {
					grow(command.charAt(i));
					i += 1;
				} else grow(inner);
			}
		} else if (ch === "\\") {
			if (i >= command.length) return undefined;
			grow(command.charAt(i));
			i += 1;
		} else if (ch === "|" || ch === "&") {
			const doubled = command.charAt(i) === ch;
			if (ch === "&" && command.charAt(i) === ">") {
				endWord();
				harmlessRedirect.lastIndex = i + 1;
				if (!harmlessRedirect.test(command) || command.charAt(i + 1) === "&") return undefined;
				i = harmlessRedirect.lastIndex;
				continue;
			}
			// A lone `&` backgrounds, `||` runs on failure and `|&` is left out: only `|` and `&&` join segments.
			if ((ch === "&") !== doubled || (ch === "|" && command.charAt(i) === "&")) return undefined;
			if (doubled) i += 1;
			endWord();
			if (words.length === 0) return undefined;
			segments.push(words);
			words = [];
		} else if (ch === ">") {
			// A bare 1 or 2 right before `>` is the descriptor, not an argument.
			if (word?.value === "1" || word?.value === "2") word = undefined;
			endWord();
			harmlessRedirect.lastIndex = i;
			if (!harmlessRedirect.test(command)) return undefined;
			i = harmlessRedirect.lastIndex;
		} else if ("$`<(){};".includes(ch) || (ch === "#" && word === undefined)) {
			return undefined;
		} else {
			grow(ch, ch === "*" || ch === "?" || ch === "[");
		}
	}
	endWord();
	if (words.length === 0) return undefined;
	segments.push(words);
	return segments;
}

/** None of these has an option that writes a file or runs a program. */
const anyArgs = (): boolean => true;

/** Each runs a program of the caller's choosing. */
const RG_UNSAFE = /^--(?:pre|hostname-bin)/;
const FIND_ACTIONS = /^-(?:delete|exec|execdir|ok|okdir|fls|fprint.*)$/;
/** Flags that neither write a file nor run a program; long ones exact, since GNU accepts any unique abbreviation. */
const SORT_OPTION =
	/^(?:-[bdfghiMnRrVcCsuz]*(?:[kt].*)?|--(?:reverse|numeric-sort|human-numeric-sort|version-sort|unique|ignore-case))$/;
const GIT_SUBCOMMANDS = new Set(["status", "log", "diff", "show", "rev-parse", "ls-files", "blame", "grep"]);
const GIT_UNSAFE_OPTIONS = ["output", "ext-diff", "textconv", "open-files-in-pager", "exec-path"];

function readOnlyGit(args: readonly string[]): boolean {
	const [subcommand, ...rest] = args[0] === "--no-pager" ? args.slice(1) : args;
	if (subcommand === undefined || !GIT_SUBCOMMANDS.has(subcommand)) return false;
	for (const arg of rest) {
		// Not the end of the check: after an option that takes a value, git reads `--` as that value.
		if (arg === "--") continue;
		if (arg.startsWith("--")) {
			// git takes abbreviated long options, so any prefix of an unsafe name counts.
			const name = arg.slice(2).split("=", 1)[0] ?? "";
			if (GIT_UNSAFE_OPTIONS.some((unsafe) => unsafe.startsWith(name))) return false;
		} else if (subcommand === "grep" && /^-[^-]*O/.test(arg)) return false;
	}
	return true;
}

const READ_ONLY_COMMANDS: ReadonlyMap<string, (args: readonly string[]) => boolean> = new Map([
	["cat", anyArgs],
	["du", anyArgs],
	["echo", anyArgs],
	["grep", anyArgs],
	["head", anyArgs],
	["ls", anyArgs],
	["pwd", anyArgs],
	["stat", anyArgs],
	["tail", anyArgs],
	["wc", anyArgs],
	["find", (args: readonly string[]) => !args.some((arg) => FIND_ACTIONS.test(arg))],
	["rg", (args: readonly string[]) => !args.some((arg) => RG_UNSAFE.test(arg))],
	["sort", (args: readonly string[]) => args.every((arg) => !arg.startsWith("-") || SORT_OPTION.test(arg))],
	["git", readOnlyGit],
]);

export function isReadOnlyCommand(command: string): boolean {
	const segments = parseSegments(command);
	if (segments === undefined) return false;
	return segments.every(([name, ...args]) => {
		const check = name === undefined ? undefined : READ_ONLY_COMMANDS.get(name.value);
		if (check === undefined) return false;
		// A word that starts with a glob may become an option: a file can be named `-delete`.
		if (check !== anyArgs && args.some((arg) => arg.glob && /^[-*?[]/.test(arg.value))) return false;
		return check(args.map((arg) => arg.value));
	});
}
