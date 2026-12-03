import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

export const UNITS_USAGE = `  units render [--out <dir>] [--dry-run] [--instance <name>]
                                 fill packaging/*.service|*.timer with this bun, this checkout and HOME (plus
                                 JABBU_HOME when set) and write them to --out (default ~/.config/systemd/user);
                                 --dry-run prints '# <file>' + content instead; an existing file with other content is
                                 never overwritten (exit 2, nothing written); never runs systemctl;
                                 --instance <name> (^[a-z][a-z0-9-]{0,23}$, needs JABBU_HOME) renders a second install
                                 as jabbu-<name>[-backup|-gc].service|timer, without the dashboard unit; backup, gc,
                                 dashboard and names ending in -backup/-gc/-dashboard are taken by other units' names
`;

const CONTROL_CHARS = /\p{Cc}/u;
const INSTANCE_NAME = /^[a-z][a-z0-9-]{0,23}$/;

/** The checkout this file belongs to: src/cli/units.ts → repo root. */
const REPO_DIR = resolve(import.meta.dir, "..", "..");
const PACKAGING_DIR = join(REPO_DIR, "packaging");

interface UnitValues {
	bun: string;
	repoDir: string;
	home: string;
	/** Absolute; set only when the caller's environment has JABBU_HOME. */
	jabbuHome?: string;
}

type RenderedUnit = { name: string; text: string };

/** Characters that need no quoting in a unit file word. */
const PLAIN_WORD = /^[\w/.,:@+=-]+$/;

/** Fills `@BUN@`, `@REPO_DIR@`, `@HOME@`, `@PATH@`; `.service` units also get `Environment=JABBU_HOME=` when set. */
export function renderUnit(name: string, template: string, values: UnitValues): string {
	const path = [
		...new Set([
			dirname(values.bun),
			join(values.home, ".local", "bin"),
			join(values.home, ".bun", "bin"),
			"/usr/local/bin",
			"/usr/bin",
			"/bin",
		]),
	].join(":");
	// systemd expands `%` specifiers in ExecStart= and Environment=; `$` only on command lines, where `$$` is literal.
	// A word with anything but plain characters goes out double-quoted; only ExecStart words are `$`-doubled (Environment= takes `$` literally).
	const dollar = (value: string): string => value.replace(/\$/g, () => "$$");
	const word = (value: string) => (PLAIN_WORD.test(value) ? value : `"${value.replace(/[\\"]/g, "\\$&")}"`);
	const plain: Record<string, string> = {
		BUN: values.bun,
		REPO_DIR: values.repoDir,
		HOME: values.home,
		PATH: path,
	};
	// One pass over the template: a substituted value is never scanned again, so a placeholder-looking path stays literal.
	// `ExecStart=` keeps whatever flags the template puts between the bun and the checkout (`--no-env-file`): they are the
	// template author's words, so they go out as written, only the two paths are quoted and `%`-escaped.
	let text = template.replace(
		/^Environment=PATH=@PATH@$|^(ExecStart=)@BUN@((?: +\S+)*) @REPO_DIR@(\S*)|@(BUN|REPO_DIR|HOME|PATH)@/gm,
		(
			_match,
			key: string | undefined,
			flags: string | undefined,
			rest: string | undefined,
			name: string | undefined,
		) => {
			if (name !== undefined) return (plain[name] as string).replaceAll("%", "%%");
			if (key !== undefined) {
				return `${key}${dollar(word(values.bun)).replaceAll("%", "%%")}${flags ?? ""} ${dollar(word(`${values.repoDir}${rest ?? ""}`)).replaceAll("%", "%%")}`;
			}
			return `Environment=${word(`PATH=${path}`).replaceAll("%", "%%")}`;
		},
	);
	if (values.jabbuHome !== undefined && name.endsWith(".service")) {
		// systemd splits an unquoted value at spaces and expands `%`; a plain path stays unquoted so installed units match.
		const line = `Environment=${word(`JABBU_HOME=${values.jabbuHome}`).replaceAll("%", "%%")}`;
		text = text.replace(/^\[Service\]\n/m, () => `[Service]\n${line}\n`);
	}
	return text;
}

/** `jabbu.service` → `jabbu-<instance>.service`, `jabbu-gc.timer` → `jabbu-<instance>-gc.timer`. */
const instanceUnitName = (name: string, instance: string): string =>
	name.replace(/^jabbu(?=[-.])/, `jabbu-${instance}`);

/**
 * Every unit template under packaging/, rendered, in file-name order. With `instance` the units are renamed
 * (file names, the `After=`/`Requires=`/`Description=` references) and the dashboard unit is left out.
 */
function renderUnits(values: UnitValues, instance?: string): RenderedUnit[] {
	return readdirSync(PACKAGING_DIR)
		.filter((name) => name.endsWith(".service") || name.endsWith(".timer"))
		.filter((name) => instance === undefined || name !== "jabbu-dashboard.service")
		.sort()
		.map((name) => {
			const text = renderUnit(name, readFileSync(join(PACKAGING_DIR, name), "utf8"), values);
			if (instance === undefined) return { name, text };
			return {
				name: instanceUnitName(name, instance),
				text: text
					.replace(/^Description=jabbu(?=[ :])/m, `Description=jabbu-${instance}`)
					.replace(
						/^(After=|Requires=|Unit=)(jabbu-\S+)$/gm,
						(_m, key: string, unit: string) => `${key}${instanceUnitName(unit, instance)}`,
					),
			};
		});
}

