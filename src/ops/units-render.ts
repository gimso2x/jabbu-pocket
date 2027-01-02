// The systemd user units under packaging/, rendered for one install, and the installed ones that differ from them.
// `jabbu-pocket units render` writes these; `doctor` (and through it `apply`) names an installed unit that differs, so
// a template fix (e.g. `OOMPolicy=continue`) that never reached a host's unit file is visible instead of silent.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { realOrPending } from "../config";
import { shellPathArg } from "./apply-shell-arg";

/** The doctor warning name of an installed unit that differs from its rendered one; `apply` reads these lines. */
export const UNITS_WARN = "units";

export interface UnitValues {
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
	// A word with anything but plain characters goes out double-quoted; only ExecStart arguments are `$`-doubled: systemd
	// takes the command path itself, like Environment=, literally and would look for a file named `$$`.
	const dollar = (value: string): string => value.replace(/\$/g, () => "$$");
	const word = (value: string) => (PLAIN_WORD.test(value) ? value : `"${value.replace(/[\\"]/g, "\\$&")}"`);
	const plain: Record<string, string> = {
		BUN: values.bun,
		REPO_DIR: values.repoDir,
		HOME: values.home,
		PATH: path,
	};
	// One pass over the template: a substituted value is never scanned again, so a placeholder-looking path stays literal.
	// `ExecStart=` keeps whatever flags the template puts between the bun and the checkout (`--no-env-file --config=/dev/null`): they are the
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
				return `${key}${word(values.bun).replaceAll("%", "%%")}${flags ?? ""} ${dollar(word(`${values.repoDir}${rest ?? ""}`)).replaceAll("%", "%%")}`;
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
 * Every unit template under `<repoDir>/packaging/`, rendered, in file-name order. With `instance` the units are renamed
 * (file names, the `After=`/`Requires=`/`Description=` references) and the dashboard unit is left out.
 */
export function renderUnits(values: UnitValues, instance?: string): RenderedUnit[] {
	const packagingDir = join(values.repoDir, "packaging");
	return readdirSync(packagingDir)
		.filter((name) => name.endsWith(".service") || name.endsWith(".timer"))
		.filter((name) => instance === undefined || name !== "jabbu-dashboard.service")
		.sort()
		.map((name) => {
			const text = renderUnit(name, readFileSync(join(packagingDir, name), "utf8"), values);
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

/** Why `units render` makes no units for `instance` on `jabbuHome` (a user with home `home`), and what to use instead. */
export function instanceConflict(instance: string, jabbuHome: string, home: string): string | undefined {
	// jabbu starts `jabbu-apply-*` units itself and counts `jabbu-w-*`/`jabbu-lane-*` as busy workers: a daemon or
	// timer under such a name would read as an apply that never ends, or as a worker.
	if (/^(apply|w|lane)(-|$)/.test(instance))
		return `--instance ${instance} is reserved (jabbu-apply-*, jabbu-w-* and jabbu-lane-* are jabbu's own units); use a name that does not start with apply, w or lane, e.g. bot2`;
	const defaultHome = join(home, ".jabbu");
	return realOrPending(jabbuHome) === realOrPending(defaultHome)
		? `JABBU_HOME is the default install's home ${defaultHome}; two daemons cannot share it: set JABBU_HOME to another directory, e.g. ${defaultHome}-${instance}`
		: undefined;
}

/** A regular file's text, or `undefined` (missing, not a regular file — a FIFO would block the read — or unreadable). */
function readRegular(path: string): string | undefined {
	try {
		return statSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path, "utf8") : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The installed units of daemon unit `unit`'s set (`jabbu` or `jabbu-<instance>`, no `.service`, as `findDaemonUnits`
 * names it; with its backup/gc units) whose file differs from what `units render` writes for it now, and the
 * `units render` command line for that set, and `refused`: why that command no longer takes it. The render takes the
 * same inputs as that command run by this user
 * (`values`: this bun, HOME, the checkout) plus the unit's own JABBU_HOME when its file sets one, so a name is listed
 * exactly when that command would refuse with `differs`. Unit files only: a drop-in is the owner's own override. A
 * unit not installed is not listed.
 */
export function differingUnits(input: {
	unitDir: string;
	unit: string;
	homeDir: string;
	values: Omit<UnitValues, "jabbuHome">;
}): { differing: string[]; render: string; refused: string | undefined } {
	const { unitDir, unit, homeDir, values } = input;
	const instance = /^jabbu-(.+)$/.exec(unit)?.[1];
	const daemonText = readRegular(join(unitDir, `${unit}.service`));
	const jabbuHome = daemonText !== undefined && /^Environment="?JABBU_HOME=/m.test(daemonText) ? homeDir : undefined;
	const render = [
		jabbuHome === undefined ? "" : `JABBU_HOME=${shellPathArg(jabbuHome)} `,
		"jabbu-pocket units render",
		instance === undefined ? "" : ` --instance ${instance}`,
	].join("");
	const refused =
		instance === undefined || jabbuHome === undefined ? undefined : instanceConflict(instance, jabbuHome, values.home);
	if (daemonText === undefined || !existsSync(join(values.repoDir, "packaging")))
		return { differing: [], render, refused };
	const differing = renderUnits({ ...values, ...(jabbuHome === undefined ? {} : { jabbuHome }) }, instance)
		.filter((rendered) => {
			const installed = readRegular(join(unitDir, rendered.name));
			return installed !== undefined && installed !== rendered.text;
		})
		.map((rendered) => rendered.name);
	return { differing, render, refused };
}
