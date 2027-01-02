/**
 * How a brief names a bot home. One machine runs several bots, each in its own home: `~/.jabbu`, a named install's
 * `~/.jabbu-<name>`, or any directory `JABBU_HOME` points at. The first two are known by name; the last only by asking.
 */

import { homedir } from "node:os";
import { posix } from "node:path";
import { realOrSelf } from "./forbidden-paths";
import { escapeRegExp } from "./handoff-remote-vcs";
import { edited, type Spelling } from "./shell-spelling";

/**
 * Regex source of a bot home's directory name: `.jabbu`, `.jabbu-work`, or a glob or brace list of them (`.jabbu*`).
 * Capped, so a line of `.jabbu-`s is not read to its end from each of them.
 */
export const BOT_HOME_NAME = "\\.jabbu(?:[-*?[{][^\\s/;&|`'\"\\\\]{0,40})?";

/** A directory name as a shell word may spell it: each character that is not plain may have a `\` before it (`my\ bot`). */
const spelledName = (name: string): string =>
	Array.from(name, (char) => (/[\w.-]/.test(char) ? escapeRegExp(char) : `\\\\?${escapeRegExp(char)}`)).join("");

/** What a slash of a path may be written as: `/`, `//`, `/./`. */
const SLASH = "/(?:\\.?/)*";

/**
 * A reading of a line with this bot's home written as `~/.jabbu`, the name every rule knows, so a home of any other name
 * (`JABBU_HOME=/srv/bot`) is judged the same. The home counts where a path starts: absolute (as configured or with its
 * symlinks resolved), or from `~`, `$HOME` or `${HOME}`. Not read: a path to
 * it from another directory (`cd /srv; cat bot/secrets/x`), or one that climbs back to it (`/srv/x/../bot`).
 */
export function botHomeReader(homeDir: string): (spelling: Spelling) => Spelling {
	const userHome = homedir();
	const spelled = [...new Set([homeDir, realOrSelf(homeDir)])].flatMap((home) => {
		const names = posix.normalize(home).split("/").filter(Boolean);
		if (names.length === 0) return []; // `/` is every path's start.
		const absolute = SLASH + names.map(spelledName).join(SLASH);
		const below = posix.relative(userHome, home);
		if (below === ".." || below.startsWith("../")) return [absolute];
		const tail = below === "" ? "" : SLASH + below.split("/").map(spelledName).join(SLASH);
		return [absolute, `(?:~|\\$HOME|\\$\\{HOME\\})${tail}`];
	});
	if (spelled.length === 0) return (spelling) => spelling;
	const home = `(?:${spelled.join("|")})`;
	// Quotes around the home alone (`"/srv/my bot"/secrets`) go with it, both or neither.
	const pattern = new RegExp(`(["'])${home}\\1(?=/)|(?<![\\w./~$}-])${home}(?![\\w-]|\\.\\w)`, "g");
	return (spelling) => {
		const edits = Array.from(spelling.text.matchAll(pattern), (m) => ({
			start: m.index,
			end: m.index + m[0].length,
			insert: "~/.jabbu",
		}));
		return edited(spelling, edits);
	};
}
