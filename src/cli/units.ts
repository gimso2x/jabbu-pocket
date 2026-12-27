import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { errorCode } from "../attempt";
import { instanceConflict, renderUnits } from "../ops/units-render";
import { badArguments, command, fail, out, usageError, warn } from "./command";
import { lstatSafe } from "./home-config";
import { UNITS_USAGE } from "./usage";

const CONTROL_CHARS = /\p{Cc}/u;
const INSTANCE_NAME = /^[a-z][a-z0-9-]{0,23}$/;

/** The checkout this file belongs to: src/cli/units.ts → repo root. */
const REPO_DIR = resolve(import.meta.dir, "..", "..");

/** A symlink whose target is missing: `existsSync` says false, yet a write through it creates the target. */
const isDanglingLink = (path: string): boolean => lstatSafe(path)?.isSymbolicLink() === true && !existsSync(path);

function refuse(message: string): never {
	usageError(`units: ${message}`, UNITS_USAGE);
}

/** `jabbu-pocket units render`: writes only when no target differs, so an installed unit is never silently replaced. */
export const unitsCommand = command(render, badArguments("units", UNITS_USAGE));

function render(args: string[], env: Record<string, string | undefined>, bun: string = process.execPath): number {
	const [sub, ...rest] = args;
	// No subcommand is a usage error; an unknown one is a one-line usage error like every other command.
	if (sub === undefined) refuse("missing subcommand");
	if (sub !== "render") usageError(`units: unknown subcommand ${sub} (jabbu-pocket --help)`);
	const { values } = parseArgs({
		args: rest,
		options: { out: { type: "string" }, "dry-run": { type: "boolean" }, instance: { type: "string" } },
	});
	// An empty JABBU_HOME is unset, as in config.ts: the default ~/.jabbu, no Environment= line.
	const raw = env.JABBU_HOME;
	const h = raw && (raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw);
	const jabbuHome = h ? resolve(h) : undefined;
	if (jabbuHome !== undefined && CONTROL_CHARS.test(jabbuHome))
		refuse("JABBU_HOME contains a control character; a unit file cannot carry it");
	if (values.out === "") refuse("--out is empty; leave it out to use ~/.config/systemd/user");
	// An empty HOME is unset (as JABBU_HOME above): a relative one would put PATH entries and --out under the cwd.
	const home = env.HOME || homedir();
	if (CONTROL_CHARS.test(home)) refuse("HOME contains a control character; a unit file cannot carry it");
	if (!isAbsolute(home)) refuse("HOME is a relative path; unit files need an absolute one");
	const instance = values.instance;
	if (instance !== undefined) {
		if (!INSTANCE_NAME.test(instance)) refuse(`--instance must match ${INSTANCE_NAME.source}`);
		// `jabbu-backup.service` etc. already name the default install's units: such an instance would overwrite them.
		if (["backup", "gc", "dashboard"].includes(instance))
			refuse(`--instance ${instance} collides with the default install's jabbu-${instance} units`);
		// `jabbu-a-backup.service` is instance `a`'s backup unit: an instance `a-backup` would share its file names.
		const suffix = /-(backup|gc|dashboard)$/.exec(instance)?.[1];
		if (suffix !== undefined)
			refuse(`--instance ${instance} ends in -${suffix}, the name of another instance's ${suffix} units`);
		if (jabbuHome === undefined) refuse("--instance needs JABBU_HOME (a second install needs its own home)");
		const conflict = instanceConflict(instance, jabbuHome, home);
		if (conflict !== undefined) refuse(conflict);
	}
	// bun and the checkout land in ExecStart= like HOME in Environment=: a line break would split the directive.
	for (const [label, value] of [
		["bun", bun],
		["the checkout path", REPO_DIR],
	] as const) {
		if (CONTROL_CHARS.test(value)) refuse(`${label} contains a control character; a unit file cannot carry it`);
	}
	if (/["'\\]/.test(bun))
		refuse(`bun is at ${bun}; systemd refuses a command path with a quote or backslash: install bun elsewhere`);
	const units = renderUnits({ bun, repoDir: REPO_DIR, home, jabbuHome }, instance);
	if (values["dry-run"] === true) {
		for (const unit of units) process.stdout.write(`# ${unit.name}\n${unit.text}`);
		return 0;
	}

	const outDir = resolve(values.out ?? join(home, ".config", "systemd", "user"));
	// The nearest existing ancestor must be a directory, or mkdir fails halfway with a raw EEXIST/ENOTDIR.
	let existing = outDir;
	while (!existsSync(existing) && dirname(existing) !== existing) {
		if (isDanglingLink(existing)) refuse(`--out ${outDir}: ${existing} is a symlink to a missing path`);
		existing = dirname(existing);
	}
	if (!statSync(existing).isDirectory()) refuse(`--out ${outDir}: ${existing} is not a directory`);
	for (const unit of units) {
		const path = join(outDir, unit.name);
		if (isDanglingLink(path)) refuse(`--out ${outDir}: ${path} is a symlink to a missing path`);
		if (existsSync(path) && !statSync(path).isFile()) refuse(`--out ${outDir}: ${path} is not a file`);
	}
	const plan = units.map((unit) => {
		const path = join(outDir, unit.name);
		const existing = existsSync(path) ? readFileSync(path, "utf8") : undefined;
		return { ...unit, path, state: existing === undefined ? "new" : existing === unit.text ? "same" : "differs" };
	});
	const differing = plan.filter((unit) => unit.state === "differs");
	if (differing.length > 0) {
		for (const unit of differing) warn(`units differs file=${unit.path}`);
		fail(
			`units: ${differing.length} installed unit(s) differ from the rendered ones; nothing written (compare with --dry-run, move them away to replace)`,
			2,
		);
	}
	try {
		mkdirSync(outDir, { recursive: true });
		for (const unit of plan) {
			if (unit.state === "new") writeFileSync(unit.path, unit.text, { mode: 0o644 });
			out(`units ${unit.state === "new" ? "written" : "unchanged"} file=${unit.path}`);
		}
	} catch (error) {
		refuse(`--out ${outDir}: ${errorCode(error) ?? String(error)}`);
	}
	const base = instance === undefined ? "jabbu" : `jabbu-${instance}`;
	process.stdout.write(
		[
			"next (not run by jabbu):",
			"  systemctl --user daemon-reload",
			`  systemctl --user enable --now ${base}`,
			`  systemctl --user enable --now ${base}-backup.timer ${base}-gc.timer`,
			"",
		].join("\n"),
	);
	return 0;
}
