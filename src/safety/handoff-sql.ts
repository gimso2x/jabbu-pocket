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

/**
 * `sql_destructive` hits of a spelling of the line `written`: the statement carries a SQL keyword (`CASCADE`, `RESTART IDENTITY`),
 * is in capitals and ends (`;`, a quote), or stands alone as a statement: from the line's head, a quote or a `;` to a `;`, or
 * to the closing quote of a SQL client's argument (`git commit -m "truncate output"` is a title). A `;` the markdown reading
 * made of a comma ends nothing.
 */
export function sqlStatementHits(spelling: Spelling, written: string): SqlHit[] {
	const { text } = spelling;
	const isSemicolon = (at: number): boolean =>
		text[at] === ";" && !/[,，、·]/.test(written.charAt(inLine(spelling, at)));
	const hits: SqlHit[] = [];
	for (const match of text.matchAll(STATEMENT)) {
		const [whole, verb = "", tail = ""] = match;
		const end = match.index + whole.length;
		if (tail === ";" && !isSemicolon(end - 1)) continue;
		if (!/^\w/.test(tail)) {
			const before = text.slice(0, match.index).trimEnd();
			const alone = before === "" || /['"`]$/.test(before) || isSemicolon(before.length - 1);
			const ends = tail === ";" || (tail !== "" && SQL_CLIENT.test(before));
			const statement =
				verb === verb.toUpperCase() ? alone || tail !== "" : alone && ends && verb === verb.toLowerCase();
			if (!statement) continue;
		}
		hits.push({ rule: "sql_destructive", start: match.index, end });
	}
	return hits;
}
