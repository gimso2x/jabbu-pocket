import { type Database, Database as Sqlite } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { heavyRunPaths } from "../heavy-run";
import { createSnapshotCache, type DashboardSnapshot, SNAPSHOT_TTL_MS } from "./snapshot";

/** An unchanged home is read again after this long at the latest: ages and load figures may be this late. */
export const SNAPSHOT_MAX_AGE_MS = 60_000;

/** What a snapshot is made of that can change without a database commit: the job files and the heavy-run states. */
function filesStamp(dir: string): string {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return "";
	}
	return names
		.map((name) => {
			try {
				const stat = statSync(join(dir, name));
				return `${name}:${stat.mtimeMs}:${stat.size}`;
			} catch {
				return name;
			}
		})
		.join(",");
}

/**
 * Tells whether a home changed since the last look, cheaply: SQLite's `data_version` of the own and each peer's ledger (it moves when
 * another connection commits) and the job and heavy-run files. The connections stay open for the life of the process.
 */
export function homeChangeStamp(homeDir: string, peers: readonly { home: string }[] = []): () => string {
	const dbPaths = [homeDir, ...peers.map((peer) => peer.home)].map((home) => join(home, "jabbu.db"));
	const open = new Map<string, Database>();
	const version = (path: string): string => {
		let db = open.get(path);
		if (db === undefined) {
			if (!existsSync(path)) return "none";
			db = new Sqlite(path, { readonly: true, strict: true });
			open.set(path, db);
		}
		try {
			return String((db.query("PRAGMA data_version").get() as { data_version: number }).data_version);
		} catch {
			db.close();
			open.delete(path);
			return "error";
		}
	};
	return () =>
		[...dbPaths.map(version), filesStamp(join(homeDir, "jobs")), filesStamp(heavyRunPaths().states)].join("|");
}

/**
 * The snapshot, rebuilt only when it has to be: never inside {@link SNAPSHOT_TTL_MS} of the last build (a burst of
 * reads shares one), and after that only when `stamp` says the home changed or {@link SNAPSHOT_MAX_AGE_MS} passed.
 * A still home is therefore built once a minute, not once per poll of each open tab.
 */
export function createStampedSnapshotCache(
	build: () => Promise<DashboardSnapshot>,
	now: () => number,
	stamp: () => string,
): () => Promise<DashboardSnapshot> {
	let inner = createSnapshotCache(build, now, SNAPSHOT_MAX_AGE_MS);
	let builtAt: number | undefined;
	let builtStamp = "";
	return () => {
		const at = now();
		const age = builtAt === undefined ? Number.POSITIVE_INFINITY : at - builtAt;
		if (age >= 0 && age < SNAPSHOT_TTL_MS) return inner();
		const current = stamp();
		if (age < 0 || age >= SNAPSHOT_MAX_AGE_MS || current !== builtStamp) {
			inner = createSnapshotCache(build, now, SNAPSHOT_MAX_AGE_MS);
			builtAt = at;
			builtStamp = current;
		}
		return inner();
	};
}
