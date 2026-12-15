import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { doctorCommand as DoctorCommand } from "./doctor";
import type { GatesCommandDeps } from "./gates";
import { joinLines, parseArgsReason } from "./linear-text";

// Every command module is imported where its `case` runs: a short-lived call (`status`, `inject`, `tasks`) loads only
// its own imports, not the daemon's and the dashboard's.

/** This checkout (src/cli/index.ts → repo root): the daemon's code and any code rollback journal. */
const REPO_DIR = resolve(import.meta.dir, "..", "..");

/** `jabbu-pocket doctor` (./doctor): kept here for its importers, loaded on first use. */
export async function doctorCommand(...args: Parameters<typeof DoctorCommand>): Promise<number> {
	return (await import("./doctor")).doctorCommand(...args);
}

/** The `JABBU_TEST_HOOKS=1` host readers as gates and status deps; none in production. */
async function hostLoadDeps(env: Record<string, string | undefined>): Promise<GatesCommandDeps> {
	const { testHostLoad, testStatfs } = await import("../ops/test-host-hooks");
	const [hostLoad, statfs] = [testHostLoad(env), testStatfs(env)];
	return { ...(hostLoad === undefined ? {} : { hostLoad }), ...(statfs === undefined ? {} : { statfs }) };
}

/** `jabbu-pocket --version`: the package.json version of this checkout; a damaged file names itself on stderr instead of throwing. */
export function versionCommand(pkgPath: string = join(REPO_DIR, "package.json")): number {
	try {
		const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
		process.stdout.write(`jabbu-pocket ${typeof pkg.version === "string" ? pkg.version : "unknown"}\n`);
		return 0;
	} catch (error) {
		process.stderr.write(`--version: cannot read ${pkgPath}: ${error}\n`);
		return 1;
	}
}

