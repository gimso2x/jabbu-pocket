import { accessSync, chmodSync, constants, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { errorCode } from "../attempt";
import { defaultHomeDir, HOME_MODE, SECRET_MODE, workspaceConflict } from "../config";
import { remoteShellQuote } from "../dispatch/omp";
import { badArguments, command, usageError } from "./command";
import { lstatSafe } from "./home-config";
import { INIT_USAGE } from "./usage";

const SNOWFLAKE = /^[0-9]{17,20}$/;
const CONTROL_CHARS = /\p{Cc}/u;
const hasControlChars = (value?: string): boolean => value !== undefined && CONTROL_CHARS.test(value);

function refuse(message: string): never {
	usageError(`init: ${message}`, INIT_USAGE);
}

/** `jabbu-pocket init`: every argument is checked before anything is created, so a refused run leaves no trace. */
export const initCommand = command(init, badArguments("init", INIT_USAGE));

function init(args: string[], env: Record<string, string | undefined>): number {
	const { values } = parseArgs({
		args,
		options: {
			owner: { type: "string" },
			platform: { type: "string" },
			"app-id": { type: "string" },
			omp: { type: "string" },
			workspace: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help === true) {
		process.stdout.write(INIT_USAGE);
		return 0;
	}
	if ((values.platform ?? "discord") !== "discord") refuse("--platform must be discord");
	if (values.owner === undefined || !SNOWFLAKE.test(values.owner))
		refuse("--owner must be a Discord id (17-20 digits)");
	if (values["app-id"] === undefined || !SNOWFLAKE.test(values["app-id"]))
		refuse("--app-id must be a Discord id (17-20 digits)");
	// An empty value would resolve to the current directory; leave the option out to get the default instead.
	if (values.omp === "") refuse("--omp is empty; leave it out to use omp on PATH");
	if (values.omp !== undefined && !isAbsolute(values.omp)) refuse("--omp must be an absolute path");
	if (values.workspace === "") refuse("--workspace is empty; leave it out to use <home>/workspace");
	if (values.workspace !== undefined && !isAbsolute(values.workspace)) refuse("--workspace must be absolute");
	const omp = values.omp === undefined ? Bun.which("omp", { PATH: env.PATH ?? "" }) : resolve(values.omp);
	if (omp === null) refuse("omp not found on PATH; pass --omp <absolute path to omp>");
	if (hasControlChars(values.omp) || hasControlChars(omp)) refuse("--omp contains control characters");
	if (!existsSync(omp)) refuse(`--omp ${omp} does not exist`);
	if (!statSync(omp).isFile()) refuse(`--omp ${omp} is a directory, not the omp executable`);
	try {
		accessSync(omp, constants.X_OK);
	} catch {
		refuse(`--omp ${omp} is not executable`);
	}

	const homeDir = resolve(defaultHomeDir(env));
	if (hasControlChars(env.JABBU_HOME) || hasControlChars(homeDir)) refuse("home contains control characters");
	const configPath = join(homeDir, "config.json");
	if (lstatSafe(configPath) !== undefined) refuse(`${configPath} already exists; nothing changed`);
	const workspaceDir = resolve(values.workspace ?? join(homeDir, "workspace"));
	if (hasControlChars(values.workspace) || hasControlChars(workspaceDir)) refuse("--workspace contains control chars");
	const secretsDir = join(homeDir, "secrets");
	const conflict = workspaceConflict(homeDir, workspaceDir);
	if (conflict !== undefined) refuse(`--workspace ${workspaceDir} ${conflict}`);
	// mkdir fails halfway (raw EEXIST/ENOTDIR, a bare home left behind) when a file or dangling link sits in the path.
	for (const [label, dir] of [
		["home", homeDir],
		["home", secretsDir],
		["--workspace", workspaceDir],
	] as const) {
		let existing = dir;
		while (lstatSafe(existing) === undefined && dirname(existing) !== existing) existing = dirname(existing);
		if (statSync(existing, { throwIfNoEntry: false })?.isDirectory() !== true)
			refuse(`${label} ${dir}: ${existing} is not a directory`);
	}
	// chmod follows links: a home or secrets/ that is a symlink (or not a directory) would change a path outside.
	for (const dir of [homeDir, secretsDir]) {
		const st = lstatSafe(dir);
		if (st !== undefined && (st.isSymbolicLink() || !st.isDirectory()))
			refuse(`home ${dir} is a symlink or not a directory; nothing changed`);
	}
	mkdirSync(homeDir, { recursive: true, mode: HOME_MODE });
	chmodSync(homeDir, HOME_MODE);
	mkdirSync(secretsDir, { recursive: true, mode: HOME_MODE });
	chmodSync(secretsDir, HOME_MODE);
	if (mkdirSync(workspaceDir, { recursive: true }) !== undefined) chmodSync(workspaceDir, HOME_MODE); // undefined when pre-existing: chmod only a workspace init created
	const config = {
		schemaVersion: 1,
		channels: {
			discord: {
				ownerUserId: values.owner,
				botTokenFile: "secrets/discord-bot-token",
				applicationId: values["app-id"],
			},
		},
		ompExecutable: omp,
		workspaceDir,
		sessionRetentionDays: 30,
	};
	try {
		writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: SECRET_MODE, flag: "wx" });
	} catch (error) {
		if (errorCode(error) !== "EEXIST") throw error;
		refuse(`${configPath} already exists; nothing changed`);
	}
	chmodSync(configPath, SECRET_MODE);

	const homePrefix = env.JABBU_HOME ? `JABBU_HOME=${remoteShellQuote(homeDir)} ` : "";
	process.stdout.write(
		`init_done home=${homeDir} config=${configPath} workspace=${workspaceDir}\n` +
			"next: put the Discord bot token into a file (never into chat or shell history), then run doctor:\n" +
			"  umask 077\n" +
			`  cat > ${remoteShellQuote(join(secretsDir, "discord-bot-token"))}   # paste the bot token then Ctrl-D\n` +
			`  ${homePrefix}jb doctor   # source checkout without bun link: bun src/main.ts doctor\n`,
	);
	return 0;
}
