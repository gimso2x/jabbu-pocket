/**
 * SQL rules for `handoff-risk.ts` whose first words are also ordinary English or a shell command: `TRUNCATE users;` without
 * its optional `TABLE`, and `DROP SCHEMA public CASCADE`. Unix `truncate` always takes an option (`truncate -s 0 app.log`) and
 * prose goes on after the name (`truncate output longer than 80 columns`), so a hit needs what ends such a statement.
 */

import { inLine, type Spelling } from "./shell-spelling";

export interface SqlHit {
	rule: string;
	start: number;
	end: number;
}

/** A SQL name: bare, `"quoted"`, backtick-quoted or `[bracketed]`; a schema-qualified one is two of them joined by `.`. */
export const SQL_NAME = '(?:\\w+|"[^"]+"|`[^`]+`|\\[[^\\]]+\\])';
/** The same, each capped: a line of unclosed quotes is not read to its end from each statement word. */
const CAPPED_NAME = SQL_NAME.replaceAll("]+", "]{1,128}");
const NAME_PATH = `(?:${CAPPED_NAME}\\.){0,2}${CAPPED_NAME}`;
const STATEMENT = new RegExp(
	`\\b(truncate|drop\\s+schema)\\s+(?:(?:only|if\\s+exists)\\s+)?${NAME_PATH}(?:\\s*,\\s*${NAME_PATH}){0,32}\\s*(cascade\\b|restrict\\b|(?:restart|continue)\\s+identity\\b|[;'"\`]|$)`,
	"gi",
);

/** Commands that run a quoted SQL statement. */
const SQL_CLIENT = /\b(?:psql|mysql|mariadb|sqlcmd|duckdb|clickhouse-client|cockroach)\b/i;
/** What a text about SQL says after the verb: "the TRUNCATE statement; …", "DROP SCHEMA support". */
const SQL_NOUN = /\s(?:statement|privilege|support|mode|trigger|command|syntax)\W*$/i;
/** After a statement's end: nothing, the closing quote, a comment or the next statement. Prose goes on with words. */
const STATEMENT_FOLLOWS =
	/^\s*(?:$|['"`)#]|--|(?:begin|commit|end|select|insert|update|delete|truncate|drop|create|alter|vacuum|analyze)\b)/i;

/**
 * `sql_destructive` hits of a spelling of the line `written`. In capitals the statement needs a SQL keyword (`CASCADE`, `RESTART
 * IDENTITY`), a `;` or a quote after its names, or a line of its own. In small letters it reads as English, so it must also stand
 * alone: from the line's head, a quote or a `;` to a `;` that no prose follows, or to the closing quote of a SQL client's
 * argument (`git commit -m "truncate output"` is a title). A `;` that a reading put for a comma or a tag ends nothing.
 */
export function sqlStatementHits(spelling: Spelling, written: string): SqlHit[] {
	const { text } = spelling;
	const isSemicolon = (at: number): boolean => text[at] === ";" && /[;$\\]/.test(written.charAt(inLine(spelling, at)));
	const client = text.search(SQL_CLIENT);
	const hits: SqlHit[] = [];
	for (const match of text.matchAll(STATEMENT)) {
		const [whole, verb = "", tail = ""] = match;
		const end = match.index + whole.length;
		if (SQL_NOUN.test(whole) || (tail === ";" && !isSemicolon(end - 1))) continue;
		let before = match.index - 1;
		while (/\s/.test(text.charAt(before))) before--;
		const alone = before < 0 || /['"`]/.test(text.charAt(before)) || isSemicolon(before);
		const keyword = /^\w/.test(tail);
		const after = text.slice(end, end + 40);
		const inCapitals = verb === verb.toUpperCase() && (alone || tail !== "");
		const inSmall =
			verb === verb.toLowerCase() &&
			((keyword && !/^\s+[a-z]/i.test(after)) ||
				(alone && tail === ";" && STATEMENT_FOLLOWS.test(after)) ||
				(alone && /^['"`]$/.test(tail) && client >= 0 && client < match.index));
		if (inCapitals || inSmall) hits.push({ rule: "sql_destructive", start: match.index, end });
	}
	return hits;
}
