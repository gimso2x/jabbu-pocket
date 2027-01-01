import type { Database } from "bun:sqlite";

export type Cell = string | number | null;
type Raw = Record<string, Cell>;

/** How one column maps between its stored cell and the row's value. */
export interface Col<T> {
	/** The SQL name when it is not the key in snake_case. */
	readonly name?: string | undefined;
	/** Its declaration, for a table whose `CREATE TABLE` is generated ({@link Table.create}). */
	readonly ddl?: string | undefined;
	/** `cell` is null on a handle that lacks the column (a read-only ledger the daemon has not migrated yet). */
	read(cell: Cell, raw: Raw): T;
	write(value: T): Cell;
}

/** A column stored as it is; `or` replaces NULL. */
export const col = <T extends Cell>(ddl?: string, or: Cell = null): Col<T> => ({
	ddl,
	read: (cell) => (cell ?? or) as T,
	write: (value) => value,
});
/** A 0/1 column. */
export const flag: Col<boolean> = {
	ddl: "INTEGER NOT NULL DEFAULT 0",
	read: (cell) => cell === 1,
	write: (value) => (value ? 1 : 0),
};
/** A JSON text column, stored under `name` when the key is not its SQL name. */
export const json = <T>(name?: string, ddl = "TEXT NOT NULL"): Col<T> => ({
	name,
	ddl,
	read: (cell) => JSON.parse(cell as string) as T,
	write: (value) => JSON.stringify(value),
});
/** A JSON list column whose empty list is NULL. */
export const jsonList: Col<string[]> = {
	ddl: "TEXT",
	read: (cell) => (cell ? (JSON.parse(cell as string) as string[]) : []),
	write: (value) => (value.length === 0 ? null : JSON.stringify(value)),
};

// biome-ignore lint/suspicious/noExplicitAny: a column map holds columns of any value type
export type Cols = Record<string, Col<any>>;
type Value<C> = C extends Col<infer T> ? T : never;
/** A column that is written and filtered on but left out of the rows read. */
interface Hidden {
	readonly hidden: true;
}
export const hidden = <T>(col: Col<T>): Col<T> & Hidden => ({ ...col, hidden: true });
/** The row a table's columns read into. */
export type RowOf<T> =
	T extends Table<infer C> ? { [K in keyof C as C[K] extends Hidden ? never : K]: Value<C[K]> } : never;
/** A table's rows on one connection (what `on` returns). */
export type RowsOf<T> = T extends Table<infer C> ? Rows<C> : never;
/**
 * Column = value (`null`: IS NULL, a list: IN). `undefined` is no filter in a read and an error in a write, and so is
 * a filter with no column at all.
 */
export type Where<C> = { [K in keyof C]?: Value<C[K]> | readonly Value<C[K]>[] | undefined };
/** A new row's values; `undefined` leaves the column to its default. */
export type NewValues<C> = { [K in keyof C]?: Value<C[K]> | undefined };
/** New values of a stored row; `undefined` leaves the column alone, `expr` is SQL over the row. */
export type Values<C> = { [K in keyof C]?: Value<C[K]> | Expr | undefined };
/** What can be written to a table's rows. */
export type ValuesOf<T> = T extends Table<infer C> ? Values<C> : never;

class Expr {
	constructor(readonly sql: string) {}
}
/** A value computed by SQLite from the row being written (`attempts + 1`). */
export const expr = (sql: string): Expr => new Expr(sql);

const snake = (key: string): string => key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

/** Inserts `values` (keys in camelCase, `undefined` left out) and returns the stored row; null when `conflict` skipped it. */
export function insertInto(
	db: Database,
	table: string,
	values: Record<string, Cell | undefined>,
	conflict = "",
): Raw | null {
	const set = Object.entries(values).filter((entry): entry is [string, Cell] => entry[1] !== undefined);
	const names = set.map(([key]) => snake(key)).join(", ");
	const marks = set.map(() => "?").join(", ");
	return db
		.query(`INSERT INTO ${table} (${names}) VALUES (${marks}) ${conflict} RETURNING *`)
		.get(...set.map(([, value]) => value)) as Raw | null;
}

