import { homedir } from "node:os";

let cachedBase = "";
let cachedPattern: RegExp | undefined;

/** Replaces the current user's home directory path (e.g. `/home/alice`) with `~` at path boundaries. */
export function maskHomePath(text: string, home = process.env.HOME ?? homedir()): string {
	const base = home.replace(/\/+$/, "");
	if (base.length <= 1 || !text.includes(base)) return text;
	if (base !== cachedBase || cachedPattern === undefined) {
		const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		cachedBase = base;
		cachedPattern = new RegExp(`(?<![A-Za-z0-9_./-])${escaped}(?![A-Za-z0-9_.-])`, "g");
	}
	return text.replace(cachedPattern, "~");
}

/** The inverse of {@link maskHomePath} for a path read back from masked text, to open it: a leading `~/` is the home. */
export function unmaskHomePath(path: string, home = process.env.HOME ?? homedir()): string {
	return path.startsWith("~/") ? `${home.replace(/\/+$/, "")}${path.slice(1)}` : path;
}
