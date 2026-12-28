/**
 * Read-only mnemopi bank discovery and embedding coverage counts shared by `cli` (`omp embedding`) and `daemon` (`doctor`).
 */
import { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

/** `~` and `~/…` of omp's `mnemopi.dbPath`, as omp expands them. */
export const expandMnemopiHome = (path: string, home: string): string =>
	path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;

/** The main db and every bank db (`banks/<name>/mnemopi.db`) beside it that exists, in a stable order. */
export function mnemopiDbs(mainDb: string): string[] {
	const banks = join(dirname(mainDb), "banks");
	const bankDbs = existsSync(banks)
		? readdirSync(banks)
				.sort()
				.map((name) => join(banks, name, "mnemopi.db"))
				.filter((path) => existsSync(path))
		: [];
	return [...(existsSync(mainDb) ? [mainDb] : []), ...bankDbs];
}

export const hasTable = (db: Database, name: string): boolean =>
	db.query("SELECT 1 FROM sqlite_master WHERE name = ?").get(name) !== null;

export const hasColumn = (db: Database, table: string, column: string): boolean =>
	(db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);

export const isMnemopiDb = (db: Database): boolean =>
	["working_memory", "episodic_memory", "memory_embeddings"].every((t) => hasTable(db, t));

/** Live memories of `model`'s vectors: how many there are, how many carry one, and the other models' counts. */
interface EmbeddingCounts {
	live: number;
	current: number;
	other: Record<string, number>;
}

/** Read-only counts for `status` and `doctor`; `undefined` when the file is not a mnemopi bank. */
export function embeddingCounts(path: string, model: string): EmbeddingCounts | undefined {
	const db = new Database(path, { readonly: true, strict: true });
	try {
		db.run("PRAGMA busy_timeout = 30000");
		if (!isMnemopiDb(db)) return undefined;
		const live = db
			.query(
				`SELECT (SELECT count(*) FROM working_memory WHERE superseded_by IS NULL)
					+ (SELECT count(*) FROM episodic_memory WHERE superseded_by IS NULL) AS n`,
			)
			.get() as { n: number };
		const rows = db
			.query(
				`SELECT COALESCE(model, '(none)') AS model, count(*) AS n FROM memory_embeddings
				WHERE memory_id IN (SELECT id FROM working_memory WHERE superseded_by IS NULL
					UNION ALL SELECT id FROM episodic_memory WHERE superseded_by IS NULL)
				GROUP BY model`,
			)
			.all() as { model: string; n: number }[];
		const other: Record<string, number> = {};
		for (const row of rows) if (row.model !== model) other[row.model] = row.n;
		return { live: live.n, current: rows.find((r) => r.model === model)?.n ?? 0, other };
	} finally {
		db.close();
	}
}