/** Entry point of `jabbu`; resolves with the process exit code. */
export async function runCli(argv: string[], env: Record<string, string | undefined> = process.env): Promise<number> {
	const [command, ...rest] = argv;
	try {
		// Fast paths answer before `../config` is loaded: `--version` and the usage texts need neither the home nor the ledgers.
		if ((command === "version" || command === "--version") && rest.length === 0) return versionCommand();
		if (command === undefined || ((command === "--help" || command === "help") && rest.length === 0)) {
			process.stderr.write((await import("./help")).USAGE);
			return 0;
		}
		// `<command> --help` (exactly that one argument) is the only shape `commandHelp` answers.
		if (command !== undefined && rest.length === 1 && rest[0] === "--help") {
			const help = (await import("./help")).commandHelp(command, rest);
			if (help !== undefined) {
				process.stdout.write(help);
				return 0;
			}
		}
		const { defaultHomeDir, loadConfig } = await import("../config");
		const homeDir = resolve(defaultHomeDir(env));
		// `daemon`, `doctor` and `reload` take no arguments: refuse any stray one here, so
		// `daemon --help` cannot boot the daemon and `doctor --json` cannot run unchecked.
		if (["daemon", "doctor", "reload"].includes(command ?? "") && rest.length > 0)
			parseArgs({ args: rest, options: {} });
		switch (command) {
			case "init":
				return (await import("./init")).initCommand(rest, env);
			case "units":
				return (await import("./units")).unitsCommand(rest, env);
			case "daemon": {
				// Read right before loadConfig validates it: only this text may become config.json.last-good at ready.
				const [{ readConfigText }, { runDaemon }] = await Promise.all([
					import("../ops/apply"),
					import("../daemon/run"),
				]);
				const bootConfigText = readConfigText(homeDir);
				return await runDaemon(loadConfig(homeDir), env, bootConfigText);
			}
			case "status":
				return await (await import("./status")).statusCommand(rest, homeDir, {
					...(await hostLoadDeps(env)),
					...(await import("../ops/test-host-hooks")).testStatusIpc(env),
				});
			case "doctor":
				return await doctorCommand(homeDir, (line) => process.stdout.write(`${line}\n`));
			case "gc":
				return await (await import("./gc")).gcCommand(rest, homeDir);
			case "backup":
				return await (await import("./backup")).backupCommand(rest, homeDir);
			case "check-backup-migrates":
				return (await import("./check-backup-migrates")).checkBackupMigratesCommand(rest);
			case "freeze":
				return await (await import("./freeze")).freezeCommand(rest, homeDir);
			case "unfreeze":
				return await (await import("./freeze")).unfreezeCommand(rest, homeDir);
			case "gates":
				return (await import("./gates")).gatesCommand(rest, homeDir, await hostLoadDeps(env));
			case "inject":
				return await (await import("./inject")).injectCommand(rest, homeDir);
			case "notify":
				return await (await import("./notify")).notifyCommand(rest, homeDir);
			case "followup":
				return await (await import("./notify")).followupCommand(rest, homeDir);
			case "upload":
				return await (await import("./upload")).uploadCommand(rest, homeDir);
			case "onboarding":
				return (await import("./onboarding")).onboardingCommand(rest, homeDir);
			case "drain":
				return await (await import("./drain")).drainCommand(rest, homeDir);
			case "deliveries":
				return (await import("./deliveries")).deliveriesCommand(rest, homeDir);
			case "apply":
				return await (await import("./apply")).applyCommand(rest, homeDir, env);
			case "update":
				return await (await import("./update")).updateCommand(rest, homeDir, env);
			case "omp":
				return await (await import("./omp")).ompCommand(rest, homeDir, env);
			case "pr-intake":
				return await (await import("./pr-intake")).prIntakeCommand(rest, homeDir);
			case "quota":
				return (await import("./quota")).quotaCommand(rest, homeDir);
			case "restore":
				return await (await import("./restore")).restoreCommand(rest, homeDir);
			case "reload":
				return await (await import("./reload")).reloadCommand(homeDir);
			case "monitors":
				return await (await import("./monitors")).monitorsCommand(rest, homeDir);
			case "tasks":
				return await (await import("./tasks")).tasksCommand(rest, homeDir);
			case "lanes":
				return await (await import("./lanes")).lanesCommand(rest, homeDir);
			case "skills":
				return (await import("./skills")).skillsCommand(rest, env);
			case "skillmap":
				return (await import("./skillmap")).skillmapCommand(rest, homeDir);
			case "brief":
				return (await import("./brief")).briefCommand(rest, homeDir, await hostLoadDeps(env));
			case "routine":
				return await (await import("./routines")).routineCommand(rest, homeDir);
			case "dashboard":
				return await (await import("./dashboard")).dashboardCommand(rest, homeDir);
			default:
				process.stderr.write((await import("./help")).USAGE);
				return 2;
		}
	} catch (error) {
		// node:util parseArgs (unknown option, missing value, `--days -1`): an argument mistake, so a usage error.
		if (isParseArgsError(error)) {
			process.stderr.write(`${command}: ${parseArgsReason(joinLines(error.message))} (jabbu-pocket --help)\n`);
			return 2;
		}
		// A relative JABBU_HOME names a different home per cwd: a usage error, like a bad flag.
		if (isConfigError(error) && error.code === "home_relative") {
			process.stderr.write(`${command}: ${error.message}\n`);
			return 2;
		}
		// A missing home (or config) before `init` names the next command: the bare `home_missing: <path>` does not.
		if (isConfigError(error) && (error.code === "home_missing" || error.code === "config_missing")) {
			process.stderr.write(`${command}: ${error.message} (no home yet: run the \`init\` command first)\n`);
			return 1;
		}
		process.stderr.write(`${command}: ${isConfigError(error) ? error.message : String(error)}\n`);
		return 1;
	}
}

/** A `ConfigError` from `../config` (name + string `code`), recognised by shape: the module is loaded lazily. */
function isConfigError(error: unknown): error is Error & { code: string } {
	return error instanceof Error && error.name === "ConfigError" && "code" in error && typeof error.code === "string";
}

function isParseArgsError(error: unknown): error is Error {
	return error instanceof Error && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS_");
}
