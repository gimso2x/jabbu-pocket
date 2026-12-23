/**
 * Shell redirections placed between a command word and its subcommand (`git 2>&1 push --force`) leave the command
 * unchanged for the shell but hide it from the rules that read `verb subcommand` side by side. `foldHeadRedirects`
 * blanks those redirections (same indices kept through `Spelling.origin`), only in that head position and only
 * outside quotes, so the rest of a line (`cat x > ~/.secrets`, `<dir>`, `--grep='a>b'`) reads as written. A
 * redirection glued to the word before it (`git</dev/null push --force`, `rm</dev/null -rf /`) reads the same.
 */

import { type Edit, edited, type Spelling } from "./shell-spelling";

/**
 * Commands whose subcommand or flag run the high-risk rules read (`git push`, `systemctl restart`, `docker compose
 * down`, `gh pr merge`, `rm -rf`, `dd … of=`, `find … -delete`), and `shred`, the `find -exec` verb the tree-delete
 * rule matches by name.
 */
const HEAD_COMMAND = /\b(?:git|systemctl|(?:docker|podman)(?:-compose)?|gh|pm2|rm|dd|find|shred)(?=[\s<>]|&>)/gi;
/** One redirection word, with or without the blank before it: `2>&1`, `2>/dev/null`, `>file`, `>>file`, `&>file`, `<in`, an attached quoted target (`2>"my file"`), or the bare operator (target is the next word). */
const REDIRECT =
	/\s*((?:\d*|&)(?:>>?|<)(?:&\d*-?)?(?:[^\s;&|`'"<>()]*|(?:"[^"]*"|'[^']*'|\$'[^']*')))(?=[\s;&|`)]|$|[<>](?=\/))/y;
const REDIRECT_OPERATOR_ONLY = /^(?:\d*|&)(?:>>?|<)$/;
const REDIRECT_TARGET = /\s+[^\s;&|`'"<>()-][^\s;&|`'"<>()]*/y;
/** A redirection target written as one quoted word (`"my file"`, `'my file'`, `$'my file'`), or the bare `-` filename. */
const REDIRECT_QUOTED_TARGET = /\s+(?:"[^"]*"|'[^']*'|\$'[^']*')(?=[\s;&|`)]|$|[<>](?=\/))/y;
const REDIRECT_DASH_TARGET = /\s+-(?=[\s;&|`)]|$|[<>](?=\/))/y;
/** A git global option taking its value as the next word, then that word. */
const OPTION_WITH_ARG =
	/\s+-(?:[Cc]|-(?:git-dir|work-tree|namespace|super-prefix|config-env|attr-source|exec-path|shallow-file))\s+[^\s;&|`'"-][^\s;&|`'"]*/y;
/** Any other option word, ending at a glued redirection (`-rf</dev/null`, `--force>/dev/null`) but keeping a balanced `<…>` value inside the word (`--git-dir=<dir>`). */
const OPTION = /\s+-(?:[^\s;&|`'"<>]|<(?!\/)[^\s;&|`'"<>]*>)*/y;

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
	pattern.lastIndex = at;
	return pattern.exec(text);
}

/** `spelling` with the redirections between each head command and its subcommand replaced by blanks of the same length. */
export function foldHeadRedirects(spelling: Spelling): Spelling {
	const { text } = spelling;
	if (!/[<>]/.test(text)) return spelling;
	const edits: Edit[] = [];
	let skipTo = 0;
	for (const head of text.matchAll(HEAD_COMMAND)) {
		if (head.index < skipTo) continue;
		let at = head.index + head[0].length;
		let folded = false;
		for (;;) {
			const redirect = matchAt(REDIRECT, text, at);
			if (redirect !== null) {
				let end = at + redirect[0].length;
				if (REDIRECT_OPERATOR_ONLY.test(redirect[1] ?? "")) {
					// Quoted first: a plain target would stop at the bare `$` of `$'…'` and leave the quoted span behind.
					const target =
						matchAt(REDIRECT_QUOTED_TARGET, text, end) ??
						matchAt(REDIRECT_TARGET, text, end) ??
						matchAt(REDIRECT_DASH_TARGET, text, end);
					if (target === null) break;
					end += target[0].length;
				}
				edits.push({ start: at, end, insert: " ".repeat(end - at) });
				folded = true;
				at = end;
				continue;
			}
			const option = matchAt(OPTION_WITH_ARG, text, at) ?? matchAt(OPTION, text, at);
			if (option === null) break;
			at += option[0].length;
		}
		if (folded) skipTo = at;
	}
	return edited(spelling, edits);
}
