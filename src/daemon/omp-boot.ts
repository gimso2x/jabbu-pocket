import { lstatSync } from "node:fs";
import { join } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import type { JabbuConfig } from "../config";
import type { Logger } from "../log";
import { checkOmpRuntime } from "../omp/runtime-check";
import { readVersion } from "../ops/read-version";
import { readRegularText } from "../ops/stamp";

const versionFile = (homeDir: string): string => join(homeDir, "omp-version");

/** The omp version the previous start recorded; an unreadable, non-regular or empty record counts as none. */
export function recordedOmpVersion(homeDir: string): string | undefined {
	const recorded = versionFile(homeDir);
	try {
		if (lstatSync(recorded, { throwIfNoEntry: false })?.isFile() === true)
			return readRegularText(recorded).trim() || undefined;
	} catch {
		/* unreadable or non-regular */
	}
	return undefined;
}

/** Logs the omp version on every start and warns when it differs from the one recorded by the previous start. */
export async function checkOmpVersion(config: JabbuConfig, log: Logger): Promise<string> {
	const version = await readVersion([config.ompExecutable, "--version"]);
	const recorded = versionFile(config.homeDir);
	const previous = recordedOmpVersion(config.homeDir);
	if (previous !== undefined && previous !== version) log.warn("omp_version_changed", { from: previous, to: version });
	try {
		writeFileAtomic(recorded, `${version}\n`, PRIVATE_DURABLE);
	} catch (error) {
		log.warn("omp_version_write_failed", { path: recorded, error: String(error) });
	}
	return version;
}

/** A version line `checkOmpVersion` may have read from a working omp; anything else needs the runtime check. */
export const OMP_VERSION_LINE = /^omp\/\d+\.\d+\.\d+/;

/**
 * Boot gate: a version that does not look like `omp/<x.y.z>` — missing binary, non-zero exit, timeout, or garbage
 * output — is confirmed with the runtime check, and boot is refused when omp cannot run. Throws
 * `omp_executable_missing: <cause + fix>`; a readable version needs no second check, so working omps boot as before.
 */
export async function assertOmpRunnable(config: JabbuConfig, ompVersion: string): Promise<void> {
	if (OMP_VERSION_LINE.test(ompVersion)) return;
	const problem = await checkOmpRuntime(config.ompExecutable);
	if (problem !== undefined) throw new Error(`${problem.code}: ${problem.message}`);
}
