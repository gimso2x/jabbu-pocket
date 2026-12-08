import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { EXPERIMENTS_CAP_BYTES } from "../review/experiments-rotate";

/** Warns when `experiments.md` is at 90% of its cap or over it (the daemon's hourly rotation could not bring it down). */
export function checkExperimentsSize(path: string, warn: (name: string, detail: string) => void): void {
	if (!existsSync(path)) return;
	const size = statSync(path).size;
	if (size >= EXPERIMENTS_CAP_BYTES * 0.9)
		warn(
			"experiments",
			`${path} is ${size} bytes (cap ${EXPERIMENTS_CAP_BYTES}); settled entries after 7 days, and any entry older than 30 days over the cap, move to experiments-archive-YYYY-MM.md`,
		);
}

/** Warns when the archive files together (`experiments-archive.md` plus the monthly `experiments-archive-YYYY-MM.md`
 * files) reach 90% of the ledger cap, so the archive does not grow unseen. */
export function checkExperimentsArchiveSize(workspaceDir: string, warn: (name: string, detail: string) => void): void {
	// The workspace path may be a file (a broken home): only a real directory can hold archive files.
	if (!existsSync(workspaceDir) || !statSync(workspaceDir).isDirectory()) return;
	let total = 0;
	let count = 0;
	for (const name of readdirSync(workspaceDir)) {
		if (!name.startsWith("experiments-archive") || !name.endsWith(".md")) continue;
		total += statSync(join(workspaceDir, name)).size;
		count += 1;
	}
	if (count > 0 && total >= EXPERIMENTS_CAP_BYTES * 0.9)
		warn(
			"experiments",
			`experiments archives total ${total} bytes in ${count} file(s) (cap ${EXPERIMENTS_CAP_BYTES}); old monthly archives can be removed`,
		);
}
