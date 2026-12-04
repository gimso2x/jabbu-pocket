import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ConfigError, defaultHomeDir, loadConfig } from "../config";
import { callDaemonWhenUp, IpcNoResponse } from "../daemon/ipc";
import { isRecord } from "../omp/type-guards";
import type { doctorCommand as DoctorCommand } from "./doctor";
import type { GatesCommandDeps } from "./gates";
import { joinLines, parseArgsReason } from "./linear-text";

// Every command module is imported where its `case` runs: a short-lived call (`status`, `inject`, `tasks`) loads only
// its own imports, not the daemon's and the dashboard's.

/** How long `inject` keeps trying while no daemon listens (a restart takes up to about two minutes). */
const INJECT_WAIT_MS = 180_000;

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

async function freezeCommand(args: string[], homeDir: string): Promise<number> {
	const { writeFreeze } = await import("../ops/freeze");
	const { values } = parseArgs({ args, options: { reason: { type: "string" } } });
	if (!existsSync(homeDir) || !statSync(homeDir).isDirectory()) {
		process.stderr.write(`freeze: no home at ${homeDir} (not a directory)\n`);
		return 1;
	}
	const state = writeFreeze(homeDir, {
		...(values.reason === undefined ? {} : { reason: values.reason }),
		by: "cli",
		now: Date.now(),
	});
	process.stdout.write(
		`frozen since=${state.since} by=${state.by}${state.reason === "" ? "" : ` reason=${JSON.stringify(state.reason)}`}\n`,
	);
	return 0;
}

async function unfreezeCommand(args: string[], homeDir: string): Promise<number> {
	const { clearFreeze, freezePath, readFreeze } = await import("../ops/freeze");
	if (parseArgs({ args, options: {}, allowPositionals: true }).positionals.length > 0) {
		process.stderr.write("usage: jabbu-pocket unfreeze\n");
		return 2;
	}
	const was = readFreeze(homeDir) !== undefined;
	try {
		clearFreeze(homeDir);
	} catch (error) {
		// Whatever blocks the removal or the unfrozen-at stamp: FROZEN stays, the owner learns the path and errno.
		const { code, path, dest } = error as NodeJS.ErrnoException & { dest?: string };
		process.stderr.write(`unfreeze: ${dest ?? path ?? freezePath(homeDir)}: ${code ?? String(error)}\n`);
		return 1;
	}
	process.stdout.write(was ? "unfrozen\n" : "not frozen\n");
	return 0;
}

async function injectCommand(args: string[], homeDir: string): Promise<number> {
	const { values } = parseArgs({
		args,
		options: {
			origin: { type: "string" },
			"as-owner": { type: "boolean" },
			text: { type: "string" },
			quoted: { type: "string" },
			thread: { type: "string" },
		},
	});
	if (!values["as-owner"] || values.origin === undefined || values.text === undefined) {
		process.stderr.write(`inject needs --origin, --as-owner and --text\n${(await import("./help")).USAGE}`);
		return 2;
	}
	// The daemon posts its marker before it judges the text: a blank text would leave an empty marker behind.
	if (values.text.trim() === "") {
		process.stderr.write("inject: --text is empty; give the message text\n");
		return 2;
	}
	// A detached follow-up started without JABBU_HOME lands on the default home, where no daemon will ever come up:
	// say so now instead of waiting out INJECT_WAIT_MS and failing as if the daemon were restarting.
	if (!existsSync(join(homeDir, "config.json"))) {
		process.stderr.write(`inject: ${homeDir} is not a jabbu home (no config.json); set JABBU_HOME to the bot's home\n`);
		return 1;
	}
	let response: unknown;
	try {
		// A detached follow-up may fire while the daemon restarts: wait for the next one instead of losing the message.
		response = await callDaemonWhenUp(
			join(homeDir, "jabbu.sock"),
			{
				op: "inject",
				origin: values.origin,
				asOwner: true,
				text: values.text,
				quoted: values.quoted,
				thread: values.thread,
			},
			INJECT_WAIT_MS,
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof IpcNoResponse) {
			// The request went out: the daemon may already have posted the marker and queued the message.
			process.stderr.write(
				`inject: no daemon answer (${message}) — the request may have been delivered; check the conversation before retrying\n`,
			);
		} else process.stderr.write(`inject: daemon not reachable (${message})\n`);
		return 1;
	}
	if (isRecord(response) && response.ok === true && "nonce" in response && "threadRef" in response) {
		process.stdout.write(`${JSON.stringify({ nonce: response.nonce, threadRef: response.threadRef })}\n`);
		return 0;
	}
	const reason = isRecord(response) && "error" in response ? String(response.error) : "unknown";
	process.stderr.write(`inject failed: ${reason}\n`);
	return 1;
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
		const homeDir = resolve(defaultHomeDir(env));
		// `<command> --help` (exactly that one argument) is the only shape `commandHelp` answers.
		const help =
			command !== undefined && rest.length === 1 && rest[0] === "--help"
				? (await import("./help")).commandHelp(command, rest)
				: undefined;
		if (help !== undefined) {
			process.stdout.write(help);
			return 0;
		}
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
				return (await import("./gc")).gcCommand(rest, homeDir);
			case "backup":
				return await (await import("./backup")).backupCommand(rest, homeDir);
			case "check-backup-migrates":
				return (await import("./check-backup-migrates")).checkBackupMigratesCommand(rest);
			case "freeze":
				return await freezeCommand(rest, homeDir);
			case "unfreeze":
				return await unfreezeCommand(rest, homeDir);
			case "gates":
				return (await import("./gates")).gatesCommand(rest, homeDir, await hostLoadDeps(env));
			case "inject":
				return await injectCommand(rest, homeDir);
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
			case "omp":
				return await (await import("./omp")).ompCommand(rest, homeDir, env);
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
			case "eval":
				return await (await import("./eval")).evalCommand(rest, homeDir, env);
			case "dashboard":
				return await (await import("./dashboard")).dashboardCommand(rest, homeDir);
			case "trace-inputs":
				return (await import("./trace-inputs")).traceInputsCommand(rest, homeDir, env);
			default:
				if ((command === "version" || command === "--version") && rest.length === 0) return versionCommand();
				process.stderr.write((await import("./help")).USAGE);
				return command === undefined || ((command === "--help" || command === "help") && rest.length === 0) ? 0 : 2;
		}
	} catch (error) {
		// node:util parseArgs (unknown option, missing value, `--days -1`): an argument mistake, so a usage error.
		if (isParseArgsError(error)) {
			process.stderr.write(`${command}: ${parseArgsReason(joinLines(error.message))} (jabbu-pocket --help)\n`);
			return 2;
		}
		// A relative JABBU_HOME names a different home per cwd: a usage error, like a bad flag.
		if (error instanceof ConfigError && error.code === "home_relative") {
			process.stderr.write(`${command}: ${error.message}\n`);
			return 2;
		}
		process.stderr.write(`${command}: ${error instanceof ConfigError ? error.message : String(error)}\n`);
		return 1;
	}
}

function isParseArgsError(error: unknown): error is Error {
	return error instanceof Error && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS_");
}
