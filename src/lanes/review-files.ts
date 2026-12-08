import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { REVIEW_FILE_SUFFIXES } from "./manager-constants";
import type { LaneManagerDeps } from "./manager-types";
import type { LaneRow } from "./status";

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Removes the lane's review files (`<reviewsDir>/<laneId>-<12 hex>.diff`, `.omp.yml`, `.qa.omp.yml` and the
 * `.cwd` directories); the match is anchored to the file shape, so dropping `foo` never takes `foo-bar`'s
 * files. A missing one is no error, a failure is logged.
 */
export function dropReviewFiles(deps: Pick<LaneManagerDeps, "log" | "reviewer">, lane: LaneRow): void {
	const dir = deps.reviewer?.reviewsDir;
	if (dir === undefined) return;
	const suffixes = REVIEW_FILE_SUFFIXES.map((suffix) => escapeRegExp(suffix.slice(1)));
	const suffix = [...suffixes, "qa\\.omp\\.yml"].join("|");
	const reviewFile = new RegExp(`^${escapeRegExp(lane.meta.laneId ?? lane.name)}-[0-9a-f]{12}\\.(?:${suffix})$`);
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT")
			deps.log.warn("lane_review_files_unreadable", { lane: lane.name, error: String(error) });
		return;
	}
	for (const entry of entries) {
		if (!reviewFile.test(entry)) continue;
		try {
			rmSync(join(dir, entry), { force: true, recursive: true });
		} catch (error) {
			deps.log.warn("lane_review_file_remove_failed", { lane: lane.name, file: entry, error: String(error) });
		}
	}
}
