/**
 * The stderr text of a missing or unknown subcommand: no subcommand prints the usage (`head` is the part after the
 * command name, `body` the usage lines), an unknown one is a one-line usage error like every other command.
 */
export function subcommandError(command: string, sub: string | undefined, head: string, body: string): string {
	if (sub !== undefined) return `${command}: unknown subcommand ${sub} (jabbu-pocket --help)\n`;
	return `usage: jabbu-pocket ${command}${head === "" ? "" : ` ${head}`}\n${body}`;
}
