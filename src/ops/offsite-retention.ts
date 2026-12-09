import type { RunProcessResult } from "../omp/process-runner-types";
import { BACKUP_FILE_PATTERN, BUNDLE_FILE_PATTERN, retentionDoomed } from "./backup";

/**
 * The remote retention pass of an off-site run: only strict daily names, `keep` days per kind (all of the uploaded
 * files' day, the latest of each other day), never the files this run just verified — the same rule as the local
 * prune. A failed pass is reported on `retentionWarning`, not hidden behind `removed=0`: the copies already
 * succeeded, so the run stays a success and the operator still hears about it.
 */
export async function pruneRemoteRetention(input: {
	/** Runs one remote command (`ssh`); the pass only uses `ls -1` and one `rm -f`. */
	remote: (command: string) => Promise<RunProcessResult>;
	dir: string;
	keep: number;
	/** File names this run just verified: never pruned. */
	guarded: readonly string[];
	/** One line for a failed remote step (what, exit code, the remote's own words). */
	describe: (result: RunProcessResult, what: string) => string;
}): Promise<{ removed: string[]; retentionWarning?: string }> {
	const { remote, dir, keep, guarded, describe } = input;
	const removed: string[] = [];
	const listing = await remote(`ls -1 -- ${dir}`);
	if (listing.code !== 0)
		return { removed, retentionWarning: `remote retention list failed: ${describe(listing, "ls")}` };
	const names = listing.stdout.split("\n").map((line) => line.trim());
	const doomed = [BACKUP_FILE_PATTERN, BUNDLE_FILE_PATTERN].flatMap((kind) =>
		retentionDoomed(names, keep, guarded, kind),
	);
	if (doomed.length === 0) return { removed };
	const pruned = await remote(`rm -f -- ${doomed.map((name) => `${dir}/${name}`).join(" ")}`);
	if (pruned.code === 0) removed.push(...doomed);
	return {
		removed,
		...(pruned.code === 0 ? {} : { retentionWarning: `remote retention remove failed: ${describe(pruned, "rm")}` }),
	};
}
