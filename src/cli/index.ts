import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { TASK_REMOVED_EXIT, TASK_REMOVED_NOTICE } from "../dispatch/removed-args";
import { escapeControl } from "../escape-control";
import { isParseArgsError } from "./command";
import type { doctorCommand as DoctorCommand } from "./doctor";
import type { GatesCommandDeps } from "./gates";
import { joinLines, parseArgsReason } from "./linear-text";

// Every command module is imported where its entry of `COMMANDS` runs: a short-lived call (`status`, `inject`) loads only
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
	return { hostLoad: testHostLoad(env), statfs: testStatfs(env) };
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

type Env = Record<string, string | undefined>;
type Run = (args: string[], homeDir: string, env: Env) => number | Promise<number>;

const COMMANDS: Record<string, Run> = {
	init: async (args, _home, env) => (await import("./init")).initCommand(args, env),
	units: async (args, _home, env) => (await import("./units")).unitsCommand(args, env),
	daemon: async (_args, homeDir, env) => {
		// Read right before loadConfig validates it: only this text may become config.json.last-good at ready.
		const [{ loadConfig }, { readConfigText }, { runDaemon }] = await Promise.all([
			import("../config"),
			import("../ops/apply"),
			import("../daemon/run"),
		]);
		const bootConfigText = readConfigText(homeDir);
		return await runDaemon(loadConfig(homeDir), env, bootConfigText);
	},
	status: async (args, homeDir, env) =>
		(await import("./status")).statusCommand(args, homeDir, {
			...(await hostLoadDeps(env)),
			...(await import("../ops/test-host-hooks")).testStatusIpc(env),
		}),
	doctor: (_args, homeDir) => doctorCommand(homeDir, (line) => process.stdout.write(`${line}\n`)),
	gc: async (args, homeDir) => (await import("./gc")).gcCommand(args, homeDir),
	backup: async (args, homeDir) => (await import("./backup")).backupCommand(args, homeDir),
	"check-backup-migrates": async (args) => (await import("./check-backup-migrates")).checkBackupMigratesCommand(args),
	freeze: async (args, homeDir) => (await import("./freeze")).freezeCommand(args, homeDir),
	unfreeze: async (args, homeDir) => (await import("./freeze")).unfreezeCommand(args, homeDir),
	gates: async (args, homeDir, env) => (await import("./gates")).gatesCommand(args, homeDir, await hostLoadDeps(env)),
	inject: async (args, homeDir) => (await import("./inject")).injectCommand(args, homeDir),
	notify: async (args, homeDir) => (await import("./notify")).notifyCommand(args, homeDir),
	followup: async (args, homeDir) => (await import("./notify")).followupCommand(args, homeDir),
	upload: async (args, homeDir) => (await import("./upload")).uploadCommand(args, homeDir),
	onboarding: async (args, homeDir) => (await import("./onboarding")).onboardingCommand(args, homeDir),
	drain: async (args, homeDir) => (await import("./drain")).drainCommand(args, homeDir),
	deliveries: async (args, homeDir) => (await import("./deliveries")).deliveriesCommand(args, homeDir),
	apply: async (args, homeDir, env) => (await import("./apply")).applyCommand(args, homeDir, env),
	update: async (args, homeDir, env) => (await import("./update")).updateCommand(args, homeDir, env),
	omp: async (args, homeDir, env) => (await import("./omp")).ompCommand(args, homeDir, env),
	quota: async (args, homeDir) => (await import("./quota")).quotaCommand(args, homeDir),
	restore: async (args, homeDir) => (await import("./restore")).restoreCommand(args, homeDir),
	reload: async (_args, homeDir) => (await import("./reload")).reloadCommand(homeDir),
	monitors: async (args, homeDir) => (await import("./monitors")).monitorsCommand(args, homeDir),
	tasks: () => {
		process.stderr.write(`${TASK_REMOVED_NOTICE}\n`);
		return TASK_REMOVED_EXIT;
	},
	lanes: async (args, homeDir) => (await import("./lanes")).lanesCommand(args, homeDir),
	dashboard: async (args, homeDir) => (await import("./dashboard")).dashboardCommand(args, homeDir),
};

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
		if (rest.length === 1 && rest[0] === "--help") {
			const help = (await import("./help")).commandHelp(command, rest);
			if (help !== undefined) {
				process.stdout.write(help);
				return 0;
			}
		}
		const { defaultHomeDir } = await import("../config");
		const homeDir = resolve(defaultHomeDir(env));
		// `daemon`, `doctor` and `reload` take no arguments: refuse any stray one here, so
		// `daemon --help` cannot boot the daemon and `doctor --json` cannot run unchecked.
		if (["daemon", "doctor", "reload"].includes(command) && rest.length > 0) parseArgs({ args: rest, options: {} });
		const run = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
		if (run !== undefined) return await run(rest, homeDir, env);
		process.stderr.write((await import("./help")).USAGE);
		return 2;
	} catch (error) {
		const [text, code] = failureOf(error);
		process.stderr.write(`${command}: ${text}\n`);
		return code;
	}
}

/** What the owner reads of an error no command handled, and the exit code. */
function failureOf(error: unknown): [text: string, code: number] {
	// node:util parseArgs (unknown option, missing value, `--days -1`): an argument mistake, so a usage error.
	if (isParseArgsError(error)) return [`${parseArgsReason(joinLines(error.message))} (jabbu-pocket --help)`, 2];
	if (!isConfigError(error)) return [escapeControl(String(error)), 1];
	const text = escapeControl(error.message);
	// A relative JABBU_HOME names a different home per cwd: a usage error, like a bad flag.
	if (error.code === "home_relative") return [text, 2];
	// A missing home (or config) before `init` names the next command: the bare `home_missing: <path>` does not.
	const isMissing = error.code === "home_missing" || error.code === "config_missing";
	return [isMissing ? `${text} (no home yet: run the \`init\` command first)` : text, 1];
}

/** A `ConfigError` from `../config` (name + string `code`), recognised by shape: the module is loaded lazily. */
function isConfigError(error: unknown): error is Error & { code: string } {
	return error instanceof Error && error.name === "ConfigError" && "code" in error && typeof error.code === "string";
}
