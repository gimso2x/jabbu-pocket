import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ConfigError, HOME_MODE, type JabbuConfig, loadConfig } from "../config";
import { escapeControl } from "../escape-control";
import { checkLogs } from "../ops/log-health";
import { readVersion } from "../ops/read-version";
import { routineDoctorWarnings } from "../routines/checks";
import { checkCoreDumpLimit } from "./core-dump";
import {
	checkBackupBundle,
	checkCodeRollbackJournal,
	checkDiscord,
	checkInjectedFiles,
	checkRecordsBackup,
	checkSweepHeartbeat,
	checkWorkspaceDir,
	modeOf,
	octal,
} from "./doctor-checks";
import { checkExperimentsArchiveSize, checkExperimentsSize } from "./doctor-experiments-check";
import { checkOrphanOmp } from "./doctor-orphan-check";
import { checkConfigRepos } from "./doctor-repos";
import { checkSupervisorDefault } from "./doctor-supervisor";
import { bunFloorNote } from "./package-version";
import { getRuntime } from "./runtime";

export { checkBackupBundle, checkCodeRollbackJournal, checkDiscord, checkInjectedFiles, checkRecordsBackup };

/** Config errors doctor reports itself: token files (per file) and repo paths (per repo, see `checkConfigRepos`). */
const isTokenFileError = (error: unknown): error is ConfigError =>
	error instanceof ConfigError &&
	(["secret_missing", "secret_permissions"].includes(error.code) ||
		(error.code === "config_invalid" && error.message.includes("field=channels.discord.botTokenFile")));
const isRepoFieldError = (error: unknown): boolean =>
	error instanceof ConfigError && /field=(taskAutoLand\.repos|lanes\.land\.)/.test(error.message);

/** The network calls `runDoctor` makes; tests pass fakes so the report never reaches Discord. */
export interface DoctorNetwork {
	fetchImpl?: typeof fetch;
}

/**
 * Prints one `ok`/`fail` line per check (`warn` lines never count as failures). Only paths, modes, token *prefixes* and public ids are printed; token values
 * never leave the config readers. Returns 0 when every check passed. With `repoDir` (the checkout the daemon runs),
 * a code rollback journal there is a warning.
 */
export async function runDoctor(
	homeDir: string,
	write: (line: string) => void,
	repoDir?: string,
	{ fetchImpl = fetch }: DoctorNetwork = {},
): Promise<number> {
	let failures = 0;
	const report = (ok: boolean, name: string, detail: string): void => {
		if (!ok) failures += 1;
		write(`${ok ? "ok" : "fail"} ${name}: ${escapeControl(detail)}`);
	};
	const warn = (name: string, detail: string): void => write(`warn ${name}: ${escapeControl(detail)}`);

	let config: JabbuConfig | undefined;
	try {
		if (!statSync(homeDir).isDirectory()) report(false, "home", `${homeDir} is not a directory`);
		else {
			const homeMode = modeOf(homeDir);
			report(homeMode === HOME_MODE, "home", `${homeDir} mode=${octal(homeMode)} expected=${octal(HOME_MODE)}`);
		}
	} catch {
		report(false, "home", `${homeDir} missing (no home yet: run the \`init\` command first)`);
	}
	// A token file problem gets a `secret …` line, hiding no later check: the config is re-read without the token files.
	try {
		config = loadConfig(homeDir);
		report(true, "config", config.configPath);
	} catch (error) {
		let failure: unknown = error;
		if (isTokenFileError(error) || isRepoFieldError(error)) {
			try {
				config = loadConfig(homeDir, isTokenFileError(error) ? { checkTokens: false } : { bootChecks: false });
				report(true, "config", config.configPath);
			} catch (retry) {
				failure = retry;
			}
		}
		if (config === undefined) report(false, "config", failure instanceof ConfigError ? failure.message : "unreadable");
	}
	if (config) {
		// Warnings are probable mistakes (an unknown key, an ignored key): doctor is the owner's way to validate a
		// config edit, so each gets a line here; a warning never counts as a failed check.
		for (const warning of config.warnings ?? []) warn("config", `${warning.field} (${warning.reason})`);
		checkWorkspaceDir(config, report);
		try {
			accessSync(config.ompExecutable, constants.X_OK);
			const version = await readVersion([config.ompExecutable, "--version"]);
			report(version !== "unknown", "omp", `${config.ompExecutable} ${version}`);
		} catch {
			report(
				false,
				"omp",
				`${config.ompExecutable} not executable (set "ompExecutable" in ${config.configPath} to the output of: command -v omp)`,
			);
		}

		await getRuntime(config.agent).runDoctorChecks(config, report, warn);
		checkConfigRepos(config, report, warn);
		for (const w of routineDoctorWarnings(config)) warn(w.title, w.detail);
	}
	// The version beside the path is that bun's own answer; the bun running this report is named only when it differs.
	const bunPath = Bun.which("bun");
	const pathBunVersion = bunPath === null ? undefined : await readVersion([bunPath, "--version"]);
	const floorNote = bunFloorNote(repoDir);
	const bunDetail =
		bunPath === null
			? `not on PATH (running ${Bun.version})`
			: `${bunPath} ${pathBunVersion}${pathBunVersion === Bun.version ? "" : ` (running ${Bun.version})`}${floorNote}`;
	report(bunPath !== null && floorNote === "", "bun", bunDetail);

	checkBackupBundle(homeDir, report, warn);
	checkLogs(homeDir, report, warn);
	checkSweepHeartbeat(homeDir, warn);
	if (config !== undefined) checkRecordsBackup(config, homeDir, warn);
	checkInjectedFiles(homeDir, warn);
	checkOrphanOmp(homeDir, warn);
	if (config !== undefined) checkExperimentsSize(join(config.workspaceDir, "experiments.md"), warn);
	if (config !== undefined) checkExperimentsArchiveSize(config.workspaceDir, warn);
	checkCoreDumpLimit(join(process.env.HOME || homedir(), ".config", "systemd", "user"), warn);
	if (repoDir !== undefined) checkCodeRollbackJournal(repoDir, warn);
	if (repoDir !== undefined) await checkSupervisorDefault(homeDir, repoDir, warn);
	if (config) await checkDiscord(config, report, fetchImpl, homeDir);
	return failures === 0 ? 0 : 1;
}