/** `insertInto` that replaces every other column of the row already stored under `keys`. */
export function upsertInto(db: Database, table: string, keys: string[], values: Record<string, Cell>): void {
	const rest = Object.keys(values).filter((key) => !keys.includes(key));
	const set = rest.map((key) => `${snake(key)} = excluded.${snake(key)}`).join(", ");
	insertInto(db, table, values, `ON CONFLICT(${keys.map(snake).join(", ")}) DO UPDATE SET ${set}`);
}

/**
 * One table described once: its columns give the row type, the mapping both ways and every statement's column list.
 * A `tail` is SQL appended after the column filters (`AND expires_at > ? ORDER BY id`), with its own parameters.
 */
export class Table<C extends Cols> {
	readonly #columns: Map<string, { sql: string; col: Col<unknown> }>;
	readonly #read: Array<[string, string, Col<unknown>]>;

	constructor(
		readonly name: string,
		columns: C,
	) {
		const named = Object.entries(columns) as Array<[string, Col<unknown>]>;
		this.#columns = new Map(named.map(([key, c]) => [key, { sql: c.name ?? snake(key), col: c }]));
		this.#read = named.filter(([, c]) => !("hidden" in c)).map(([key, c]) => [key, c.name ?? snake(key), c]);
	}

	/** A `SELECT *` row as the table's row type. */
	readonly row = (raw: object): RowOf<Table<C>> => {
		const cells = raw as Raw;
		const row: Record<string, unknown> = {};
		for (const [key, sql, c] of this.#read) row[key] = c.read(cells[sql] ?? null, cells);
		return row as RowOf<Table<C>>;
	};

	on(db: Database): Rows<C> {
		return new Rows(db, this);
	}

	/** Every column as `[name, declaration]`, in table order. */
	get declared(): Array<readonly [string, string]> {
		return [...this.#columns.values()].map(({ sql, col }) => [sql, col.ddl ?? ""] as const);
	}

	/** The `CREATE TABLE` statement; `later` columns are left to the migration that adds them. */
	create(later: readonly string[] = [], constraint?: string): string {
		const lines = this.declared.filter(([name]) => !later.includes(name)).map((column) => `\t${column.join(" ")}`);
		if (constraint !== undefined) lines.push(`\t${constraint}`);
		return `CREATE TABLE IF NOT EXISTS ${this.name} (\n${lines.join(",\n")}\n);`;
	}

	column(key: string): { sql: string; col: Col<unknown> } {
		const found = this.#columns.get(key);
		if (found === undefined) throw new Error(`${this.name} has no column ${key}`);
		return found;
	}
}

/** The rows of one {@link Table} on one connection. */
export class Rows<C extends Cols> {
	readonly #db: Database;
	readonly #table: Table<C>;

	constructor(db: Database, table: Table<C>) {
		this.#db = db;
		this.#table = table;
	}

	#where(where: Where<C>, write: boolean): { sql: string; params: Cell[] } {
		const params: Cell[] = [];
		const terms = Object.entries(where).flatMap(([key, value]) => {
			// A filter lost on the way must not widen an UPDATE to the whole table.
			if (value === undefined && write) throw new Error(`${this.#table.name}.${key}: undefined in a write filter`);
			if (value === undefined) return [];
			const { sql, col } = this.#table.column(key);
			if (value === null) return [`${sql} IS NULL`];
			const list = Array.isArray(value) ? value : [value];
			params.push(...list.map((v) => col.write(v)));
			return [Array.isArray(value) ? `${sql} IN (${list.map(() => "?").join(",")})` : `${sql} = ?`];
		});
		if (write && terms.length === 0) throw new Error(`${this.#table.name}: a write needs a filter`);
		return { sql: terms.join(" AND ") || "1", params };
	}

	#select<T>(what: string, where: Where<C>, tail: string, more: Cell[]): T[] {
		const { sql, params } = this.#where(where, false);
		return this.#db
			.query(`SELECT ${what} FROM ${this.#table.name} WHERE ${sql} ${tail}`)
			.all(...params, ...more) as T[];
	}

