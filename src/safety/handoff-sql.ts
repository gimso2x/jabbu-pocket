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
/** A text about SQL, not a statement: "the TRUNCATE statement; …", "DROP SCHEMA support". */
const SQL_NOUN = /^(?:truncate|drop\s+schema)\s+(?:statement|privilege|support|mode|trigger|command|syntax)\W*$/i;
/** After a statement's end: nothing, the closing quote, a comment or the next statement. Prose goes on with words. */
const STATEMENT_FOLLOWS =
	/^\s*(?:$|['"`)#]|--|(?:begin|commit|end|select|insert|update|delete|truncate|drop|create|alter|vacuum|analyze)\b)/i;

/**
 * `sql_destructive` hits of a spelling of the line `written`. A SQL keyword after the names (`CASCADE`, `RESTART IDENTITY`) makes a
 * statement, unless it stands amid prose. Without one, capitals need a `;` or a quote after the names, or a line of their own;
 * small letters read as English, so they must stand alone: from the line's head, a quote or a `;` to a `;` that no prose follows,
 * or anything a SQL client is given (`git commit -m "truncate output"` is a title). A `;` that a reading put for a comma or a
 * tag ends nothing.
 */
export function sqlStatementHits(spelling: Spelling, written: string): SqlHit[] {
	const { text } = spelling;
	const isSemicolon = (at: number): boolean => text[at] === ";" && /[;$\\]/.test(written.charAt(inLine(spelling, at)));
	const client = text.search(SQL_CLIENT);
	const hits: SqlHit[] = [];
	for (const match of text.matchAll(STATEMENT)) {
		const [whole, verb = "", tail = ""] = match;
		const end = match.index + whole.length;
		if (tail === ";" && !isSemicolon(end - 1)) continue;
		let before = match.index - 1;
		while (/\s/.test(text.charAt(before))) before--;
		const alone = before < 0 || /['"`]/.test(text.charAt(before)) || isSemicolon(before);
		const given = client >= 0 && client < match.index;
		const after = text.slice(end, end + 40);
		if (SQL_NOUN.test(whole) && !(alone && tail !== "" && (given || (tail === ";" && after.trim() === "")))) continue;
		const capitals = verb === verb.toUpperCase();
		let statement: boolean;
		if (/^\w/.test(tail)) statement = capitals || alone || given || !/^\s+(?!cascade|restrict)[a-z]/i.test(after);
		else if (capitals) statement = alone || tail !== "";
		else if (tail === ";")
			statement = alone && (given || (verb === verb.toLowerCase() && STATEMENT_FOLLOWS.test(after)));
		else statement = alone && given && tail !== "";
		if (statement) hits.push({ rule: "sql_destructive", start: match.index, end });
	}
	return hits;
}
