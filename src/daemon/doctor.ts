import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ConfigError, HOME_MODE, type JabbuConfig, loadConfig } from "../config";
import { escapeControl } from "../escape-control";
import { checkOmpRuntime } from "../omp/runtime-check";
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
import { listOmpModels, readJudgeRole } from "./doctor-omp";
import { checkOrphanOmp } from "./doctor-orphan-check";
import { checkConfigRepos } from "./doctor-repos";
import { checkSupervisorDefault } from "./doctor-supervisor";
import { checkLogs } from "./log-health";
import { bunFloorNote } from "./package-version";
import { readVersion } from "./tools";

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

		// The same check the RPC driver runs before every spawn, so an executable that does not answer `--version` as
		// omp fails here instead of on the first DM. Skipped when omp is missing (reported above) and for agent "agy",
		// which never spawns omp; a directory or an unreadable file is a failed line, not an exception.
		if ((config.agent ?? "omp") === "omp" && existsSync(config.ompExecutable)) {
			const problem = await checkOmpRuntime(config.ompExecutable);
			report(
				problem === undefined,
				"omp runtime",
				problem === undefined ? `executable=${config.ompExecutable}` : `${problem.code} ${problem.message}`,
			);
			const models = await listOmpModels(config.ompExecutable, 30_000, config.ompProfile);
			const modelsDetail = Array.isArray(models)
				? models.length > 0
					? `available=${models.length}`
					: "available=0 (run: omp login, or set a provider API key, as the account that runs jabbu)"
				: models;
			report(Array.isArray(models) && models.length > 0, "omp models", modelsDetail);
			// The configured default model is what the first turn asks for: a typo passes the count above and
			// fails only at the first turn (or a `model_stale_no_fallback` warn at session restore).
			if (config.model !== undefined && Array.isArray(models) && models.length > 0) {
				const listed = models.includes(config.model);
				report(
					listed,
					"omp model",
					listed
						? config.model
						: `${config.model} is not among the ${models.length} models omp lists (check "model" in ${config.configPath})`,
				);
			}
			// A missing judge role fails only an omp-side judge call (e.g. worker-tier evaluation): a `warn`, the role being
			// the owner's to set. An unreadable answer is its own line; only the missing role is actionable.
			const judge = await readJudgeRole(config.ompExecutable, config.ompConfigOverlay, 30_000, config.ompProfile);
			if ("model" in judge) report(true, "omp judge", `${judge.model}`);
			else if ("missing" in judge)
				warn(
					"omp judge",
					`modelRoles.judge is empty (set it in omp: /models → Roles → Judge, or modelRoles.judge in ${config.ompConfigOverlay ?? "the omp config"})`,
				);
			else warn("omp judge", `확인 불가 (${judge.unreadable})`);
		}

		// agent "agy": the Antigravity CLI must exist, and its Google login must be on disk (presence only).
		if (config.agent === "agy") {
			const given = config.agyExecutable ?? "agy";
			try {
				const executable = given.includes("/") ? given : (Bun.which(given) ?? "");
				if (executable === "") throw new Error("not on PATH");
				accessSync(executable, constants.X_OK);
				const version = await readVersion([executable, "--version"]);
				report(version !== "unknown", "agy", `${executable} ${version}`);
			} catch {
				report(false, "agy", `${given} not executable`);
			}
			const credentials = join(homedir(), ".gemini", "oauth_creds.json");
			const present = existsSync(credentials);
			report(present, "agy auth", present ? `${credentials} present` : `no ${credentials} (run: agy, then sign in)`);
			// The accounts pool reads <dir>/order at the first agy turn: a typo'd dir passes load and fails only then.
			if (config.agyAccounts !== undefined) {
				const order = join(config.agyAccounts.dir, "order");
				let readable = false;
				try {
					accessSync(order, constants.R_OK);
					readable = statSync(order).isFile();
				} catch {} // catch-ok: unreadable stays false
				report(
					readable,
					"agy accounts",
					readable
						? `${order} readable`
						: `${order} is not a readable file (check "agyAccounts.dir" in ${config.configPath})`,
				);
			}
		}
		checkConfigRepos(config, report, warn);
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
