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
 * The `find` word and its arguments up to the end of its command (the `;` that ends an `-exec` ends it too), read for
 * at most {@link ARGS_CHARS} characters: a long line of `find` words then costs one bounded walk per word, not a scan
 * to its end.
 */
const ARGS_CHARS = 1024;
const FIND_ARGS = new RegExp(`\\bfind\\s+([^;&|\`\\n]{0,${ARGS_CHARS}})`, "gi");
/** The options that run a command on each path found, and the wrappers a command after them may hide behind. */
const EXEC_OPTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const VERB_WRAPPERS = new Set(["command", "doas", "env", "nice", "nohup", "sudo", "time", "xargs"]);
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

/** `find_tree_delete` hits: the deleting `find` and the word that ends each hit (`-delete`, or the `rm`/`shred`). */
export function findTreeHits(line: string, inHome: boolean): FindHit[] {
	const hits: FindHit[] = [];
	for (const call of line.matchAll(FIND_ARGS)) {
		const args = call[1] ?? "";
		const at = call.index + call[0].length - args.length;
		const words = [...args.matchAll(/\S+/g)].map((word) => ({
			word: word[0].replace(/^["']+|["']+$/g, ""),
			start: at + word.index,
			end: at + word.index + word[0].length,
		}));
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
		const exec = words.findIndex(({ word }) => EXEC_OPTIONS.has(word));
		if (act === undefined && exec >= 0) {
			const after = words.slice(exec + 1);
			const flags = after.filter(({ word }) => word.startsWith("-")).map(({ word }) => word);
			const verb = after.find(({ word }) => !word.startsWith("-") && !VERB_WRAPPERS.has(word));
			const forced = flags.some((flag) => RECURSIVE.test(flag)) && flags.some((flag) => FORCE.test(flag));
			if (verb !== undefined && (verb.word === "shred" || (verb.word === "rm" && forced))) act = verb;
		}
		if (act !== undefined) hits.push({ rule: "find_tree_delete", start: call.index, end: act.end });
	}
	return hits;
}