	list(where: Where<C> = {}, tail = "", ...more: Cell[]): RowOf<Table<C>>[] {
		return this.#select<object>("*", where, tail, more).map(this.#table.row);
	}

	/** The first row `list` would give. */
	get(where: Where<C>, tail = "", ...more: Cell[]): RowOf<Table<C>> | undefined {
		return this.list(where, `${tail} LIMIT 1`, ...more)[0];
	}

	has(where: Where<C>, tail = "", ...more: Cell[]): boolean {
		const { sql, params } = this.#where(where, false);
		const found = `SELECT 1 WHERE EXISTS (SELECT 1 FROM ${this.#table.name} WHERE ${sql} ${tail})`;
		return this.#db.query(found).get(...params, ...more) !== null;
	}

	count(where: Where<C> = {}, tail = "", ...more: Cell[]): number {
		return this.#select<{ n: number }>("COUNT(*) AS n", where, tail, more)[0]?.n ?? 0;
	}

	/** One column (or SQL expression) of the matching rows. */
	pluck<T extends Cell = string>(what: string, where: Where<C>, tail = "", ...more: Cell[]): T[] {
		return this.#select<{ v: T }>(`${what} AS v`, where, tail, more).map((row) => row.v);
	}

	/** Each value of a text column among the matching rows once, sorted. */
	distinct(what: string, where: Where<C>, tail = "", ...more: Cell[]): string[] {
		return this.pluck(`DISTINCT ${what}`, where, `${tail} ORDER BY ${what}`, ...more);
	}

	/** The stored row, or undefined when `conflict` (`ON CONFLICT … DO NOTHING`) skipped it. */
	insertOr(conflict: string, values: NewValues<C>): RowOf<Table<C>> | undefined {
		const cells = Object.entries(values).map(([key, value]) => {
			const { sql, col } = this.#table.column(key);
			return [sql, value === undefined ? undefined : col.write(value)] as const;
		});
		const raw = insertInto(this.#db, this.#table.name, Object.fromEntries(cells), conflict);
		return raw === null ? undefined : this.#table.row(raw);
	}

	insert(values: NewValues<C>): RowOf<Table<C>> {
		return this.insertOr("", values) as RowOf<Table<C>>;
	}

	/**
	 * The guarded write every state change goes through: one `UPDATE … RETURNING` whose filter names the states it may
	 * leave, so of two racing callers only one gets the row back. Returns the rows as written.
	 */
	patch(where: Where<C>, values: Values<C>, tail = "", ...more: Cell[]): RowOf<Table<C>>[] {
		return this.#write(where, values, `${tail} RETURNING *`, more).map(this.#table.row);
	}

	/** `patch` that answers only how many rows it wrote: it reads none of them, so a row that does not parse is written too. */
	update(where: Where<C>, values: Values<C>, tail = "", ...more: Cell[]): number {
		return this.#write(where, values, `${tail} RETURNING 1`, more).length;
	}

	#write(where: Where<C>, values: Values<C>, tail: string, more: Cell[]): object[] {
		const cells: Cell[] = [];
		const set = Object.entries(values).flatMap(([key, value]) => {
			if (value === undefined) return [];
			const { sql, col } = this.#table.column(key);
			if (value instanceof Expr) return [`${sql} = ${value.sql}`];
			cells.push(col.write(value));
			return [`${sql} = ?`];
		});
		const { sql, params } = this.#where(where, true);
		return this.#db
			.query(`UPDATE ${this.#table.name} SET ${set.join(", ")} WHERE ${sql} ${tail}`)
			.all(...cells, ...params, ...more) as object[];
	}

	/** Deletes the matching rows; how many went (cascaded rows not counted). */
	remove(where: Where<C>, tail = "", ...more: Cell[]): number {
		const { sql, params } = this.#where(where, true);
		const name = this.#table.name;
		return this.#db.query(`DELETE FROM ${name} WHERE ${sql} ${tail} RETURNING 1`).all(...params, ...more).length;
	}
}
