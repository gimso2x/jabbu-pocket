import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type DiskView, diskHeadroom, diskLow, formatHeadroom, type StatfsReader } from "../turn/host-resources";

/** One `disk_low` judgement: `state` is never `unknown` — an unreadable disk is closed, not unjudgeable. */
export interface DiskGateResult {
	name: string;
	state: "open" | "closed";
	detail: string;
}

/**
 * The default `disk_low` paths: the bot home, `~/.omp/agent` and, with `ompProfile`, the profile's agent dir
 * (`~/.omp/profiles/<profile>/agent`); an omp dir that does not exist is left out.
 */
export function defaultDiskPaths(homeDir: string, ompProfile?: string, userHome: string = homedir()): string[] {
	const agentDirs = [
		join(userHome, ".omp", "agent"),
		...(ompProfile === undefined ? [] : [join(userHome, ".omp", "profiles", ompProfile, "agent")]),
	];
	return [homeDir, ...agentDirs.filter((dir) => existsSync(dir))];
}

/**
 * Repos of currently open lanes (`status != 'closed'`): their filesystems join the `disk_low` paths, so a repo disk
 * filling up mid-run opens the gate instead of failing lanes opaquely. A lane that worked in `cwd` directly has no
 * `meta.repo`, so its `cwd` names the same disk. Best-effort: a missing ledger, a table or column a pre-migration
 * ledger lacks, or an unreadable row reads as no lane repos.
 */
export function openLaneRepos(dbPath: string): string[] {
	try {
		// Opening a FIFO in the ledger's place blocks forever, so the ledger is opened only after this passes.
		if (!statSync(dbPath).isFile()) return [];
	} catch {
		return [];
	}
	let db: Database | undefined;
	try {
		db = new Database(dbPath, { readonly: true, strict: true });
		return (
			db
				.query(
					"SELECT DISTINCT COALESCE(CASE WHEN json_valid(meta) THEN json_extract(meta, '$.repo') END, cwd) AS repo FROM lanes WHERE status != 'closed'",
				)
				.all() as Array<{ repo: string | null }>
		)
			.map((row) => row.repo)
			.filter((repo): repo is string => typeof repo === "string" && repo !== "");
	} catch {
		return [];
	} finally {
		try {
			db?.close();
		} catch {
			// a handle that never opened has nothing to close
		}
	}
}

/** Open when any judged filesystem is low; the detail names the tightest one (lowest free share). */
export function diskGate(paths: readonly string[], statfs: StatfsReader | undefined): DiskGateResult {
	const seen = new Set<string>();
	const views = paths
		.map((path) => diskHeadroom(path, statfs))
		.filter((view) => view.freeBytes !== null && view.totalBytes !== null)
		.filter((view) => {
			// One view per filesystem: several paths on the same device judge the same disk.
			const key = `${view.freeBytes}:${view.totalBytes}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	if (views.length === 0) return { name: "disk_low", state: "closed", detail: "statfs=unavailable" };
	const share = (view: DiskView) => (view.totalBytes ? (view.freeBytes ?? 0) / view.totalBytes : 0);
	const low = views.filter(diskLow);
	const tightest = (low.length > 0 ? low : views).reduce((a, b) => (share(b) < share(a) ? b : a));
	return {
		name: "disk_low",
		state: low.length > 0 ? "open" : "closed",
		detail: `path=${tightest.path} ${formatHeadroom(tightest)}`,
	};
}
