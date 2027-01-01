/**
 * `find` rules for `handoff-risk.ts`: a `find` that walks an absolute root and deletes what it finds hides the delete
 * behind `-delete`, or behind `-exec`/`-execdir`/`-ok`/`-okdir` where the `rm`/`shred` target is `{}` and the verb
 * rules (which read an absolute word) cannot see it. `inHome` is where the line starts (`botHomeStates`), so a `.`
 * or `*` root counts only inside the bot home. Limits: a root the shell reaches through the line's own `cd` is not
 * read (the line's start is), and a delete the nested command only reaches through a shell (`-exec sh -c '…'`) is
 * the verb rules' own finding.
 */

import { BOT_HOME_NAME } from "./bot-home";

export interface FindHit {
	rule: string;
	start: number;
	end: number;
}

export const FIND_HIGH_RISK_RULES = ["find_tree_delete"] as const;

/**
 * The `find` word and its arguments up to the end of its command (an escaped or quoted `\;` ends an `-exec` action,
 * not the `find` command), read for at most {@link ARGS_CHARS} tokens/characters using disjoint branches so scanning
 * stays linear.
 */
const ARGS_CHARS = 1024;
const FIND_ARGS = new RegExp(
	`\\bfind\\s+((?:\\\\;|\\\\(?!;)|';'|'(?!;')|";"|"(?!;")|[^;&|\`\\n\\\\'"]){0,${ARGS_CHARS}})`,
	"gi",
);
/** The options that run a command on each path found. */
const EXEC_OPTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
/** A root the delete reaches whole (`rm`'s own absolute test: `/`, `~`, `$HOME`, `$JABBU_HOME`, `${HOME…}`, and below them). */
const ABSOLUTE_ROOT = /^(?:\\?["'])?(?:\/|~\/?|\$(?:JABBU_)?HOME(?!\w)\/?|\$\{(?:JABBU_)?HOME(?!\w)[^}]*\})/;
/** A root word that is a whole tree: `/`, `~`, `$HOME`, `${HOME…}`, the bot home and below it. */
const TREE_ROOT = new RegExp(
	`^(?:\\\\?["'])?(?:/|~/?|\\$HOME(?!\\w)/?|\\$\\{HOME(?!\\w)[^}]*\\}|(?:~/?|\\$HOME/?)?(?:${BOT_HOME_NAME}|\\$JABBU_HOME(?!\\w)|\\$\\{JABBU_HOME(?!\\w)[^}]*\\})(?:/.*)?)(?:["']?)$`,
);
/** A root word that is the tree here: `.`, `..`, `*` or `./*`, which is the bot home's own tree only inside it. */
const HERE_ROOT = /^(?:\\?["'])?(?:\.{1,2}\/?|\*|\.\/\*)(?:["']?)$/;
/** `rm`'s recursive and force flags, GNU's unique long-option prefixes included (`--recurs`, `--forc`, `--r`). */
const RECURSIVE = /^(?:--r[\w-]*|-[a-zA-Z]*[rR][a-zA-Z]*)$/;
const FORCE = /^(?:--f[\w-]*|-[a-zA-Z]*f[a-zA-Z]*)$/;

const ENV_ASSIGNMENT = /^[A-Za-z_]\w*=/;

interface FindToken {
	word: string;
	raw: string;
	start: number;
	end: number;
}

/** Quote-aware tokenizer that keeps `'MSG=a b'` / `'rm -rf'` intact and decodes `\;` outside single quotes. */
function tokenizeFindArgs(args: string, baseOffset: number): FindToken[] {
	const tokens: FindToken[] = [];
	let i = 0;
	while (i < args.length) {
		while (i < args.length && /\s/.test(args.charAt(i))) i++;
		if (i >= args.length) break;
		const start = i;
		let word = "";
		let quote = "";
		while (i < args.length) {
			const ch = args.charAt(i);
			if (quote !== "") {
				if (ch === quote) quote = "";
				else if (quote === '"' && ch === "\\" && i + 1 < args.length) {
					word += args.charAt(i + 1);
					i++;
				} else word += ch;
			} else if (ch === "'" || ch === '"') {
				quote = ch;
			} else if (ch === "\\" && i + 1 < args.length) {
				word += args.charAt(i + 1);
				i++;
			} else if (/\s/.test(ch)) {
				break;
			} else {
				word += ch;
			}
			i++;
		}
		tokens.push({ word, raw: args.slice(start, i), start: baseOffset + start, end: baseOffset + i });
	}
	return tokens;
}

const isActionTerminator = (tok: FindToken): boolean =>
	tok.raw === "\\;" || tok.raw === "';'" || tok.raw === '";"' || tok.word === ";" || tok.word === "+";

const baseName = (path: string): string => (path.split("/").at(-1) ?? path).toLowerCase();

function shortFlagTakesValue(flag: string, valued: string): boolean {
	if (!flag.startsWith("-") || flag.startsWith("--") || flag.length < 2) return false;
	for (let k = 1; k < flag.length; k++) {
		if (valued.includes(flag.charAt(k))) return k === flag.length - 1;
	}
	return false;
}

/** Skips flags (including value-taking short/long options) and returns the index of the first non-option token. */
function skipWrapperFlags(
	tokens: readonly FindToken[],
	from: number,
	shortValued: string,
	longValued: ReadonlySet<string>,
): number {
	let i = from;
	while (i < tokens.length) {
		const word = tokens[i]?.word ?? "";
		if (word === "--") return i + 1;
		if (!word.startsWith("-") || word === "-") break;
		if (word.startsWith("--")) {
			const takesNext = !word.includes("=") && longValued.has(word);
			i += takesNext ? 2 : 1;
		} else {
			i += shortFlagTakesValue(word, shortValued) ? 2 : 1;
		}
	}
	return i;
}

const SUDO_LONG_VALUED = new Set(["--user", "--group", "--close-from", "--host", "--prompt", "--role", "--type"]);
const ENV_LONG_VALUED = new Set(["--unset", "--chdir"]);
const TIMEOUT_LONG_VALUED = new Set(["--kill-after", "--signal"]);
const NICE_LONG_VALUED = new Set(["--adjustment"]);
const FLOCK_LONG_VALUED = new Set(["--timeout", "--conflict-exit-code"]);
const XARGS_LONG_VALUED = new Set([
	"--replace",
	"--max-lines",
	"--max-args",
	"--max-procs",
	"--delimiter",
	"--eof",
	"--max-chars",
]);

/**
 * Unwraps leading `VAR=val` assignments and wrapper commands (`sudo`, `doas`, `env` incl. `-S`, `timeout`, `nice`,
 * `flock`, `exec`, `command`, `nohup`, `time`, `xargs`), returning the launched command tokens `[verb, ...args]`.
 */
function unwrapAction(action: readonly FindToken[]): FindToken[] {
	const queue = [...action];
	let idx = 0;
	for (let step = 0; step < 32 && idx < queue.length; step++) {
		const tok = queue[idx];
		if (tok === undefined) break;
		if (ENV_ASSIGNMENT.test(tok.word)) {
			idx += 1;
			continue;
		}
		const name = baseName(tok.word);
		if (name === "sudo" || name === "doas") {
			idx = skipWrapperFlags(queue, idx + 1, "ugChprtTU", SUDO_LONG_VALUED);
		} else if (name === "env") {
			let i = idx + 1;
			let splitArg: string | undefined;
			while (i < queue.length) {
				const word = queue[i]?.word ?? "";
				if (word === "--") {
					i += 1;
					break;
				}
				// A lone `-` is env's short form of `-i`, not the command.
				if (word === "-" || ENV_ASSIGNMENT.test(word)) {
					i += 1;
					continue;
				}
				if (!word.startsWith("-")) break;
				if (word === "-S" || word === "--split-string") {
					splitArg = queue[i + 1]?.word;
					i += 2;
					break;
				}
				if (word.startsWith("--split-string=")) {
					splitArg = word.slice("--split-string=".length);
					i += 1;
					break;
				}
				if (word.startsWith("-S") && word.length > 2) {
					splitArg = word.slice(2);
					i += 1;
					break;
				}
				if (word.startsWith("--")) {
					i += !word.includes("=") && ENV_LONG_VALUED.has(word) ? 2 : 1;
				} else {
					i += shortFlagTakesValue(word, "uC") ? 2 : 1;
				}
			}
			if (splitArg !== undefined) {
				const originTok = queue[Math.min(i - 1, queue.length - 1)] ?? tok;
				const expanded = tokenizeFindArgs(splitArg, originTok.start).map((part) => ({
					...part,
					start: originTok.start,
					end: originTok.end,
				}));
				return unwrapAction([...expanded, ...queue.slice(i)]);
			}
			idx = i;
		} else if (name === "timeout") {
			idx = skipWrapperFlags(queue, idx + 1, "ks", TIMEOUT_LONG_VALUED) + 1;
		} else if (name === "nice") {
			idx = skipWrapperFlags(queue, idx + 1, "n", NICE_LONG_VALUED);
		} else if (name === "flock") {
			idx = skipWrapperFlags(queue, idx + 1, "wE", FLOCK_LONG_VALUED) + 1;
		} else if (name === "exec") {
			idx = skipWrapperFlags(queue, idx + 1, "a", new Set());
		} else if (name === "command" || name === "nohup" || name === "time") {
			idx = skipWrapperFlags(queue, idx + 1, "", new Set());
		} else if (name === "xargs") {
			idx = skipWrapperFlags(queue, idx + 1, "ILnPdEs", XARGS_LONG_VALUED);
		} else {
			break;
		}
	}
	return queue.slice(idx);
}

/** `find_tree_delete` hits: the deleting `find` and the word that ends each hit (`-delete`, or the `rm`/`shred`). */
export function findTreeHits(line: string, inHome: boolean): FindHit[] {
	const hits: FindHit[] = [];
	for (const call of line.matchAll(FIND_ARGS)) {
		const args = call[1] ?? "";
		const at = call.index + call[0].length - args.length;
		const words = tokenizeFindArgs(args, at);
		// The paths `find` walks are its leading words that are no expression (`-name`, `(`, `!`).
		const expression = words.findIndex(({ word }) => /^[-(!]/.test(word));
		const roots = words.slice(0, expression < 0 ? words.length : expression);
		const absolute = roots.some(({ word }) => ABSOLUTE_ROOT.test(word));
		const whole = roots.length === 0 ? inHome : roots.some(({ word }) => TREE_ROOT.test(word));
		const here = inHome && roots.some(({ word }) => HERE_ROOT.test(word));
		if (!absolute && !whole && !here) continue;
		// `-delete` takes a whole tree; `-exec`-family `rm` needs its recursive and force flags (`{}` hides the target).
		let act: { start: number; end: number } | undefined;
		const deletion = words.find(({ word }) => word === "-delete");
		if (deletion !== undefined && (whole || here)) act = deletion;
		for (let i = 0; act === undefined && i < words.length; i++) {
			if (!EXEC_OPTIONS.has(words[i]?.word ?? "")) continue;
			let end = i + 1;
			while (end < words.length && !isActionTerminator(words[end] as FindToken)) end++;
			const action = words.slice(i + 1, end);
			const launched = unwrapAction(action);
			const verb = launched[0];
			if (verb !== undefined) {
				const verbName = baseName(verb.word);
				const flags: string[] = [];
				for (let k = 1; k < launched.length; k++) {
					const w = launched[k]?.word ?? "";
					if (w === "--") break;
					if (w.startsWith("-")) flags.push(w);
				}
				const forced = flags.some((flag) => RECURSIVE.test(flag)) && flags.some((flag) => FORCE.test(flag));
				if (verbName === "shred" || (verbName === "rm" && forced)) act = verb;
			}
			i = end;
		}
		if (act !== undefined) hits.push({ rule: "find_tree_delete", start: call.index, end: act.end });
	}
	return hits;
}