/** A symlink whose target is missing: `existsSync` says false, yet a write through it creates the target. */
function isDanglingLink(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink() && !existsSync(path);
	} catch {
		return false;
	}
}

function usage(message: string): number {
	process.stderr.write(`units: ${message}\n${UNITS_USAGE}`);
	return 2;
}

/** `jabbu-pocket units render`: writes only when no target differs, so an installed unit is never silently replaced. */
export function unitsCommand(args: string[], env: Record<string, string | undefined>): number {
	const [sub, ...rest] = args;
	// No subcommand is a usage error; an unknown one is a one-line usage error like every other command.
	if (sub === undefined) return usage("missing subcommand");
	if (sub !== "render") {
		process.stderr.write(`units: unknown subcommand ${sub} (jabbu-pocket --help)\n`);
		return 2;
	}
	let values: { out?: string; "dry-run"?: boolean; instance?: string };
	try {
		({ values } = parseArgs({
			args: rest,
			options: { out: { type: "string" }, "dry-run": { type: "boolean" }, instance: { type: "string" } },
		}));
	} catch (error) {
		return usage(error instanceof Error ? error.message : String(error));
	}
	// An empty JABBU_HOME is unset, as in config.ts: the default ~/.jabbu, no Environment= line.
	const raw = env.JABBU_HOME;
	const h = raw && (raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw);
	const jabbuHome = h ? resolve(h) : undefined;
	if (jabbuHome !== undefined && CONTROL_CHARS.test(jabbuHome))
		return usage("JABBU_HOME contains a control character; a unit file cannot carry it");
	if (values.out === "") return usage("--out is empty; leave it out to use ~/.config/systemd/user");
	const instance = values.instance;
	if (instance !== undefined) {
		if (!INSTANCE_NAME.test(instance)) return usage(`--instance must match ${INSTANCE_NAME.source}`);
		// `jabbu-backup.service` etc. already name the default install's units: such an instance would overwrite them.
		if (["backup", "gc", "dashboard"].includes(instance))
			return usage(`--instance ${instance} collides with the default install's jabbu-${instance} units`);
		// `jabbu-a-backup.service` is instance `a`'s backup unit: an instance `a-backup` would share its file names.
		const suffix = /-(backup|gc|dashboard)$/.exec(instance)?.[1];
		if (suffix !== undefined)
			return usage(`--instance ${instance} ends in -${suffix}, the name of another instance's ${suffix} units`);
		if (jabbuHome === undefined) return usage("--instance needs JABBU_HOME (a second install needs its own home)");
	}
	// An empty HOME is unset (as JABBU_HOME above): a relative one would put PATH entries and --out under the cwd.
	const home = env.HOME || homedir();
	if (CONTROL_CHARS.test(home)) return usage("HOME contains a control character; a unit file cannot carry it");
	// bun and the checkout land in ExecStart= like HOME in Environment=: a line break would split the directive.
	for (const [label, value] of [
		["bun", process.execPath],
		["the checkout path", REPO_DIR],
	] as const) {
		if (CONTROL_CHARS.test(value)) return usage(`${label} contains a control character; a unit file cannot carry it`);
	}
	const units = renderUnits(
		{
			bun: process.execPath,
			repoDir: REPO_DIR,
			home,
			...(jabbuHome === undefined ? {} : { jabbuHome }),
		},
		instance,
	);
	if (values["dry-run"] === true) {
		for (const unit of units) process.stdout.write(`# ${unit.name}\n${unit.text}`);
		return 0;
	}

	const outDir = resolve(values.out ?? join(home, ".config", "systemd", "user"));
	// The nearest existing ancestor must be a directory, or mkdir fails halfway with a raw EEXIST/ENOTDIR.
	let existing = outDir;
	while (!existsSync(existing) && dirname(existing) !== existing) {
		if (isDanglingLink(existing)) return usage(`--out ${outDir}: ${existing} is a symlink to a missing path`);
		existing = dirname(existing);
	}
	if (!statSync(existing).isDirectory()) return usage(`--out ${outDir}: ${existing} is not a directory`);
	for (const unit of units) {
		const path = join(outDir, unit.name);
		if (isDanglingLink(path)) return usage(`--out ${outDir}: ${path} is a symlink to a missing path`);
		if (existsSync(path) && !statSync(path).isFile()) return usage(`--out ${outDir}: ${path} is not a file`);
	}
	const plan = units.map((unit) => {
		const path = join(outDir, unit.name);
		const existing = existsSync(path) ? readFileSync(path, "utf8") : undefined;
		return { ...unit, path, state: existing === undefined ? "new" : existing === unit.text ? "same" : "differs" };
	});
	const differing = plan.filter((unit) => unit.state === "differs");
	if (differing.length > 0) {
		for (const unit of differing) process.stderr.write(`units differs file=${unit.path}\n`);
		process.stderr.write(
			`units: ${differing.length} installed unit(s) differ from the rendered ones; nothing written (compare with --dry-run, move them away to replace)\n`,
		);
		return 2;
	}
	try {
		mkdirSync(outDir, { recursive: true });
		for (const unit of plan) {
			if (unit.state === "new") writeFileSync(unit.path, unit.text, { mode: 0o644 });
			process.stdout.write(`units ${unit.state === "new" ? "written" : "unchanged"} file=${unit.path}\n`);
		}
	} catch (error) {
		return usage(`--out ${outDir}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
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
