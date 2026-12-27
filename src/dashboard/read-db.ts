import { Database, type Statement } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { PeerInstall } from "./peers";

interface Held {
	db: Database;
	dev: number;
	ino: number;
	/** Set when a statement of `db` failed with an error a fresh connection can get past, see {@link watch}. */
	failed: boolean;
}

/** Open read-only handles of the dashboard process, by path. A handle is never closed by its user: {@link readDb} owns it. */
const held = new Map<string, Held>();

const watched = new WeakSet<object>();

/**
 * Marks `entry` as failed when a statement of its handle (prepared by `query`, then `all`/`get`/`run`/`values`) fails
 * with a SQLite error other than the plain `SQLITE_ERROR`: I/O, corruption, "not a database", a moved file, failures a
 * new connection can get past. It sees the error whoever swallows it, and the next {@link readDb} call replaces the
 * handle. `SQLITE_ERROR` is a missing table or column of an older schema, which a new connection does not fix and every
 * build meets again.
 */
function watch(entry: Held): void {
	const { db } = entry;
	const guard = <T>(fn: () => T): T => {
		try {
			return fn();
		} catch (error) {
			const code = (error as { code?: unknown } | null)?.code;
			if (typeof code === "string" && code.startsWith("SQLITE_") && code !== "SQLITE_ERROR") entry.failed = true;
			throw error;
		}
	};
	const query = db.query.bind(db) as (sql: string) => Statement;
	const prepare = (sql: string): Statement => {
		const statement = guard(() => query(sql));
		if (watched.has(statement)) return statement;
		watched.add(statement);
		for (const method of ["all", "get", "run", "values"] as const) {
			const run = statement[method].bind(statement) as (...params: unknown[]) => unknown;
			Object.defineProperty(statement, method, { value: (...params: unknown[]) => guard(() => run(...params)) });
		}
		return statement;
	};
	Object.defineProperty(db, "query", { value: prepare });
}

function fileId(path: string): { dev: number; ino: number } | undefined {
	try {
		const { dev, ino } = statSync(path);
		return { dev, ino };
	} catch {
		return undefined;
	}
}

/**
 * A read-only handle to a database file that stays open between snapshot builds, so a build does not open the file and
 * prepare its statements again. A path that now names another file (a restore renames a copy over it) gets a fresh
 * handle, and handles whose file is gone or replaced, or that failed (see {@link watch}), are closed, so a temporary
 * home never keeps its files open.
 * Callers read every statement to its end (`all`/`get`/`run`, no `iterate`): an unfinished read would hold back the
 * writer's WAL checkpoint. Statements are cached per handle, so SQL text must not embed values that change per build.
 */
export function readDb(path: string): Database {
	const id = fileId(path);
	const cur = held.get(path);
	if (cur !== undefined && !cur.failed && id !== undefined && cur.dev === id.dev && cur.ino === id.ino) return cur.db;
	for (const [other, entry] of held) {
		const now = fileId(other);
		if (!entry.failed && now?.dev === entry.dev && now.ino === entry.ino) continue;
		entry.db.close();
		held.delete(other);
	}
	const db = new Database(path, { readonly: true, strict: true });
	const entry: Held = { db, ...(fileId(path) ?? { dev: -1, ino: -1 }), failed: false };
	watch(entry);
	held.set(path, entry);
	return db;
}

/**
 * The kept handle of a peer install's `jabbu.db`; undefined without one on this host's filesystem (a remote peer's rows
 * arrive through the ssh peer view). Throws when the file is there and cannot be opened.
 */
export function peerDb(peer: Pick<PeerInstall, "home" | "ssh">): Database | undefined {
	const path = join(peer.home, "jabbu.db");
	return peer.ssh === undefined && existsSync(path) ? readDb(path) : undefined;
}

/** Rows of a read-only query; a database that predates the table simply has none. */
export function rows<T>(db: Database, sql: string, ...params: Array<string | number>): T[] {
	try {
		return db.query(sql).all(...params) as T[];
	} catch (error) {
		if (error instanceof Error && /no such table/.test(error.message)) return [];
		throw error;
	}
}

/** Test seam: closes every kept handle. */
export function closeReadDbs(): void {
	for (const { db } of held.values()) db.close();
	held.clear();
}
