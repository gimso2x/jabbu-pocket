import { homedir } from "node:os";

const LEFT_PATH_CHAR = /[A-Za-z0-9_./-]/;
const RIGHT_NAME_CHAR = /[A-Za-z0-9_.-]/;

/** Replaces the current user's home directory path (e.g. `/home/alice`) with `~` at path boundaries. */
export function maskHomePath(text: string, home = process.env.HOME ?? homedir()): string {
	const base = home.replace(/\/+$/, "");
	if (base.length <= 1 || !text.includes(base)) return text;
	let out = "";
	let cursor = 0;
	let at = text.indexOf(base);
	while (at !== -1) {
		const end = at + base.length;
		const leftOk = at === 0 || !LEFT_PATH_CHAR.test(text[at - 1] ?? "");
		const rightOk = end === text.length || text[end] === "/" || !RIGHT_NAME_CHAR.test(text[end] ?? "");
		if (leftOk && rightOk) {
			out += `${text.slice(cursor, at)}~`;
			cursor = end;
			at = text.indexOf(base, end);
		} else {
			at = text.indexOf(base, at + 1);
		}
	}
	return cursor === 0 ? text : out + text.slice(cursor);
}
