/** A path for a command the owner pastes into a shell: plain paths stay as they are, anything else is single-quoted. */
export function shellPathArg(path: string): string {
	return /^[\w/.,:@+=-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`;
}
