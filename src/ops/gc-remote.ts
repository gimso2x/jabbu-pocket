import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DispatchHostConfig } from "../config-dispatch-hosts";
import type { ProcessRunner } from "../dispatch/omp";
import { resolveTaskHost, type TaskHostOps } from "../tasks/host";
import type { SessionFileStat } from "../tasks/remote-session-io";
import { assertRegularLedger } from "./gates";

/** One remote lane for the gc pass: the ledger's epoch + pinned file, the lane meta's host + remote session dir. */
export interface RemoteGcLane {
	originKey: string;
	epoch: number;
	/** The pinned/live session file (`origins.session_file`); null when the lane never pinned one. */
	sessionFile: string | null;
	host: string;
	/** The lane's frozen start session dir (`meta.remoteSessionDir`, `e1`); the epoch-current dir is `sessionDir`. */
	remoteSessionDir: string;
	/** The epoch-current session dir (`origins.session_dir`); the live-file fallback's dir when set. */
	sessionDir?: string;
}

export interface RemoteGcResult {
	/** Remote paths removed (files and epoch dirs). */
	removed: string[];
	/** Remote paths inside the retention window (or the live file/dir): kept. */
	retained: string[];
	/** Remote origin dirs gc could not list or prune: left untouched for the next gc. */
	skipped: string[];
}

const EPOCH_DIR = /^e([1-9][0-9]*)$/;

/**
 * The remote half of `prunePreviousEpochs`: for every remote lane, stale session files of previous epochs go, with
 * the same retention window and live-file guard as the local pass. A whole epoch dir goes when every file in it is
 * stale and none is the live file; otherwise stale files go one by one. The live file is the pinned file, else the
 * newest file of the live dir — on main every file lives in `e1`, so the dir rule never fires there and only
 * individual stale files go. A lane whose host cannot be reached, or whose list/remove fails, is skipped whole.
 */
export async function pruneRemoteSessions(input: {
	lanes: readonly RemoteGcLane[];
	cutoff: number;
	dryRun?: boolean;
	opsFor: (host: string) => TaskHostOps | undefined;
}): Promise<RemoteGcResult> {
	const result: RemoteGcResult = { removed: [], retained: [], skipped: [] };
	for (const lane of input.lanes) {
		const originDir = dirname(lane.remoteSessionDir);
		const ops = input.opsFor(lane.host);
		if (ops?.listRemoteSessionFileStats === undefined) {
			result.skipped.push(originDir);
			continue;
		}
		const listed = await ops.listRemoteSessionFileStats(originDir).catch(() => undefined);
		if (listed === undefined || !listed.ok) {
			result.skipped.push(originDir);
			continue;
		}
		const files = listed.value;
		const liveDir = lane.sessionDir ?? lane.remoteSessionDir;
		const liveFile =
			lane.sessionFile ??
			files
				.filter((file) => dirname(file.path) === liveDir)
				.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : 1))[0]?.path;
		const byDir = new Map<string, SessionFileStat[]>();
		for (const file of files) {
			const dirFiles = byDir.get(file.epochDir) ?? [];
			dirFiles.push(file);
			byDir.set(file.epochDir, dirFiles);
		}
		const remove = async (path: string): Promise<boolean> => {
			if (input.dryRun === true) {
				result.removed.push(path);
				return true;
			}
			try {
				const removed = await ops.removeSession?.(path);
				if (removed === undefined || !removed.ok) {
					result.skipped.push(path);
					return false;
				}
			} catch {
				result.skipped.push(path);
				return false;
			}
			result.removed.push(path);
			return true;
		};
		for (const [epochDir, dirFiles] of byDir) {
			const n = Number(EPOCH_DIR.exec(epochDir)?.[1]);
			if (!Number.isInteger(n) || n >= lane.epoch) {
				for (const file of dirFiles) result.retained.push(file.path);
				continue;
			}
			const dirPath = join(originDir, epochDir);
			const stale = dirFiles.filter((file) => file.mtimeMs < input.cutoff && file.path !== liveFile);
			const fresh = dirFiles.filter((file) => file.mtimeMs >= input.cutoff || file.path === liveFile);
			for (const file of fresh) result.retained.push(file.path);
			if (stale.length === 0) continue;
			if (stale.length === dirFiles.length) {
				await remove(dirPath);
			} else {
				for (const file of stale) await remove(file.path);
			}
		}
	}
	return result;
}

/**
 * The `jabbu-pocket gc` remote pass: remote lanes from the ledger, pruned through their hosts' ops — closed lanes
 * too, like the local pass (their previous epochs are pruned the same way). A home without a ledger, or without a
 * lanes table, has nothing to prune. An unconfigured host is skipped.
 */
export async function gcRemoteSessions(options: {
	homeDir: string;
	dispatchHosts?: Record<string, DispatchHostConfig>;
	cutoff: number;
	dryRun?: boolean;
	run?: ProcessRunner;
}): Promise<RemoteGcResult> {
	const empty: RemoteGcResult = { removed: [], retained: [], skipped: [] };
	const dbPath = join(options.homeDir, "jabbu.db");
	if (!existsSync(dbPath)) return empty;
	assertRegularLedger(dbPath);
	const db = new Database(dbPath, { readonly: true, strict: true });
	let lanes: RemoteGcLane[];
	try {
		const rows = db
			.query(
				"SELECT l.origin_key, l.meta, o.epoch, o.session_dir, o.session_file FROM lanes l JOIN origins o ON o.origin_key = l.origin_key",
			)
			.all() as Array<{
			origin_key: string;
			meta: string;
			epoch: number;
			session_dir: string;
			session_file: string | null;
		}>;
		lanes = rows.flatMap((row) => {
			let meta: { host?: string; remoteSessionDir?: string };
			try {
				meta = JSON.parse(row.meta) as typeof meta;
			} catch {
				return [];
			}
			if (meta.host === undefined || meta.remoteSessionDir === undefined) return [];
			return [
				{
					originKey: row.origin_key,
					epoch: row.epoch,
					sessionFile: row.session_file,
					host: meta.host,
					remoteSessionDir: meta.remoteSessionDir,
					sessionDir: row.session_dir,
				},
			];
		});
	} catch {
		return empty;
	} finally {
		db.close();
	}
	return pruneRemoteSessions({
		lanes,
		cutoff: options.cutoff,
		dryRun: options.dryRun,
		opsFor: (host) => {
			try {
				return resolveTaskHost(host, options.dispatchHosts, options.run === undefined ? {} : { run: options.run });
			} catch {
				return undefined;
			}
		},
	});
}
