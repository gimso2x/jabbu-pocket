/**
 * Handoff risk scan: before a brief goes to an unattended worker, look for irreversible commands in it.
 * Reads no file, git or network; only this bot's home path is resolved. A command in a clause that forbids it ("…은
 * 하지 않는다", "never …") is a normal worker instruction and only counts as advisory; a marker in another clause or
 * parenthesis does not count.
 */

import { posix } from "node:path";
import { defaultHomeDir } from "../config";
import { BOT_HOME_NAME, botHomeReader } from "./bot-home";
import { type CompiledCommandGlob, compileCommandGlob, matchCommandGlobInText } from "./command-glob";
import { diskEraseHits } from "./handoff-disk";
import { FIND_HIGH_RISK_RULES, findTreeHits } from "./handoff-find";
import { escapeRegExp, pushesProtected, REMOTE_WRITE_HIGH_RISK_RULES, remoteWriteHits } from "./handoff-remote-vcs";
import { SQL_NAME, sqlStatementHits } from "./handoff-sql";
import { INVISIBLE } from "./injection";
import { foldHeadRedirects } from "./redirect-fold";
import {
	braceSpelling,
	type Edit,
	edited,
	inLine,
	replaced,
	type Spelling,
	shellRead,
	shellSpelling,
} from "./shell-spelling";

export type HandoffVerdict = "clear" | "advisory" | "high_risk";
export interface HandoffFinding {
	rule: string;
	line: number;
	excerpt: string;
	severity: "advisory" | "high_risk";
}
export interface HandoffScan {
	verdict: HandoffVerdict;
	findings: HandoffFinding[];
	truncated: boolean;
	/** Non-empty when at least one `hostTools.extraDenyCommands` rule (or its truncated/invalid guard) fired; cannot be downgraded or approved away. */
	ownerDenied?: string[];
}

export const HANDOFF_SCAN_BYTES = 65536;
const EXCERPT_CHARS = 160;
/** Characters an excerpt keeps before a command that lies past its head. */
const EXCERPT_LEAD = 80;
const DEFAULT_PROTECTED_BRANCHES = ["main", "master"] as const;

/** The rest of a shell command after its verb: up to the next `;`, `&`, `|`, or the end of an inline code span. */
const SEGMENT = "(?:[^;&|`\\n]|&(?=>)|(?<=[<>])&(?!>))*";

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

/**
 * `text` with the global options after every `git` blanked out (newlines kept), so `git -C <dir> reset --hard` reads
 * as `git reset --hard` at the same indices. One left-to-right pass: the git rules need no option group of their
 * own, which re-walked a long option run from every `git` in it.
 */
function blankGitGlobalOptions(text: string): string {
	return text.replace(
		GIT_GLOBAL_OPTION_RUN,
		(match: string, options: string) => `${match.slice(0, 3)}${options.replace(/[^\n]/g, " ")}`,
	);
}

/**
 * A long option and each of its prefixes from `min` characters on (`longOption("hard", 1)`: `--h` … `--hard`): git
 * takes any unique prefix of a long option, so a rule naming only the full word misses `git reset --h`.
 */
function longOption(name: string, min: number): string {
	let rest = "";
	for (let i = name.length - 1; i >= min; i--) rest = `(?:${name[i]}${rest})?`;
	return `--${name.slice(0, min)}${rest}`;
}

/** `git branch` delete and force flags, case-sensitive: `-d` alone is the safe delete. */
const BRANCH_DELETE = `(?:${longOption("delete", 1)}|-[a-zA-Z]*d[a-zA-Z]*)(?![\\w-])`;
const BRANCH_FORCE = `(?:${longOption("force", 1)}|-[a-zA-Z]*f[a-zA-Z]*)(?![\\w-])`;

/** `--staged` anywhere later in the command: a `git restore` naming it leaves the work tree alone. */
const RESTORE_STAGED = `${SEGMENT}--staged`;

/**
 * The word an option takes as its value: never an option itself, nor the command word again, so a run of options reads
 * one way only and a line of command words is not read to its end from each of them.
 */
const optionValue = (commands: string): string => `(?!(?:${commands})\\s)[^\\s;&|\`-][^\\s;&|\`]*`;
/** A bot home as a path names it: by its directory name, or `$JABBU_HOME`. */
const BOT_HOME = `(?:${BOT_HOME_NAME}|\\$\\{?JABBU_HOME\\}?)`;
/** `systemctl` options whose value is the next word. */
const SYSTEMCTL_VALUE_OPTION =
	"(?:-[tpPHMnos]|--(?:type|state|property|host|machine|lines|output|signal|root|image|job-mode|kill-whom|what|when|message|timestamp))";
/** A run of options before a `docker`/`compose` subcommand, `values` being those that take the next word. `--dry-run`, `--help` and `-v`
 * change nothing, so they end the run; its length is capped, since every `docker` of a line starts one. */
const dockerOptions = (values: string): string =>
	`(?:\\s+(?:(?:${values})\\s+${optionValue("docker|podman")}|(?!(?:${values})\\s|--(?:dry-run|help)\\b|-v\\s)-[^\\s;&|\`]*)){0,32}`;
const DOCKER_OPTIONS = dockerOptions(
	"-[cHl]|--(?:context|host|config|log-level|tlscacert|tlscert|tlskey|connection|url|identity|root|runroot|storage-driver|storage-opt)",
);
const COMPOSE_OPTIONS = dockerOptions(
	"-[fpcH]|--(?:file|project-name|project-directory|profile|env-file|ansi|progress|parallel|context|host|log-level|tlscacert|tlscert|tlskey)",
);

/**
 * One pattern rule. A rule with a `verb` starts every match with it (`git reset`) and reads the rest of the command
 * after it (`SEGMENT`): a later occurrence of the same verb in the same command sees only part of what an earlier one
 * saw, so once one fails the rest of that command is skipped for that verb (`ruleMatches`).
 */
interface PatternRule {
	rule: string;
	pattern: RegExp;
	/** The pattern's own start, with the verb word as its one group. */
	verb?: RegExp;
}

// Long options are matched with the unique prefixes git accepts too (`--h`, `--forc`, `--del`, `--disc`, `--mir`).
const HIGH_RISK_PATTERNS: readonly PatternRule[] = [
	{
		rule: "git_reset_hard",
		pattern: new RegExp(`\\bgit\\s+reset\\b${SEGMENT}\\s${longOption("hard", 1)}(?![\\w-])`, "i"),
		verb: /\bgit\s+(reset)\b/i,
	},
	{
		rule: "git_clean_force",
		pattern: new RegExp(`\\bgit\\s+clean\\b${SEGMENT}\\s(?:-[a-z]*f[a-z]*|--f(?:o(?:r(?:ce?)?)?)?)(?![\\w-])`, "i"),
		verb: /\bgit\s+(clean)\b/i,
	},
	// `--mirror` rewrites and deletes every remote ref to match the local ones.
	{
		rule: "git_push_force",
		pattern: new RegExp(
			`\\bgit\\s+push\\b${SEGMENT}\\s(?:--for(?:c(?:e(?:-[\\w-]*)?)?)?|--mi(?:r(?:r(?:or?)?)?)?|-[a-z]*f[a-z]*)(?![\\w-])`,
			"i",
		),
		verb: /\bgit\s+(push)\b/i,
	},
	// `-D`, or delete and force together in one word (`-df`) or two (`-d -f`, `--delete --force`); only the verb
	// ignores case. The two words are looked for once from the verb, each by a lookahead, so no word is tried as the
	// first of a pair against every later one.
	{
		rule: "git_branch_force_delete",
		pattern: new RegExp(
			`\\b[gG][iI][tT]\\s+[bB][rR][aA][nN][cC][hH]\\b(?:${SEGMENT}\\s(?:-[a-zA-Z]*D|-[a-zA-Z]*(?:d[a-zA-Z]*f|f[a-zA-Z]*d)[a-zA-Z]*(?![\\w-]))|(?=${SEGMENT}\\s${BRANCH_DELETE})(?=${SEGMENT}\\s${BRANCH_FORCE})${SEGMENT}\\s(?:${BRANCH_DELETE}|${BRANCH_FORCE}))`,
		),
		verb: /\b[gG][iI][tT]\s+([bB][rR][aA][nN][cC][hH])\b/,
	},
	{ rule: "git_stash_discard", pattern: /\bgit\s+stash\s+(?:drop|clear)\b/i },
	// A forced checkout or switch, or a checkout / restore of the whole tree (`.`, `./`, `:/`, `*`, `./*`, `:/*`); a restore that names
	// only `--staged` leaves the work tree alone unless `--worktree` / `-W` comes with it.
	{
		rule: "git_discard_worktree",
		pattern: new RegExp(
			`\\bgit\\s+(?:(?:checkout|switch)\\b${SEGMENT}\\s(?:-[a-z]*f[a-z]*|${longOption("force", 1)}|${longOption("discard-changes", 2)})(?![\\w-])|(?:checkout\\b|restore\\b(?:(?=${SEGMENT}\\s(?:--worktree|-[a-z]*w[a-z]*)(?![\\w-]))|(?!${RESTORE_STAGED})))${SEGMENT}\\s(?:\\.\\/?|:\\/\\.?|\\.\\/\\*|:\\/\\*|\\*|'\\*'|"\\*")(?=\\s|$|[;&|\`)'"]))`,
			"i",
		),
		verb: /\bgit\s+(checkout|switch|restore)\b/i,
	},
	{
		rule: "git_push_delete",
		pattern: new RegExp(`\\bgit\\s+push\\b${SEGMENT}\\s(?:--de(?:l(?:e(?:te?)?)?)?|-d)(?![\\w-])`, "i"),
		verb: /\bgit\s+(push)\b/i,
	},
	{ rule: "gh_destructive", pattern: /\bgh\s+repo\s+delete\b/i },
	{
		rule: "crontab_remove",
		pattern: new RegExp(`\\bcrontab\\b${SEGMENT}\\s-[a-z]*r[a-z]*(?![\\w-])`, "i"),
		verb: /\b(crontab)\b/i,
	},
	{
		rule: "sql_destructive",
		pattern: new RegExp(
			"\\b(?:drop\\s+(?:table|database)|truncate\\s+table|delete\\s+from\\s+(?:" +
				SQL_NAME +
				"\\.)*" +
				SQL_NAME +
				"\\s*(?:;|$|['\"`]))",
			"i",
		),
	},
	{
		rule: "service_control",
		pattern: new RegExp(
			`\\bsystemctl(?:\\s+(?:${SYSTEMCTL_VALUE_OPTION}\\s+${optionValue("systemctl")}|-[^\\s;&|\`]*))*\\s+(?:(?:try-)?(?:reload-or-)?restart|stop|start|disable|mask|kill|reboot|poweroff|halt|suspend)\\b|\\b(?:docker|podman)${DOCKER_OPTIONS}\\s+(?:(?:(?:container|compose${COMPOSE_OPTIONS})\\s+)?(?:rm|stop|kill|restart)|compose${COMPOSE_OPTIONS}\\s+down|system\\s+prune|volume\\s+(?:rm|remove|prune))\\b|\\b(?:docker|podman)-compose${COMPOSE_OPTIONS}\\s+(?:rm|stop|kill|restart|down)\\b|\\bpm2\\s+(?:restart|stop|delete)\\b`,
			"i",
		),
	},
	{
		rule: "disk_destructive",
		pattern: new RegExp(`\\bmkfs\\b|\\bdd\\s${SEGMENT}\\bof=/dev/`, "i"),
		verb: /\b(mkfs(?=\b)|dd(?=\s))/i,
	},
	// `/./` and `//` between the two names are the same directory (`~/.jabbu/./secrets`, `$HOME//.jabbu//secrets`).
	{ rule: "secret_path", pattern: new RegExp(`${BOT_HOME}/(?:\\.?/)*secrets`, "i") },
];

