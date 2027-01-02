/**
 * 한 줄의 셸 표기 변환. ANSI-C 쿼팅(`$'...'`), 인용 분할(`r""m`), 이스케이프된 따옴표·경로 구분자(`\"`, `\/`)를
 * 실제 셸 실행 표기로 환원한다.
 */

const ANSI_C_QUOTE = /\$'((?:\\.|[^'\\])*)'/g;
const ANSI_C_ESCAPE = /\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[0-7]{1,3}|c[@-_a-z]|[\s\S])/g;
/** 개행·복귀 문자는 명령 경계로 읽는다. */
const NEWLINE = " ; ";

function decodeCodePoint(cp: number): string {
	if (cp === 0x0a || cp === 0x0d) return NEWLINE;
	if (cp === 0x09) return " ";
	if (cp < 0x20 || cp === 0x7f || cp > 0x10ffff) return "";
	return String.fromCodePoint(cp);
}

function decodeAnsiCBody(body: string): string {
	return body.replace(ANSI_C_ESCAPE, (_whole, esc: string) => {
		if (esc === "n" || esc === "r") return NEWLINE;
		if (esc === "t") return " ";
		if (esc === "\\") return "\\";
		if (esc === "'") return "'";
		if (esc === '"') return '"';
		if (/^[abeEfv]$/.test(esc)) return "";
		if (esc.length === 2 && esc.startsWith("c")) return decodeCodePoint(esc.charCodeAt(1) & 0x1f);
		// A bare `x`, `u` or `U` is an escape with no digits (`\xZZ`): not a code point, like any other unknown escape.
		if (esc.length > 1 && /^[xuU]/.test(esc)) return decodeCodePoint(Number.parseInt(esc.slice(1), 16));
		if (/^[0-7]{1,3}$/.test(esc)) return decodeCodePoint(Number.parseInt(esc, 8) & 0xff);
		return esc;
	});
}

/**
 * `${JABBU_HOME}` with a default (`:-…`, `-…`, `:=…`, `:?…`, one `${…}` inside it included) or a trailing slash cut
 * (`%/`): still the bot home. A cut of a path piece (`%…`, `#…`) and `:+…` name another path, so they stay as
 * written.
 */
const BOT_HOME_EXPANSION = /\$\{JABBU_HOME(?::?[-=?](?:[^{}\n]|\$\{[^{}\n]*\})*|%{1,2}\/)\}/gi;

/**
 * The line as the shell reads its words:
 * 1) `$'...'` ANSI-C 쿼팅을 디코딩한다(`\n`·`\r`은 명령 경계 `;`로 분리).
 * 2) 이스케이프된 따옴표(`\"`, `\'`)를 해제한다.
 * 3) 공백·역따옴표 없는 인용 구간(`'--hard'`, `r""m`, `s'ec'rets`)의 따옴표를 걷어낸다.
 *    단어 안에 따옴표 하나만 있는 축약형(`don't`)은 짝이 없어 보존된다.
 * 4) 단어 문자·`/`·`-` 앞의 역슬래시(`\/etc`, `\--hard`)를 해제한다.
 * 5) 봇 홈을 가리키는 `${JABBU_HOME:-…}`·`${JABBU_HOME%/}`를 `${JABBU_HOME}`으로 접는다.
 */
export function shellSpelling(text: string): string {
	return text
		.replace(ANSI_C_QUOTE, (_whole, body: string) => decodeAnsiCBody(body))
		.replace(/\\(?=['"])/g, "")
		.replace(/(['"])([^'"\s`]*)\1/g, "$2")
		.replace(/\\(?=[\w/-])/g, "")
		.replace(BOT_HOME_EXPANSION, () => `\${JABBU_HOME}`);
}

/** `shellSpelling` of a text that has something for it to change. */
export function shellRead(text: string): string {
	return /['"\\]|\$\{JABBU_HOME[^\w}]/i.test(text) ? shellSpelling(text) : text;
}

/** Most words one shell word may expand to, most brace groups read in it, and most characters a line's expansions may add. */
const BRACE_WORDS = 64;
const BRACE_GROUPS = 16;
const BRACE_CHARS = 65536;
/** An innermost `{a,b}`; `{a}` and `{}` are not expanded by the shell either. */
const BRACE_GROUP = /\{([^{},]*,[^{}]*)\}/g;
/** What a `{…}` of JSON or code holds and a shell brace list does not: `"key":`, or a bare `key:` in front of the first value or of a string or array. */
const OBJECT_LITERAL = /(?:^|,)(?:"[^"]*"|'[^']*'):|^[\w$]+:|,[\w$]+:["'[]/;
/** Stand-ins for the braces and commas of a word that quotes, a backslash or `${…}` keep from expanding. */
const KEPT = { "{": "\ue000", "}": "\ue001", ",": "\ue002" } as const;
const KEPT_BACK: Readonly<Record<string, string>> = { "\ue000": "{", "\ue001": "}", "\ue002": "," };

/** The words the shell expands `word` to, `undefined` when it has no brace list or is past the caps above. What it writes on the way is taken off `room`. */
function braceWords(word: string, room: { chars: number }): string[] | undefined {
	const masked = word.replace(/(["'])[^"']*\1|\\.|\$\{[^{}]*\}/g, (kept) =>
		kept.replace(/[{},]/g, (ch) => KEPT[ch as keyof typeof KEPT]),
	);
	let words = [masked];
	for (let round = 0; ; round++) {
		const next = new Set<string>();
		let expanded = false;
		for (const w of words) {
			const group = [...w.matchAll(BRACE_GROUP)].find((m) => !OBJECT_LITERAL.test(m[1] ?? ""));
			const alternatives = group === undefined ? [w] : (group[1] ?? "").split(",");
			if (group !== undefined) expanded = true;
			for (const alternative of alternatives) {
				const made =
					group === undefined
						? alternative
						: w.slice(0, group.index) + alternative + w.slice(group.index + group[0].length);
				if (next.has(made)) continue;
				next.add(made);
				if (!expanded) continue;
				room.chars -= made.length;
				if (next.size > BRACE_WORDS || room.chars < 0) return undefined;
			}
		}
		if (!expanded) break;
		if (round >= BRACE_GROUPS) return undefined;
		words = [...next];
	}
	if (words.length === 1 && words[0] === masked) return undefined;
	return words.map((w) => w.replace(/[\ue000-\ue002]/g, (ch) => KEPT_BACK[ch] ?? ch));
}

/**
 * The line with each shell word's brace list written out in its place (`rm -rf {/a,/b}` → `rm -rf /a /b`), word by
 * word: the lists of two words are never multiplied, and a word past the caps stays as written. A `{…}` with a blank
 * in it (prose, JSON, code), or behind `import`, `const`, `=` and the like, is no shell word and stays.
 */
export function braceSpelling(text: string): string {
	const room = { chars: BRACE_CHARS };
	let before = "";
	return text.replace(/[;&|`]|[^\s;&|`()]+/g, (word) => {
		const declared = word.startsWith("{") && /^(?:import|export|default|return|type|const|let|var|=)$/.test(before);
		before = word;
		if (declared || !word.includes("{") || !word.includes(",")) return word;
		return braceWords(word, room)?.join(" ") ?? word;
	});
}
