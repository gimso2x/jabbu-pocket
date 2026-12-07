import { existsSync, statSync } from "node:fs";
import { EXPERIMENTS_CAP_BYTES } from "../review/experiments-rotate";

/** Warns when `experiments.md` is at 90% of its cap or over it (the daemon's hourly rotation could not bring it down). */
export function checkExperimentsSize(path: string, warn: (name: string, detail: string) => void): void {
	if (!existsSync(path)) return;
	const size = statSync(path).size;
	if (size >= EXPERIMENTS_CAP_BYTES * 0.9)
		warn(
			"experiments",
			`${path} is ${size} bytes (cap ${EXPERIMENTS_CAP_BYTES}); entries older than 30 days move to experiments-archive.md`,
		);
}