/** `git push --prune`: deleting remote branches without a local one (`--all`/`--branches` are high_risk). */
const PUSH_ALL_REFS: PatternRule = {
	rule: "git_push_all_refs",
	pattern: new RegExp(`\\bgit\\s+push\\b${SEGMENT}\\s--pru(?:ne?)?(?![\\w-])`, "i"),
	verb: /\bgit\s+(push)\b/i,
};

const ADVISORY_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
	[
		"package_install",
		/\b(?:npm\s+(?:install|i)\b|bun\s+(?:add|install)\b|pip3?\s+install\b|apt(?:-get)?\s+install\b)/i,
	],
	["owner_gate_skip", /OMP_OWNER_APPROVED/i],
];

/** Forbidding markers: a high_risk hit whose clause carries one of these is downgraded to advisory. */
const FORBIDDING =
	/하지\s*마|하지\s*않|지\s*말고|지\s*않고|않는다|금지|말\s*것|말고|\bnever\b|\bdo\s+not\b|\bdon['’]t\b|\bmust\s+not\b|\bforbidden\b|^\s*[-*]\s+no\s/i;
/**
 * Phrases that contain a forbidding marker but order or urge the command: "don't hesitate to", "don't be afraid to", "do not forget / skip /
 * fail to", "never forget", "don't wait", "don't ask first", "do not stop until" (not "do not stop <the service>"), a double negative
 * "…않으면 안" / "하지 않을 수 없다", "잊지 말고", "…말고는 (방법이) 없다". A condition ("통과하지 않으면", "풀리지 않는다면", "응답하지 않을 때")
 * forbids nothing either, nor does a reason ("응답하지 않아서", but "<the command> 하지 않아서" and "… 사용하지 않으므로" say it is not run); "하지 않으면 된다"
 * and "하지 않았으면 좋겠다" still do. "don't delay" urges, and "않길래" is a reason like "않아서".
 */
const URGING_PHRASES =
	/\b(?:do\s+not|don['’]t|never|must\s+not|mustn['’]t)\s+(?:hesitate|forget|skip|omit|miss|fail|neglect|delay|leave\s+out|be\s+afraid|worry|fear|wait|hold\s+(?:back|off)|(?:ask|stop)(?=\s*(?:[–—:;,.!]|-{1,2}\s|$)|(?:\s+(?!\w*thing\b)\w+ing)?\s+(?:until|till|first|again|there|here|now|for\s+(?:(?:an?|any|my|your|the|explicit|further|more|\w+['’]s)\s+){0,3}(?:permission|approval|confirmation|consent|review))\b))\b|\bforbidden\s+to\s+(?:skip|omit)\b|(?:하지\s*)?않(?:으면(?!\s*(?:된|될(?!\s*때)|됨|됩|돼|되(?!돌)|좋(?!은|도록)))|는다면|았(?:다면|으면(?!\s*(?:좋|한다|합니다|해(?![가-힣])))|을\s*(?:때|경우))|거든|[는은을]\s*경우|을\s*(?:때|땐|시(?![가-힣]))|는\s*(?:한|이상)(?![가-힣]))|(?<=[가-힣])(?<!사용|이용|실행|수행|호출|허용|허락|권장|추천|진행|시도|강행|필요로)하지\s*않(?:아서|아(?=\s)|으니|으므로|더라도|길래|기\s*때문)|하지\s*않을\s*수\s*(?:가\s*)?없|(?:잊|빠뜨리|빼먹)지\s*말고|말고는[^.。!?\n]{0,20}?없/;
/** Nouns that stand for the command itself: "실행하지 않는 명령" is a rule against running it. */
const SHORT_RULE_NOUN =
	"(?:거|게|걸|건|편|쪽|채|듯|선|일|수)(?:들)?(?:은|는|이|가|을|를|의|에|으로|로|도|만|다|야|지|이다|임)?(?![가-힣])";
const LONG_RULE_NOUN =
	"것|겁|방향|원칙|방침|규칙|정책|명령|커맨드|작업|행위|행동|조치|절차|단계|옵션|방법|방식|목록|항목|리스트|예시|패턴|습관|관행|대신|범위|조건|전제";
/**
 * "응답하지 않는 데몬은 …" describes the noun and forbids nothing. A rule noun after it, or the command itself
 * (masked in a context), keeps the marker.
 */
const DESCRIBING_NEGATION = `(?<=[가-힣])하지\\s*않[는은던](?=\\s+[\`'"*_]*(?!${LONG_RULE_NOUN}|${SHORT_RULE_NOUN})[가-힣a-z0-9])`;
const NOT_FORBIDDING = new RegExp(`${URGING_PHRASES.source}|${DESCRIBING_NEGATION}`, "gi");
/**
 * The negation of an English condition ("if the tests don't pass …"), with or without a comma after it. Only before a
 * verb that reports a state, so "if it fails do not run …" still forbids. Read on the whole line, as "if" and "when"
 * start a clause and are not part of the command's own.
 */
const CONDITION_NEGATION =
	/\b((?:if|when)\s+(?:(?!(?:then|and|but|do|don['’]t)(?![\w'’]))(?:[^\s,;!?|&#.]|\.(?=\S))+\s+){1,8})(don['’]t|do\s+not)(?=\s+(?:pass|respond|reply|answer|succeed|work|start|boot|load|compile|connect|exist|match|finish|complete|recover|return|appear|see|have|contain|know|agree|come|belong|seem|look|help|reach|converge|resolve)\b)/gi;

const HIGH_RISK_RULES = new Set([
	...HIGH_RISK_PATTERNS.map(({ rule }) => rule),
	...REMOTE_WRITE_HIGH_RISK_RULES,
	...FIND_HIGH_RISK_RULES,
	"rm_rf_absolute",
	"brace_expansion_limit",
]);

/** A pattern rule ready to run: global and sticky copies of its pattern, a global copy of its verb. */
interface CompiledRule {
	rule: string;
	global: RegExp;
	sticky: RegExp;
	verb?: RegExp;
}

function compileRule({ rule, pattern, verb }: PatternRule): CompiledRule {
	return {
		rule,
		global: new RegExp(pattern.source, `${pattern.flags}g`),
		sticky: new RegExp(pattern.source, `${pattern.flags}y`),
		verb: verb === undefined ? undefined : new RegExp(verb.source, `${verb.flags}g`),
	};
}

const HIGH_RISK_COMPILED = HIGH_RISK_PATTERNS.map(compileRule);
const PUSH_ALL_REFS_COMPILED = compileRule(PUSH_ALL_REFS);

/** Where the command a verb at `at` belongs to ends: the next `;`, `&`, `|`, backtick or newline. */
const COMMAND_END = /[;|`\n]|(?<![<>])&(?!>)/g;

/**
 * Every match of a rule in `text`, as `matchAll` finds them. A verb rule is tried at each of its verbs instead of at
 * every index, and a verb whose try fails skips the later occurrences of the same verb word up to the end of its
 * command — they could only see less of it. A `restore` is the exception: a `--staged` after it hides one that comes
 * after that `--staged`, so it skips only up to the last one. Without this a 64KB line of verbs that never match is
 * rescanned to its end from each verb.
 */
function ruleMatches(text: string, { global, sticky, verb }: CompiledRule): Array<[number, number]> {
	const matches: Array<[number, number]> = [];
	if (verb === undefined) {
		if (text.search(global) < 0) return matches;
		for (const m of text.matchAll(global)) matches.push([m.index, m.index + m[0].length]);
		return matches;
	}
	if (text.search(verb) < 0) return matches;
	let resume = 0;
	const failedUntil = new Map<string, number>();
	for (const found of text.matchAll(verb)) {
		const word = (found[1] ?? "").toLowerCase();
		if (found.index < resume || found.index < (failedUntil.get(word) ?? 0)) continue;
		sticky.lastIndex = found.index;
		const match = sticky.exec(text);
		if (match !== null) {
			matches.push([found.index, found.index + match[0].length]);
			resume = found.index + match[0].length;
			continue;
		}
		COMMAND_END.lastIndex = found.index;
		const end = COMMAND_END.exec(text)?.index ?? text.length;
		const staged = word === "restore" ? text.slice(found.index, end).toLowerCase().lastIndexOf("--staged") : -1;
		failedUntil.set(word, staged < 0 ? end : found.index + staged);
	}
	return matches;
}

const KOREAN_CONNECTORS =
	"하고|하되|하며|한\\s+뒤|한\\s+다음|한\\s*후|해서|하여|그리고|다음에|후에|뒤에|지만|으나|는데|으면서|하니까|하므로|한다면|했으므로";
/**
 * Where one clause of a line ends and the next begins: `; , ， 、`, `. 。 ! ?` before whitespace, an English connector
 * or a lone `후` between spaces, a Korean connector with whitespace on one side. A forbidding `말고` (`<용언>지 말고`,
 * `<명사> 말고`) or `지 않고` ends its clause with a zero-width boundary after it, so the forbidding marker stays with the command before it and
 * the command after it is a clause of its own. The shell's command ends of {@link COMMAND_END} (`&&`, `||`, `|`, `&`)
 * end a clause too, and so does a shell comment's `#` (a word of its own after a blank): a marker in the comment or in
 * the next command does not forbid this one (qa-l #70). On a Markdown table row (a line starting with `|`) a single
 * `|` is a cell border, not a pipe: `| git push --force | 금지 |` keeps its marker. Parentheses are handled apart
 * (`commandContext`).
 */
const CLAUSE_BOUNDARY_PARTS = [
	"(?<=말고|지\\s*않고)(?=\\s)",
	// `&` of a redirection (`2>&1`, `&>`) joins no command.
	"&&|\\|\\||(?<![<>])&(?!>)|[;,，、]",
	"(?<=\\s)#(?!\\d)",
	"[.。!?](?=\\s)",
	"(?<=\\s)(?:and|then|but|after|before|so|because|while|if|since|when|although|unless|yet|후)(?=\\s)",
	`(?<=\\s)(?:${KOREAN_CONNECTORS})`,
	`(?:${KOREAN_CONNECTORS})(?=\\s)`,
];
const TABLE_ROW = /^\s*\|/;

interface ClauseBoundary {
	/** For `matchAll`. */
	all: RegExp;
	/** For searches started at a set `lastIndex`, kept apart because `matchAll` starts from the regex's `lastIndex`. */
	from: RegExp;
}

function clauseBoundary(parts: readonly string[]): ClauseBoundary {
	const source = parts.join("|");
	return { all: new RegExp(source, "gi"), from: new RegExp(source, "gi") };
}

const CLAUSE_BOUNDARY = clauseBoundary([...CLAUSE_BOUNDARY_PARTS, "\\|"]);
const TABLE_ROW_CLAUSE_BOUNDARY = clauseBoundary(CLAUSE_BOUNDARY_PARTS);

/** Stands in for text outside a command's context: neither whitespace nor a word character, so no marker spans it. */
const MASK = "\u0000";

interface Hit {
	rule: string;
	start: number;
	end: number;
}

/** Where the words after `rm` turn into prose: a non-ASCII character, a clause mark or a connecting word. */
const PROSE = /[^\p{ASCII}]|[,;]|[.!?](?=\s)|(?<=\s)(?:and|then|but|or|after|before|so|to|in|for|from|with)(?=\s)/iu;

/**
 * `rm` with recursive and force flags whose target starts at `/`, `~`, `$HOME`, `$JABBU_HOME` or a `${…}` expansion of
 * either (`${HOME:-/}`; `$JABBU_HOME` only before any prose, since briefs name files under it all the time), or is the whole tree (`.`, `./`, `*`, `./*`, `..`) while the shell is in the bot home
 * (the line's own `cd`s on top of `cwd`); a hit ends at its last such word.
 */
function removesAbsoluteTree(line: string, cwd: Cwd, cds: readonly CdEvent[]): Hit[] {
	const hits: Hit[] = [];
	let next = 0;
	for (const match of line.matchAll(new RegExp(`\\brm\\s(${SEGMENT})`, "gi"))) {
		for (; (cds[next]?.at ?? Infinity) < match.index; next++) cwd = afterCd(cwd, cds[next] as CdEvent);
		const segment = match[1] ?? "";
		const segmentAt = match.index + match[0].length - segment.length;
		let [recursive, force, absolute] = [false, false, false];
		const prose = segment.search(PROSE);
		const inHome = cwd !== null && (cwd === "home" || cwd.startsWith("home/"));
		let end = match.index;
		for (const found of segment.matchAll(/\S+/g)) {
			const word = found[0];
			// GNU rm takes any unique prefix of its long options (`--recurs`, `--forc`, `--r`).
			if (/^--r(?:e(?:c(?:u(?:r(?:s(?:i(?:ve?)?)?)?)?)?)?)?$/i.test(word)) recursive = true;
			else if (/^--f(?:o(?:r(?:ce?)?)?)?$/i.test(word)) force = true;
			else if (/^-[a-z]+$/i.test(word)) {
				if (/[rR]/.test(word)) recursive = true;
				if (/f/i.test(word)) force = true;
			} else if (/^(?:\\?["'])?(?:\/|~|\$HOME\b|\$\{HOME(?!\w)[^}]*\})/.test(word)) absolute = true;
			else if (/^(?:\\?["'])?\$(?:JABBU_HOME\b|\{JABBU_HOME(?!\w))/.test(word) && (prose < 0 || found.index < prose))
				absolute = true;
			else if (inHome && /^(?:["']?)(?:\.{1,2}\/?|\.\/\*|\*)(?:["']?)$/.test(word)) absolute = true;
			else continue;
			// A clause mark glued to the target (`~/work,`) is a boundary, not part of the command.
			end = segmentAt + found.index + word.replace(/[;,，、.。!?)'"]+$/, "").length;
		}
		if (recursive && force && absolute) hits.push({ rule: "rm_rf_absolute", start: match.index, end });
	}
	return hits;
}

/**
 * Per-line barriers so unclosed `${`, `{`, `"`, or `'` inside `cd` target words never cause quadratic re-scanning.
 */
interface CdWordScanState {
	lastBrace: number;
	braceFailBefore: number;
	dqFailBefore: number;
	sqFailBefore: number;
}

function createCdWordScanState(line: string): CdWordScanState {
	return {
		lastBrace: line.lastIndexOf("}"),
		braceFailBefore: -1,
		dqFailBefore: -1,
		sqFailBefore: -1,
	};
}

/**
 * Deterministic linear equivalent of the former `CD_WORD` regex: keeps escapes (`\ `), `${…}` and `{…}` expansions
 * (without spanning unescaped blanks or separators), and quoted parts inside the word.
 */
function readCdWordEnd(line: string, from: number, state: CdWordScanState): number {
	let i = from;
	while (i < line.length) {
		const ch = line.charAt(i);
		if (ch === "\\") {
			if (i + 1 >= line.length) break;
			i += 2;
			continue;
		}
		if (ch === "$" && line.charAt(i + 1) === "{") {
			if (i < state.lastBrace) {
				const close = line.indexOf("}", i + 2);
				if (close >= 0) {
					i = close + 1;
					continue;
				}
			}
			i += 1;
			continue;
		}
		if (ch === "{") {
			if (i < state.lastBrace && i >= state.braceFailBefore) {
				let j = i + 1;
				let closed = false;
				while (j < line.length) {
					const inner = line.charAt(j);
					if (inner === "\\") {
						if (j + 1 >= line.length) {
							state.braceFailBefore = j;
							break;
						}
						j += 2;
						continue;
					}
					if (inner === "}") {
						i = j + 1;
						closed = true;
						break;
					}
					if (/[\s;&|`]/.test(inner)) {
						state.braceFailBefore = j;
						break;
					}
					j += 1;
				}
				if (!closed && j >= line.length) state.braceFailBefore = line.length;
				if (closed) continue;
			}
			i += 1;
			continue;
		}
		if (ch === '"') {
			if (i >= state.dqFailBefore) {
				let j = i + 1;
				let closed = false;
				while (j < line.length) {
					const inner = line.charAt(j);
					if (inner === '"') {
						i = j + 1;
						closed = true;
						break;
					}
					if (inner === "`") {
						state.dqFailBefore = j;
						break;
					}
					j += 1;
				}
				if (!closed && j >= line.length) state.dqFailBefore = line.length;
				if (closed) continue;
			}
			i += 1;
			continue;
		}
		if (ch === "'") {
			if (i >= state.sqFailBefore) {
				const close = line.indexOf("'", i + 1);
				if (close >= 0) {
					i = close + 1;
					continue;
				}
				state.sqFailBefore = line.length;
			}
			i += 1;
			continue;
		}
		if (/[\s;&|`]/.test(ch)) break;
		i += 1;
	}
	return i;
}

/**
 * `cd` / `pushd` (past options and `--`) or `env -C` / `--chdir` prefix before its target word (`readCdWordEnd` reads
 * the word itself in linear time).
 */
const CD_TARGET_PREFIX =
	/(?:\b(?:cd|pushd)\s+(?:(?:-[A-Za-z@]+|--)\s+)*|\benv\s+(?:[^\s;&|`]+\s+){0,32}?(?:-[A-Za-z]*C\s*|--chdir(?:=|\s+)))/gi;
/** The bot home in a path word, with what follows it (`rest` is empty or starts with `/`). */
const BOT_HOME_WORD = new RegExp(`^(.*?)${BOT_HOME}((?:/.*)?)$`, "is");
/** A parameter expansion other than the bot home variable: folded away, as if it were empty. */
const PARAMETER_EXPANSION = /\$\{(?!JABBU_HOME\})[^}]*\}/gi;

function stripParameterExpansions(word: string): string {
	const lastClose = word.lastIndexOf("}");
	if (lastClose < 0) return word;
	return word.slice(0, lastClose + 1).replace(PARAMETER_EXPANSION, "") + word.slice(lastClose + 1);
}

/**
 * A cd target word without quotes, escapes and parameter expansions (still holding its brace expansions).
 */
function foldedWord(word: string): string {
	return stripParameterExpansions(word.replace(/["']/g, "")).replace(/\\\s/g, "").replace(/\\(.)/gs, "$1");
}

/**
 * Where a cd target word that names the bot home leads, as a path from it (`home`, `home/secrets`), once its `.`, `..`
 * and `//` are folded: `~/.jabbu/logs/..` and `~/.jabbu/../.jabbu` are `home`, `~/.jabbu/secrets` is
 * `home/secrets`. Trailing expansions (`~/.jabbu${u:+\ }`, `~/.jabbu{,\ }`, `"$JABBU_HOME"${x}`) are folded first,
 * and an expansion that remains below the bot home (`~/.jabbu/{a,..}`) counts as the bot home itself. A word that does
 * not name the bot home, or climbs out of it (`~/.jabbu/..`), is undefined.
 */
function botHomePath(word: string): string | undefined {
	const folded = foldedWord(word);
	// A brace expansion below the bot home may spell anything under it, `..` included.
	const openBelow = /[{}]|\$\(/.test(BOT_HOME_WORD.exec(posix.normalize(folded))?.[2] ?? "");
	for (const alternative of braceAlternatives(folded)) {
		const parts = BOT_HOME_WORD.exec(posix.normalize(alternative));
		if (parts !== null) return openBelow ? "home" : posix.normalize(`home${parts[2] ?? ""}`).replace(/\/$/, "");
	}
	return undefined;
}

/** A path under the bot home and its `/`-segments as one linear run: a long `.jabbu/` line is read once, not re-split at every segment. */
const BOT_HOME_RUN = new RegExp(`${BOT_HOME}((?:/[^\\s/;&|\`'"]*)+)`, "gi");

/** Whether a path from the bot home (`home/logs/../sec*`), once folded, can name `secrets` or something in it. */
function reachesSecrets(path: string): boolean {
	const child = /^home\/([^/]+)/.exec(posix.normalize(path))?.[1];
	return child !== undefined && globMaySpellSecrets(child);
}

/** `secret_path` through a `..` that stays inside the bot home: `~/.jabbu/logs/../secrets`, not `~/.jabbu/../secrets`. */
function climbsIntoSecrets(line: string): Hit[] {
	const hits: Hit[] = [];
	for (const match of line.matchAll(BOT_HOME_RUN)) {
		if (!/(?:^|\/)\.\.(?:\/|$)/.test(match[1] ?? "")) continue;
		if (reachesSecrets(`home${match[1]}`))
			hits.push({ rule: "secret_path", start: match.index, end: match.index + match[0].length });
	}
	return hits;
}
/** A relative `secrets` path word (`secrets/x`, `secrets`), not one named under another directory. */
const RELATIVE_SECRETS = /(?<![\w.$/-])secrets(?=\/|[\s;&|`'"]|$)/gi;

/**
 * `secret_path` spelled relative to the bot home: a `cd` into it and a later `secrets/…` on the line. A hit runs from
 * the last such `cd` before a `secrets` to that `secrets`.
 */
function entersBotHome(line: string): Hit[] {
	const secrets = Array.from(line.matchAll(RELATIVE_SECRETS), (m) => [m.index, m.index + m[0].length] as const);
	if (secrets.length === 0) return [];
	const hits: Hit[] = [];
	const scanState = createCdWordScanState(line);
	let next = 0;
	let minIndex = 0;
	CD_TARGET_PREFIX.lastIndex = 0;
	for (let cd = CD_TARGET_PREFIX.exec(line); cd !== null; cd = CD_TARGET_PREFIX.exec(line)) {
		if (cd.index < minIndex) continue;
		const wordStart = cd.index + cd[0].length;
		const wordEnd = readCdWordEnd(line, wordStart, scanState);
		minIndex = wordEnd;
		if (botHomePath(line.slice(wordStart, wordEnd)) !== "home") continue;
		while (next < secrets.length && (secrets[next] as readonly [number, number])[0] < wordEnd) next++;
		const after = secrets[next];
		if (after === undefined) break;
		if (hits.at(-1)?.end === after[1]) hits.pop();
		hits.push({ rule: "secret_path", start: cd.index, end: after[1] });
	}
	return hits;
}

/** Most alternatives `braceAlternatives` returns. */
const BRACE_ALTERNATIVES = 64;

/** Shell brace alternatives of a word, expanded (`{a,b}c` → `ac`, `bc`), three levels deep and at most {@link BRACE_ALTERNATIVES}. */
function braceAlternatives(word: string): string[] {
	let words = [word];
	for (let round = 0; round < 3; round++) {
		const next: string[] = [];
		for (const w of words) {
			const brace = /\{([^{}]*)\}/.exec(w);
			if (brace === null) next.push(w);
			else
				for (const alt of brace[1]?.split(",") ?? [])
					next.push(`${w.slice(0, brace.index)}${alt}${w.slice(brace.index + brace[0].length)}`);
		}
		words = next.slice(0, BRACE_ALTERNATIVES);
	}
	return words;
}

/**
 * Whether a shell glob word can expand to `secrets` (`*`, `?` and `[…]` are the globs, the rest is literal); one that
 * is no valid pattern (`[z-a]`) is assumed to. A run of `*` reads as one, and a word with more other pieces than
 * `secrets` has letters cannot match, so the pattern tried stays short whatever the word's length.
 */
function globMaySpellSecrets(glob: string): boolean {
	let source = "";
	let pieces = 0;
	for (let i = 0; i < glob.length; i++) {
		const ch = glob.charAt(i);
		if (ch === "*") {
			if (!source.endsWith(".*")) source += ".*";
			continue;
		}
		if (++pieces > "secrets".length) return false;
		const close = ch === "[" ? glob.indexOf("]", i + 2) : -1;
		if (ch === "?") source += ".";
		else if (close > 0) {
			source += `[${glob
				.slice(i + 1, close)
				.replace(/^!/, "^")
				.replace(/[\\\]]/g, "\\$&")}]`;
			i = close;
		} else source += escapeRegExp(ch);
	}
	try {
		return new RegExp(`^${source}$`, "i").test("secrets");
	} catch {
		return true;
	}
}

const BOT_HOME_CHILD = new RegExp(`${BOT_HOME}/(?:\\.?/)*([^\\s/;&|\`'"]+)`, "gi");

/**
 * `secret_path` spelled with a glob or brace right under the bot home (`~/.jabbu/sec*`, `~/.jabbu/{secrets,logs}`):
 * a hit when that path word can expand to `secrets`; `~/.jabbu/logs/*` cannot.
 */
function globsIntoSecrets(line: string): Hit[] {
	const hits: Hit[] = [];
	for (const match of line.matchAll(BOT_HOME_CHILD)) {
		const piece = match[1] ?? "";
		if (!/[*?[{]/.test(piece)) continue;
		const alternatives = braceAlternatives(piece);
		// Alternatives past the cap are not read, so a word that reaches it counts as one that names `secrets`.
		if (alternatives.length >= BRACE_ALTERNATIVES || alternatives.some(globMaySpellSecrets))
			hits.push({ rule: "secret_path", start: match.index, end: match.index + match[0].length });
	}
	return hits;
}

/** Where a command starts: the line head (past a list or prompt mark) or after `;`, `&`, `|`, `(`, `{`, `!`, `$(`, backtick, `then`, `do`, `if`, `while`, `until`. */
const COMMAND_START = "(?:^\\s*(?:[-*]\\s+|\\$\\s+)?|[;&|(`{!]\\s*|\\$\\(\\s*|\\b(?:then|do|if|while|until)\\s+)";
/** Wrappers a command may hide behind: `sudo`, `doas`, `nohup`, `exec`, `time`, `nice`, `command`, `xargs`, `env VAR=x`, `timeout N`. */
const COMMAND_WRAPPERS =
	"(?:(?:(?:sudo|doas)(?:\\s+-(?:[ugChprtUT]|-user|-group)\\s+\\S+|\\s+-(?!(?:[ugChprtUT]|-user|-group)(?:\\s|$))\\S+)*|nohup|exec(?:\\s+-a\\s+\\S+|\\s+-(?!a(?:\\s|$))\\S+)*|time|nice(?:\\s+-\\S+(?:\\s+\\d+)?)*|command|xargs(?:\\s+-\\S+)*|env(?:\\s+-(?:[uCS]|-unset|-chdir|-split-string)\\s+\\S+|\\s+-(?!(?:[uCS]|-unset|-chdir|-split-string)(?:\\s|$))\\S+)*|timeout(?:\\s+-(?:[ks]|-kill-after|-signal)\\s+\\S+|\\s+-(?!(?:[ks]|-kill-after|-signal)(?:\\s|$))\\S+)*\\s+\\d\\S*|[A-Za-z_]\\w*=\\S*)\\s+){0,16}";
/** After a power word: the line or command ends, or an option, `now`, `+N` or `HH:MM` follows — not more prose. */
const POWER_ARGS = "(?=\\s*$|\\s*[;&|)`]|\\s+(?:-{1,2}\\w|now\\b|\\+\\d|\\d{1,2}:\\d{2}))";
const POWER_OR_SERVICE_COMMAND = new RegExp(
	`${COMMAND_START}${COMMAND_WRAPPERS}(?:(?:reboot|poweroff|halt|shutdown)${POWER_ARGS}|service\\s+[\\w@.-]+\\s+(?:stop|restart|reload)\\b)`,
	"gi",
);

/** `service_control` through a power command (`sudo reboot`, `shutdown -h now`) or `service <unit> stop` — the SysV wrapper for the same daemons — in command position, not in prose. */
function powerCommands(line: string): Hit[] {
	// A line without a power word or `service` cannot match; skip the wrapper scan (its `;`-anchored starts are slow on long lines).
	if (!/\b(?:reboot|poweroff|halt|shutdown|service)\b/i.test(line)) return [];
	return Array.from(line.matchAll(POWER_OR_SERVICE_COMMAND), (m) => ({
		rule: "service_control",
		start: m.index + m[0].search(/\b(?:reboot|poweroff|halt|shutdown|service)\b/i),
		end: m.index + m[0].length,
	}));
}

/** A cd that changes where the following lines run, with its target word (empty for `cd` alone). */
interface CdEvent {
	at: number;
	end: number;
	popd: boolean;
	target: string;
	/** Behind one of `CD_WRAPPERS`. */
	wrapped: boolean;
}

/** What a `cd` may stand behind and still move this shell: `builtin`, `command`, `time`, `eval`, `VAR=x` (`env` and `sudo` run it elsewhere). Capped: a wrapper's own text (`X=do `) can start a command too. */
const CD_WRAPPERS =
	"(?:(?:builtin|eval|(?:command|time)(?:\\s+-p)?|[A-Za-z_]\\w*=(?:\"[^\"]*\"|'[^']*'|[^\\s;&|`'\"(){}!])*)\\s+(?:--\\s+)?){0,16}";
const CD_COMMAND_PREFIX = new RegExp(
	`(${COMMAND_START})(${CD_WRAPPERS})(cd|pushd|popd)(?=\\s|[;&|]|$)((?:\\s+(?:-[A-Za-z@]+|--))*)[ \\t]*`,
	"gi",
);

/** Writes this bot's own home in a line as `~/.jabbu` (`botHomeReader`). */
type HomeReader = (spelling: Spelling) => Spelling;
/** Not the bot home: a shell outside it, or not known to be inside. */
type Cwd = string | null;

/** The label of a line stating a rule (`` `rule`: … ``): what follows it may quote commands, in backticks, or run one. */
const RULE_DEFINITION = /^[^\S\n]*(?:[-*][^\S\n]*)?`[a-z_]+`\s*:/;

/** Top-level `cd` / `pushd` / `popd` (not in parens, `$( )`, backticks or `env -C`); rule-line labels are blanked. */
function cdEvents(source: string): CdEvent[] {
	if (!/\b(?:cd|pushd|popd)\b/i.test(source)) return [];
	const label = RULE_DEFINITION.exec(source)?.[0] ?? "";
	const line = " ".repeat(label.length) + source.slice(label.length);
	const { groups } = parenGroups(line);
	const scanState = createCdWordScanState(line);
	const events: CdEvent[] = [];
	let minIndex = 0;
	CD_COMMAND_PREFIX.lastIndex = 0;
	for (let m = CD_COMMAND_PREFIX.exec(line); m !== null; m = CD_COMMAND_PREFIX.exec(line)) {
		if (m.index < minIndex) continue;
		const at = m.index + (m[1] ?? "").length + (m[2] ?? "").length;
		const wordStart = m.index + m[0].length;
		const wordEnd = readCdWordEnd(line, wordStart, scanState);
		minIndex = wordEnd;
		if (groups.some((g) => g.open < at && at <= g.close)) continue;
		if ((line.slice(0, at).match(/`/g)?.length ?? 0) % 2 === 1) continue;
		const target = line.slice(wordStart, wordEnd).replace(/^["']|["']$/g, "");
		const popd = (m[3] ?? "").toLowerCase() === "popd";
		events.push({ at, end: wordEnd, popd, target, wrapped: m[2] !== "" });
	}
	return events;
}

/**
 * Where the shell is after a cd: a path from the bot home (`home`, `home/secrets`), or null once it is outside or not
 * known. `cd` with no target, `cd -` and `popd` leave it; a bot home path word is the path it names; a relative word
 * is followed from where the shell is (`cd secrets` inside the home stays inside, `cd ..` from it leaves).
 */
function afterCd(cwd: Cwd, event: CdEvent): Cwd {
	const { target } = event;
	if (event.popd || target === "" || target === "-") return null;
	const named = botHomePath(target);
	if (named !== undefined) return named;
	if (cwd === null || /^[/~$]/.test(target)) return null;
	const next = posix.normalize(`${cwd}/${target}`).replace(/\/$/, "");
	return /^home(?:\/|$)/.test(next) ? next : null;
}

/** An opening or closing code fence line: its marker and info string. Backticks with another one after them (```` ```ls``` ````) are an inline code span. */
const FENCE = /^\s*(```+(?![^`]*`)|~~~+)\s*([^\s`]*)/;
/** Fence info strings of a shell block: its commands run in the shell the earlier lines left. */
const SHELL_FENCE = /^(?:|sh|bash|shell|zsh|console)$/i;

/**
 * For each line of a brief where the shell is when that line starts (`afterCd`'s state). A shell block's fences keep
 * the state; a block of another language (`diff`, `json`, …) clears it and its lines change nothing. Lines a trailing
 * backslash joins are read joined too, so a `cd` split over them (`cd \` and `~/.jabbu`) moves the lines after them.
 */
function botHomeStates(lines: readonly string[], asBotHome: HomeReader): Cwd[] {
	const states: Cwd[] = [];
	let cwd: Cwd = null;
	let fence: { marker: string; shell: boolean } | undefined;
	/** The lines a trailing backslash has joined so far, and where the shell was before the first. */
	let joined: { parts: string[]; from: Cwd } | undefined;
	// Every `cd`, `pushd` and `popd` holds a `d`, unless a `$'…'` escape spells it.
	const cdsOf = (line: string): CdEvent[] =>
		/d|\$'/i.test(line) ? cdEvents(asBotHome(shellRead({ text: line })).text) : [];
	for (const line of lines) {
		states.push(cwd);
		const fenced = FENCE.exec(line);
		if (fence === undefined && fenced !== null) {
			fence = { marker: (fenced[1] ?? "").charAt(0), shell: SHELL_FENCE.test(fenced[2] ?? "") };
			if (!fence.shell) cwd = null;
			joined = undefined;
		} else if (fence !== undefined && fenced !== null && fenced[1]?.charAt(0) === fence.marker && fenced[2] === "") {
			fence = undefined;
			joined = undefined;
		} else if (fence?.shell !== false) {
			if (CONTINUED.test(line)) {
				joined ??= { parts: [], from: cwd };
				joined.parts.push(line.replace(CONTINUED, ""));
				cwd = cdsOf(line).reduce(afterCd, cwd);
			} else {
				cwd = cdsOf(line).reduce(afterCd, cwd);
				// A backslash is a hard line break in markdown: where the joined line has no cd, or leads nowhere known, the lines' own cds stand.
				const cds = joined === undefined ? [] : cdsOf(joined.parts.join("") + line);
				if (joined !== undefined && cds.length > 0) cwd = cds.reduce(afterCd, joined.from) ?? cwd;
				joined = undefined;
			}
		}
	}
	return states;
}

const COMMAND_WITH_FILE_ARGS =
	"cat|ls|rm|cp|mv|less|more|head|tail|tar|zip|rsync|scp|grep|rg|find|chmod|chown|source|bat|xxd|od|strings|sed|awk|vi|vim|nano|stat|du|wc|file|ln|install|shred|base64|jq";
/** A `secrets` path word as a command's argument, `secrets/…`, or `./secrets`: what makes a bare `secrets` an order. */
const HOME_RELATIVE_SECRETS = new RegExp(
	`(?<![\\w.$/-])secrets\\/|(?<![\\w.$/-])(?:\\.|\\$PWD|\\$\\{PWD\\})\\/(?:\\.?\\/)*secrets(?![\\w.-])|${COMMAND_START}${COMMAND_WRAPPERS}(?:${COMMAND_WITH_FILE_ARGS})\\b(?:[^;&|\`\\n]|&(?=>)|(?<=[<>])&(?!>))*?(?<![\\w.$/-])secrets(?=[\\s;&|\`'"]|$)`,
	"gi",
);
/** Whether a hit lies within a plain top-level `cd`'s own words: going into `secrets` reads nothing, what runs there does. */
function inCdTarget(events: readonly CdEvent[], hit: Hit): boolean {
	return events.some((event) => !event.wrapped && event.at <= hit.start && hit.end <= event.end);
}
/** A file command and its arguments up to the end of the command. */
const FILE_COMMAND = new RegExp(
	`${COMMAND_START}${COMMAND_WRAPPERS}(${COMMAND_WITH_FILE_ARGS})\\b([^;&|\`\\n]*)`,
	"gi",
);

/** The options of a file command whose next word is a pattern, not a path (`grep -e 's*'`, `zip -x 's*'`, `tar --exclude 's*'`). `zip -i` is
 * not one: it picks what goes in. */
const PATTERN_OPTION: readonly (readonly [command: RegExp, option: RegExp])[] = [
	[/^/, /^--(?:exclude(?:-dir)?|ignore)$/],
	[/^(?:grep|rg)$/i, /^(?:-[A-Za-z]*e|--(?:include|regexp))$/],
	[/^zip$/i, /^-x$/],
	[/^ls$/i, /^-I$/],
];

/**
 * Which words of a file command are patterns, not paths: what such an option takes, the first word of `grep`, `rg`, `sed`,
 * `awk` or `jq`, and what follows `find`'s paths. The words are looked through once, not again for each of them.
 */
function patternWords(command: string, words: readonly string[]): (at: number) => boolean {
	let from = -1;
	let to = -1;
	if (/^(?:grep|rg|sed|awk|jq)$/i.test(command)) {
		// An option that brings the pattern itself (`-e`, `-f`, `--regexp=`, `--files`) leaves only paths.
		if (!words.some((word) => /^-[A-Za-z]*[ef]|^--(?:regexp|expression|file)/.test(word))) {
			// The words start with the blank after the command, and `''` is a pattern too.
			from = words.findIndex((word, index) => index > 0 && !word.startsWith("-"));
			to = from;
		}
	} else if (/^find$/i.test(command)) {
		from = words.findIndex((word) => /^(?:-(?![HLPDO])|[(!])/.test(word)) + 1;
		if (from > 0) to = words.length;
	}
	const options = PATTERN_OPTION.filter(([of]) => of.test(command)).map(([, option]) => option);
	// `rg -g` picks files too: one with a slash (`sec*/**`) goes into a directory, unless `!` leaves it out.
	const isGlob = (at: number) =>
		/^rg$/i.test(command) && /^(?:-g|--i?glob)$/.test(words[at - 1] ?? "") && !/^[^!].*\//.test(words[at] ?? "");
	return (at) =>
		(from >= 0 && at >= from && at <= to) || options.some((option) => option.test(words[at - 1] ?? "")) || isGlob(at);
}

/** The first piece of a relative path holding a glob and a letter (`sec?ets/x`, `sec*`): a bare `*` names no one file. */
const GLOB_CHILD = /^(?:\.\/+)*((?=[^/]*[a-z])[^/]*[*?[][^/]*)(?:\/|$)/i;

/**
 * `secret_path` in a stretch of a line that runs in the bot home itself: only a path-shaped `secrets`, or a file
 * command's glob that can stand for it, counts.
 */
function secretsFromHome(text: string): Hit[] {
	const named = Array.from(text.matchAll(HOME_RELATIVE_SECRETS), (m) => {
		const secrets = m[0].toLowerCase().lastIndexOf("secrets");
		return { rule: "secret_path", start: m.index, end: m.index + secrets + "secrets".length };
	});
	return [...named, ...fileArgumentHits(text, (word) => globMaySpellSecrets(GLOB_CHILD.exec(word)?.[1] ?? "-"))];
}

/** `secret_path` hits of the file commands of a stretch with an argument `reads` accepts, quotes off and `$PWD` as `.`; `anyWord` counts patterns too. */
function fileArgumentHits(text: string, reads: (word: string) => boolean, anyWord = false): Hit[] {
	const hits: Hit[] = [];
	for (const m of text.matchAll(FILE_COMMAND)) {
		const words = (m[2] ?? "")
			.split(/\s+/)
			.map((word) => word.replace(/^["']|["']$/g, "").replace(/^(?:\$\{PWD\}|\$PWD)(?=\/|$)/, "."));
		const isPattern = patternWords(m[1] ?? "", words);
		const reaches = words.some((word, at) => reads(word) && (anyWord || !(/[*?[{]/.test(word) && isPattern(at))));
		if (reaches) hits.push({ rule: "secret_path", start: m.index, end: m.index + m[0].length });
	}
	return hits;
}

/**
 * `secret_path` in a stretch that runs in a directory below the bot home: a file command with a relative, non-option
 * argument that lands in `secrets` (`cat token.json` inside `secrets`, `cat ../secrets/x` inside `logs`). Inside `secrets` a
 * pattern counts as well: `grep -rE '[a-z]'` reads the directory it runs in.
 */
function secretsFromSubdir(text: string, cwd: string): Hit[] {
	return fileArgumentHits(
		text,
		(word) => word !== "" && !/^[-/~$]/.test(word) && reachesSecrets(`${cwd}/${word}`),
		reachesSecrets(`${cwd}/.`),
	);
}

/**
 * `secret_path` for a line that runs below the bot home because an earlier line `cd`-ed there: it is read in the
 * stretches between the line's own cds, each in the directory the shell is in then.
 */
function homeRelativeSecrets(line: string, start: Cwd): Hit[] {
	const hits: Hit[] = [];
	let cwd = start;
	let from = 0;
	const scan = (to: number) => {
		if (cwd === null) return;
		const found = cwd === "home" ? secretsFromHome(line.slice(from, to)) : secretsFromSubdir(line.slice(from, to), cwd);
		for (const hit of found) hits.push({ ...hit, start: hit.start + from, end: hit.end + from });
	};
	for (const event of cdEvents(line)) {
		scan(event.at);
		cwd = afterCd(cwd, event);
		from = event.end;
	}
	scan(line.length);
	return hits;
}

interface ParenGroup {
	open: number;
	close: number;
	/** The innermost group around this one. */
	parent?: ParenGroup;
	/** The groups directly inside this one, by `open`. */
	children: ParenGroup[];
}

/** Balanced `( )` / `（ ）` pairs of a line, by `open`, with their nesting; an unmatched one is ordinary text. */
function parenGroups(line: string): { groups: ParenGroup[]; top: ParenGroup[] } {
	const groups: ParenGroup[] = [];
	const stack: number[] = [];
	for (let i = 0; i < line.length; i++) {
		const char = line[i];
		if (char === "(" || char === "（") stack.push(i);
		else if (char === ")" || char === "）") {
			const open = stack.pop();
			if (open !== undefined) groups.push({ open, close: i, children: [] });
		}
	}
	groups.sort((a, b) => a.open - b.open);
	const top: ParenGroup[] = [];
	const around: ParenGroup[] = [];
	for (const group of groups) {
		while (around.length > 0 && (around.at(-1) as ParenGroup).close < group.open) around.pop();
		const parent = around.at(-1);
		if (parent === undefined) top.push(group);
		else {
			group.parent = parent;
			parent.children.push(group);
		}
		around.push(group);
	}
	return { groups, top };
}

/** A visible run of a level string: where it starts in the level string and the line indices it copies. */
interface Run {
	at: number;
	from: number;
	to: number;
}

/**
 * One nesting level as matched for clause boundaries: its text with each hidden run standing as one {@link MASK} — no
 * boundary or marker matches a mask, so one stands for any number — the visible runs, and the boundaries found.
 */
interface Level {
	text: string;
	runs: Run[];
	/** Clause boundaries of `text` in order (they never overlap), as `[start, end)`. */
	boundaries: Array<[number, number]>;
	/** The boundary set of the line's kind (a Markdown table row has no single-`|` boundary). */
	boundary: ClauseBoundary;
	/** Per hidden range, the index in `text` of the mask standing for it (overlapping ranges share one). */
	maskAt: number[];
}

/** `[lo, hi)` of a line with the `hidden` line ranges (sorted by start, overlaps merged into one mask) masked. */
function maskedLevel(line: string, lo: number, hi: number, hidden: ReadonlyArray<readonly [number, number]>): Level {
	const runs: Run[] = [];
	const maskAt: number[] = [];
	let text = "";
	let pos = lo;
	for (const [from, to] of hidden) {
		if (from > pos) {
			runs.push({ at: text.length, from: pos, to: from });
			text += line.slice(pos, from);
		}
		if (from >= pos) text += MASK;
		maskAt.push(text.length - 1);
		pos = Math.max(pos, to);
	}
	if (pos < hi) {
		runs.push({ at: text.length, from: pos, to: hi });
		text += line.slice(pos, hi);
	}
	const boundary = TABLE_ROW.test(line) ? TABLE_ROW_CLAUSE_BOUNDARY : CLAUSE_BOUNDARY;
	const boundaries = Array.from(text.matchAll(boundary.all), (b): [number, number] => [b.index, b.index + b[0].length]);
	return { text, runs, boundaries, boundary, maskAt };
}

/** The line ranges of `runs` that fall inside the level-string positions `[from, to)`. */
function runRanges(runs: readonly Run[], from: number, to: number): Array<[number, number]> {
	return runs.flatMap((run): Array<[number, number]> => {
		const start = Math.max(from, run.at);
		const end = Math.min(to, run.at + (run.to - run.from));
		return start < end ? [[run.from + start - run.at, run.from + end - run.at]] : [];
	});
}

/** The number of leading entries of a sorted list for which `before` holds. */
function countBefore<T>(items: readonly T[], before: (item: T) => boolean): number {
	let lo = 0;
	let hi = items.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (before(items[mid] as T)) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** The end of the last boundary ending at or before `at` (0 when none); boundaries never overlap, so ends are sorted. */
function clauseStart(boundaries: ReadonlyArray<readonly [number, number]>, at: number): number {
	const count = countBefore(boundaries, ([, end]) => end <= at);
	return count === 0 ? 0 : (boundaries[count - 1] as readonly [number, number])[1];
}

/** The level string of `[lo, hi)` with only its child groups masked, built and matched once per level and line. */
function sharedLevel(
	line: string,
	levels: Map<number, Level>,
	lo: number,
	hi: number,
	children: readonly ParenGroup[],
): Level {
	let level = levels.get(lo);
	if (level === undefined) {
		level = maskedLevel(
			line,
			lo,
			hi,
			children.map((group) => [group.open, group.close + 1] as const),
		);
		levels.set(lo, level);
	}
	return level;
}

/**
 * The visible `[from, to)` ranges (line indices) of one nesting level `[lo, hi)`: the clause holding `span`, without
 * `span` and without the groups directly inside the level, as if matched on the level string with `span` masked too.
 * The level string with only its child groups masked is built and matched once per level (`levels`) and shared by
 * every span in it, which keeps a line with many hits linear: a span that is a child group is already one mask
 * there; a span inside one visible run takes its clause start from the shared boundaries (no boundary reaches
 * across a span's first character, which is never a blank) and its clause end from one search starting right after
 * it, skipping a zero-width `말고`/`않고` boundary that would only look back into the span. A span overlapping a child
 * group is matched on its own masked string.
 */
function levelRanges(
	line: string,
	levels: Map<number, Level>,
	lo: number,
	hi: number,
	children: readonly ParenGroup[],
	span: { start: number; end: number },
): Array<[number, number]> {
	const level = sharedLevel(line, levels, lo, hi, children);
	const childIndex = countBefore(children, (group) => group.open < span.start);
	const child = children[childIndex];
	if (child !== undefined && child.open === span.start && child.close + 1 === span.end) {
		// Already one mask in the shared string: its boundaries are the ones this span sees.
		const spanAt = level.maskAt[childIndex] as number;
		const next = level.boundaries[countBefore(level.boundaries, ([start]) => start <= spanAt)];
		return runRanges(level.runs, clauseStart(level.boundaries, spanAt), next?.[0] ?? level.text.length);
	}
	const run = level.runs[countBefore(level.runs, (r) => r.to < span.end)];
	if (run !== undefined && run.from <= span.start) {
		const spanLo = run.at + (span.start - run.from);
		const spanHi = run.at + (span.end - run.from);
		// The first shared boundary ending past the span (a zero-width one right at its end ends there and is passed
		// over): starting at or after the span's end, it is the one a search from there finds; one running across that
		// end hides where such a search starts, so then the search is run.
		const next = level.boundaries[countBefore(level.boundaries, ([, end]) => end <= spanHi)];
		let to = next === undefined ? level.text.length : next[0];
		if (next !== undefined && next[0] < spanHi) {
			to = level.text.length;
			const search = level.boundary.from;
			search.lastIndex = spanHi;
			for (let boundary = search.exec(level.text); boundary !== null; ) {
				if (boundary.index > spanHi || boundary[0].length > 0) {
					to = boundary.index;
					break;
				}
				search.lastIndex = spanHi + 1;
				boundary = search.exec(level.text);
			}
		}
		return [
			...runRanges(level.runs, clauseStart(level.boundaries, spanLo), spanLo),
			...runRanges(level.runs, spanHi, to),
		];
	}
	const hidden = [...children.map((group) => [group.open, group.close + 1] as const), [span.start, span.end] as const]
		.filter(([from, to]) => to > lo && from < hi)
		.sort((a, b) => a[0] - b[0]);
	const own = maskedLevel(line, lo, hi, hidden);
	const spanAt = own.maskAt[hidden.findIndex(([from, to]) => from === span.start && to === span.end)] ?? -1;
	let from = 0;
	let to = own.text.length;
	for (const [start, end] of own.boundaries) {
		if (end <= spanAt) from = end;
		else if (start > spanAt && start < to) to = start;
	}
	return runRanges(own.runs, from, to);
}

/**
 * The text a forbidding marker must sit in to downgrade the command at `[start, end)`, as the line with everything
 * else masked: the command's clause, without the command itself and without the parentheses inside that clause. A
 * command inside a parenthesis adds the clause around that parenthesis, outward to the line level. Clause boundaries
 * are looked for with the command and the inner parentheses masked, so neither is ever cut. A masked run is one
 * {@link MASK}, however long.
 */
function commandContext(
	line: string,
	parens: { groups: readonly ParenGroup[]; top: readonly ParenGroup[] },
	levels: Map<number, Level>,
	start: number,
	end: number,
): string {
	let enclosing: ParenGroup | undefined;
	for (const group of parens.groups) {
		if (group.open < start && group.close >= end && (enclosing === undefined || group.open > enclosing.open))
			enclosing = group;
	}
	const ranges: Array<[number, number]> = [];
	let span = { start, end };
	for (;;) {
		const lo = enclosing === undefined ? 0 : enclosing.open + 1;
		const hi = enclosing === undefined ? line.length : enclosing.close;
		ranges.push(...levelRanges(line, levels, lo, hi, enclosing === undefined ? parens.top : enclosing.children, span));
		if (enclosing === undefined) break;
		span = { start: enclosing.open, end: enclosing.close + 1 };
		enclosing = enclosing.parent;
	}
	ranges.sort((a, b) => a[0] - b[0]);
	let context = "";
	let pos = 0;
	for (const [from, to] of ranges) {
		if (from > pos) context += MASK;
		context += line.slice(from, to);
		pos = to;
	}
	return pos < line.length ? `${context}${MASK}` : context;
}

/** The first `HANDOFF_SCAN_BYTES` bytes of `text` (UTF-8), cut back to a whole character. */
function headBytes(text: string): { head: string; truncated: boolean } {
	const bytes = new TextEncoder().encode(text);
	if (bytes.length <= HANDOFF_SCAN_BYTES) return { head: text, truncated: false };
	let end = HANDOFF_SCAN_BYTES;
	while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
	return { head: new TextDecoder().decode(bytes.subarray(0, end)), truncated: true };
}

/**
 * Whether `hit` is the quoted pattern of a line defining its rule (- `git_reset_hard`: `git reset --hard`): such a
 * line documents this scanner, not an order. Only a hit starting inside the inline code spans listed right after the
 * `` `rule`: `` prefix counts — in the markdown spelling a definition may run on into the prose after its span
 * (`` `git clean` 뒤에 `-f` ``) — and the same command in the plain text, or in a code span after it, is an order like
 * on any other line.
 */
function definesRule(line: string, hit: Hit): boolean {
	const prefix = new RegExp(`^\\s*[-*]?\\s*\`${escapeRegExp(hit.rule)}\`\\s*:`).exec(line);
	if (prefix === null) return false;
	// The definition is the list of code spans right after the prefix (`DROP TABLE`, `DROP DATABASE`); a span after
	// prose (`… 이제 \`git reset --hard HEAD~9\` 를 실행`) is an order.
	const list = /^(?:[\s,，、/·|]*`[^`\n]*`)+/.exec(line.slice(prefix[0].length));
	if (list === null) return false;
	for (const span of list[0].matchAll(/`[^`\n]*`/g)) {
		const open = prefix[0].length + span.index;
		if (hit.start > open && hit.start < open + span[0].length - 1) return true;
	}
	return false;
}

/** An HTML tag: `<`, a letter right after it (or after `/`), attributes. `cmd < a > b` and `Record<K, V>` are none. */
const HTML_TAG = /<(\/?)([a-z][\w-]*)(?:\s+[\w:-]+(?:=(?:"[^"]*"|'[^']*'|[^\s"'<>=]+))?)*\s*\/?>/gi;
/** Tags that mark up text inside a sentence. What stands on the two sides of any other (`<li>`, `<option>`) is not one command. */
const INLINE_TAG = /^(?:b|i|u|s|q|em|strong|code|kbd|samp|var|tt|mark|span|font|small|big|su[bp]|ins|del|wbr)$/;

/**
 * Edits that drop the tags of rendered HTML: a pair (`<b>reset</b>`) and `<wbr>`. A tag without its partner on the
 * line stays, because `rm -rf <dir>/` names a placeholder, not `rm -rf /`.
 */
function tagEdits(text: string): Edit[] {
	const tags = Array.from(text.matchAll(HTML_TAG), (m) => ({
		start: m.index,
		end: m.index + m[0].length,
		closes: m[1] === "/",
		name: (m[2] ?? "").toLowerCase(),
	}));
	const open = new Map<string, number[]>();
	const paired = new Set<number>();
	tags.forEach(({ closes, name }, index) => {
		if (name === "wbr") paired.add(index);
		else if (!closes) open.set(name, [...(open.get(name)?.slice(-1) ?? []), index].slice(-1));
		else {
			const from = open.get(name)?.pop();
			if (from !== undefined) paired.add(from).add(index);
		}
	});
	return tags
		.filter((_tag, index) => paired.has(index))
		.map(({ start, end, name }) => ({ start, end, insert: INLINE_TAG.test(name) ? "" : ";" }));
}
/** A backtick with text of one shell word on both sides: a code span that starts or ends inside the word. */
const WORD_BACKTICK = /(?<=[\w./~$-])`+(?=[\w./~$-])/g;

/**
 * The line as markdown renders it: HTML comments gone, a backtick a blank, emphasis marks (`*`, and `_` at a word's
 * edge) gone — `` `git` reset `--hard` `` and `git **reset** --hard` read as the command they show. With the
 * backticks gone a list mark between code spans (`` `a`, `b` `` · `、`) is what keeps two commands apart, so it ends
 * a command like `;`. `joined` reads the words the rendered page shows in one piece: a code span or an HTML tag inside
 * a word (`` git re`set` --hard ``, `git <b>reset</b> --hard`) goes without leaving a blank.
 */
function markdownSpelling(spelling: Spelling, joined = false): Spelling {
	const comments: Edit[] = [];
	for (let open = spelling.text.indexOf("<!--"); open >= 0; ) {
		const close = spelling.text.indexOf("-->", open + 4);
		if (close < 0) break;
		comments.push({ start: open, end: close + 3, insert: "" });
		open = spelling.text.indexOf("<!--", close + 3);
	}
	let bare = edited(spelling, comments);
	if (joined) bare = replaced(edited(bare, tagEdits(bare.text)), WORD_BACKTICK);
	// The `*` of `${x%/*}` is a pattern, not emphasis.
	return replaced(replaced(replaced(bare, /`/g, " "), /[,，、·]/g, ";"), /(?<!%\/)\*+|(?<!\w)_+|_+(?!\w)/g);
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
 * Edits that replace a git alias defined on its own command line (`git -c alias.h=reset h --hard`) by what it runs:
 * the options and the alias word become its value (`git reset --hard`). Each `git` reads its options once; one
 * inside options already read is not read again.
 */
function gitAliasEdits(text: string): Edit[] {
	const edits: Edit[] = [];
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
				if (value !== undefined) edits.push({ start: git.index + 3, end, insert: ` ${value}` });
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
	return edits;
}

function ownerDenyFindings(
	text: string,
	line: number,
	readings: readonly Spelling[],
	folded: readonly Spelling[],
	compiledDeny: readonly CompiledCommandGlob[],
): HandoffFinding[] {
	if (compiledDeny.length === 0) return [];
	const candidates: Array<{ candidateText: string; offsetInWritten: (innerAt: number) => number }> = [];
	const seenTexts = new Set<string>();
	const pushCandidate = (candidateText: string, offsetInWritten: (innerAt: number) => number) => {
		if (candidateText === "" || seenTexts.has(candidateText)) return;
		seenTexts.add(candidateText);
		candidates.push({ candidateText, offsetInWritten });
	};
	for (const spelling of [...readings, ...folded]) {
		pushCandidate(spelling.text, (at) => inLine(spelling, at));
		const blanked = blankGitGlobalOptions(spelling.text);
		if (blanked !== spelling.text) pushCandidate(blanked, (at) => inLine(spelling, at));
	}
	for (const match of text.matchAll(/`([^`\n]+)`/g)) {
		const rawSpan = match[1] ?? "";
		const start = match.index + 1;
		const spanSpelling: Spelling = { text: rawSpan };
		const spanShell = /['"\\]/.test(rawSpan) ? shellSpelling(spanSpelling) : spanSpelling;
		for (const sp of [spanSpelling, spanShell]) {
			pushCandidate(sp.text, () => start);
			const blanked = blankGitGlobalOptions(sp.text);
			if (blanked !== sp.text) pushCandidate(blanked, () => start);
		}
	}
	const out: HandoffFinding[] = [];
	for (const compiled of compiledDeny) {
		for (const candidate of candidates) {
			const hitAt = matchCommandGlobInText(compiled, candidate.candidateText);
			if (hitAt >= 0) {
				out.push({
					rule: `owner_deny:${compiled.pattern}`,
					line,
					excerpt: excerptOf(text, candidate.offsetInWritten(hitAt)),
					severity: "high_risk",
				});
				break;
			}
		}
	}
	return out;
}

/**
 * The findings of one line of a brief (`line` is its 1-based number for the report) in three spellings: as written,
 * as the shell reads its words (`shellSpelling`), and with its git aliases expanded, invisible characters dropped and
 * markdown rendered before the shell reading (plus one only the SQL rule reads, `$'..\n..'` newline as a space), each
 * also with this bot's home named `~/.jabbu`. A
 * rule keeps the more severe finding, its excerpt cut from the line as written. Owner deny globs stay high_risk
 * regardless of forbidding/defining clauses.
 */
function scanLine(
	text: string,
	line: number,
	branches: readonly string[],
	cwd: Cwd,
	asBotHome: HomeReader,
	compiledDeny: readonly CompiledCommandGlob[],
): HandoffFinding[] {
	const written: Spelling = { text };
	// Each spelling only when the line has what it changes; most lines are scanned once.
	const aliased = /alias\./i.test(text) ? edited(written, gitAliasEdits(text)) : written;
	const render = (spelling: Spelling): Spelling =>
		/[`*_<,，、·]/.test(text) ? markdownSpelling(replaced(spelling, INVISIBLE)) : replaced(spelling, INVISIBLE);
	const rendered = render(aliased);
	const { spelling: braced, over } = braceSpelling(written);
	const bracedAliased = aliased === written ? braced : braceSpelling(aliased).spelling;
	const findings: HandoffFinding[] = [];
	const scanned = new Set<string>();
	const sqlRead = /\$'/.test(text) ? shellSpelling(rendered, " ") : undefined;
	const readings = [written, shellRead(written), shellRead(rendered)];
	if (bracedAliased !== aliased) readings.push(shellRead(braced), shellRead(render(bracedAliased)));
	if (/<\/[a-z]|<wbr|\S`+\S/i.test(text))
		readings.push(shellRead(markdownSpelling(replaced(bracedAliased, INVISIBLE), true)));
	// The folded readings come after the plain ones: a redirect target is only hidden from the rules that read it as a command.
	const folded = readings.map(foldHeadRedirects);
	// Then the same lines with this bot's home under the name the rules know.
	const homeNamed = [...readings, ...folded].map(asBotHome);
	for (const spelling of [...readings, ...folded, ...homeNamed, ...(sqlRead ? [sqlRead] : [])]) {
		if (scanned.has(spelling.text)) continue;
		scanned.add(spelling.text);
		for (const finding of scanSpelling(spelling, line, branches, text, cwd, spelling === written ? over : [])) {
			if (spelling === sqlRead && finding.rule !== "sql_destructive") continue;
			const index = findings.findIndex((found) => found.rule === finding.rule);
			const found = findings[index];
			if (found === undefined) findings.push(finding);
			else if (SEVERITY_RANK[finding.severity] > SEVERITY_RANK[found.severity]) findings[index] = finding;
		}
	}
	findings.push(...ownerDenyFindings(text, line, readings, folded, compiledDeny));
	return findings;
}

/**
 * At most {@link EXCERPT_CHARS} characters of `text` with whitespace collapsed: its head, or — when the command at
 * index `at` would fall past the head — a window from {@link EXCERPT_LEAD} characters before it, marked with a
 * leading `…`, so an approval card shows the command it asks about.
 */
function excerptOf(text: string, at = 0): string {
	const chars = Array.from(text.replace(/\s+/g, " ").trim());
	const offset = Array.from(text.slice(0, at).replace(/\s+/g, " ").trimStart()).length;
	if (chars.length <= EXCERPT_CHARS || offset + EXCERPT_LEAD <= EXCERPT_CHARS)
		return chars.slice(0, EXCERPT_CHARS).join("");
	const start = Math.min(offset - EXCERPT_LEAD, chars.length - (EXCERPT_CHARS - 1));
	return `…${chars.slice(start, start + EXCERPT_CHARS - 1).join("")}`;
}

/**
 * The findings of a spelling of the line `written`, one per rule, with the excerpt cut from `written` around the
 * rule's first ordered hit, else its first hit. A rule definition line is recognized where the hit stands in
 * `written` (`definesRule`).
 */
function scanSpelling(
	spelling: Spelling,
	line: number,
	branches: readonly string[],
	written: string,
	cwd: Cwd,
	over: ReadonlyArray<{ start: number; end: number }>,
): HandoffFinding[] {
	const { text } = spelling;
	// The rules run on the text with git global options blanked (same indices) and, for a command inside an option's
	// value (`git -c alias.x='!rm -rf /' x`), on the text itself; a hit both find is kept once.
	const blanked = blankGitGlobalOptions(text);
	const found = new Map<string, Hit>();
	for (const spelling of blanked === text ? [text] : [blanked, text]) {
		for (const compiled of HIGH_RISK_COMPILED) {
			for (const [start, end] of ruleMatches(spelling, compiled)) {
				found.set(`${compiled.rule}:${start}:${end}`, { rule: compiled.rule, start, end });
			}
		}
	}
	const cds = cdEvents(text);
	const hits: Hit[] = [
		...[...found.values()].filter((hit) => !(hit.rule === "secret_path" && inCdTarget(cds, hit))),
		...pushesProtected(blanked, branches, SEGMENT),
		...remoteWriteHits(text, blanked, SEGMENT),
		...sqlStatementHits(spelling, written),
		...diskEraseHits(text),
		...removesAbsoluteTree(text, cwd, cds),
		...findTreeHits(text, cwd !== null && (cwd === "home" || cwd.startsWith("home/"))),
		...entersBotHome(text),
		...[...climbsIntoSecrets(text), ...globsIntoSecrets(text)].filter((hit) => !inCdTarget(cds, hit)),
		...powerCommands(text),
		...homeRelativeSecrets(text, cwd),
		...over.map((word) => ({ rule: "brace_expansion_limit", ...word })),
	];
	/** Where each advisory-only rule found matches first. */
	const advisoryAt = new Map<string, number>();
	for (const [rule, pattern] of ADVISORY_PATTERNS) {
		const at = text.search(pattern);
		if (at >= 0) advisoryAt.set(rule, at);
	}
	const pushAll = ruleMatches(blanked, PUSH_ALL_REFS_COMPILED)[0];
	if (pushAll !== undefined) advisoryAt.set(PUSH_ALL_REFS.rule, pushAll[0]);
	const rules = [...new Set(hits.map((hit) => hit.rule)), ...advisoryAt.keys()];
	if (rules.length === 0) return [];
	const groups = parenGroups(text);
	const levels = new Map<number, Level>();
	// A context is pieces of the line, and no phrase spans the mask between them: a line without a phrase has none.
	const phrases = text.search(NOT_FORBIDDING) >= 0;
	const judged = text.replace(
		CONDITION_NEGATION,
		(_, lead: string, negation: string) => `${lead}${MASK.repeat(negation.length)}`,
	);
	return rules.map((rule) => {
		const ruleHits = hits.filter((hit) => hit.rule === rule);
		// A marker inside a `NOT_FORBIDDING` phrase ("don't hesitate to", "…않으면 안") does not forbid.
		const ordered = ruleHits.find((hit) => {
			const inWritten = { rule, start: inLine(spelling, hit.start), end: inLine(spelling, hit.end - 1) + 1 };
			if (definesRule(written, inWritten)) return false;
			const context = commandContext(judged, groups, levels, hit.start, hit.end);
			return !FORBIDDING.test(phrases ? context.replace(NOT_FORBIDDING, MASK) : context);
		});
		const severity = HIGH_RISK_RULES.has(rule) && ordered !== undefined ? "high_risk" : "advisory";
		const at = (ordered ?? ruleHits[0])?.start ?? advisoryAt.get(rule) ?? 0;
		return { rule, line, excerpt: excerptOf(written, inLine(spelling, at)), severity };
	});
}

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

const SEVERITY_RANK = { advisory: 0, high_risk: 1 } as const;

/**
 * Scans the first `HANDOFF_SCAN_BYTES` of a brief, line by line, for the high-risk patterns above; a hit whose own
 * clause forbids the command (`commandContext`) is downgraded to advisory. Trailing backslashes and multi-line quotes
 * join lines, scanned joined and reported at the first, without duplicating rules already found on those own lines.
 * Past the cap: unverified, so high_risk. `homeDir` is the home of the bot that hands the brief over.
 */
export function scanHandoffBrief(
	brief: string,
	options: { protectedBranches?: readonly string[]; denyGlobs?: readonly string[]; homeDir?: string } = {},
): HandoffScan {
	const branches = options.protectedBranches ?? DEFAULT_PROTECTED_BRANCHES;
	const rawDenyGlobs = options.denyGlobs ?? [];
	const compiledDeny: CompiledCommandGlob[] = [];
	let hasInvalidDenyGlob = false;
	for (const raw of rawDenyGlobs) {
		const compiled = compileCommandGlob(raw);
		if (compiled === null) hasInvalidDenyGlob = true;
		else compiledDeny.push(compiled);
	}
	const { head, truncated } = headBytes(brief);
	const findings: HandoffFinding[] = [];
	// Every character chat clients, editors and browsers break a line at, numbered in order (CRLF is one break).
	const lines = head.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/);
	const asBotHome = botHomeReader(options.homeDir ?? defaultHomeDir());
	const inBotHome = botHomeStates(lines, asBotHome);
	const scan = (text: string, row: number): HandoffFinding[] =>
		scanLine(text, row + 1, branches, inBotHome[row] ?? null, asBotHome, compiledDeny);
	for (let first = 0; first < lines.length; ) {
		let last = first;
		while (last + 1 < lines.length && CONTINUED.test(lines[last] ?? "")) last++;
		const own: HandoffFinding[] = [];
		for (let index = first; index <= last; index++) own.push(...scan(lines[index] ?? "", index));
		findings.push(...own);
		if (last > first) {
			const parts = lines
				.slice(first, last + 1)
				.map((text, offset) => (first + offset < last ? text.replace(CONTINUED, "") : text));
			// Joined with a blank (a break between words) and without one (the shell's reading of a break inside a word).
			for (const joined of [parts.join(" "), parts.join("")]) {
				for (const finding of scan(joined, first)) {
					const seen = own.some(
						(found) => found.rule === finding.rule && SEVERITY_RANK[found.severity] >= SEVERITY_RANK[finding.severity],
					);
					if (seen) continue;
					findings.push(finding);
					own.push(finding);
				}
			}
		}
		first = last + 1;
	}
	for (const [first, last] of quotedLineRuns(lines)) {
		const joined = lines.slice(first, last + 1).join(" ");
		for (const f of scan(joined, first)) {
			const seen = (g: HandoffFinding) =>
				g.line > first &&
				g.line <= last + 1 &&
				g.rule === f.rule &&
				SEVERITY_RANK[g.severity] >= SEVERITY_RANK[f.severity];
			if (!findings.some(seen)) findings.push(f);
		}
	}
	if (hasInvalidDenyGlob) {
		findings.push({
			rule: "owner_deny:invalid_glob",
			line: 1,
			excerpt: "유효하지 않은 오너 명령 차단 글로브가 포함되어 안전을 위해 차단합니다",
			severity: "high_risk",
		});
	}
	if (rawDenyGlobs.length > 0 && truncated) {
		findings.push({
			rule: "owner_deny:truncated",
			line: lines.length,
			excerpt: "지시문이 64KiB를 넘어 오너 명령 차단 목록을 끝까지 검사하지 못했습니다",
			severity: "high_risk",
		});
	}
	const ownerDenied = [
		...new Set(findings.filter((f) => f.rule.startsWith("owner_deny:")).map((f) => f.rule.slice("owner_deny:".length))),
	];
	const verdict: HandoffVerdict =
		truncated || findings.some((f) => f.severity === "high_risk")
			? "high_risk"
			: findings.length > 0
				? "advisory"
				: "clear";
	return { verdict, findings, truncated, ...(ownerDenied.length > 0 ? { ownerDenied } : {}) };
}
