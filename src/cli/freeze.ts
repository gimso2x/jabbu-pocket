import { existsSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import { escapeControl } from "../escape-control";
import { command, fail, out, usageError } from "./command";

// Lazy `../ops/freeze` imports keep `jabbu-pocket --help` and unrelated commands from loading the freeze module
// (the CLI loads each command's imports only where its entry runs — see src/cli/index.ts).

/** A mistyped `JABBU_HOME` must not read as "not frozen" while the real bot stays frozen. */
function needHome(name: string, homeDir: string): void {
	if (!existsSync(homeDir) || !statSync(homeDir).isDirectory())
		fail(`${name}: no home at ${escapeControl(homeDir)} (not a directory)`);
}

export const freezeCommand = command(async (args: string[], homeDir: string) => {
	const { writeFreeze } = await import("../ops/freeze");
	const { values } = parseArgs({ args, options: { reason: { type: "string" } } });
	needHome("freeze", homeDir);
	const { since, by, reason } = writeFreeze(homeDir, { ...values, by: "cli", now: Date.now() });
	out(`frozen since=${since} by=${by}${reason === "" ? "" : ` reason=${JSON.stringify(reason)}`}`);
	return 0;
});

export const unfreezeCommand = command(async (args: string[], homeDir: string) => {
	const { clearFreeze, freezePath, readFreeze } = await import("../ops/freeze");
	if (parseArgs({ args, options: {}, allowPositionals: true }).positionals.length > 0)
		usageError("usage: jabbu-pocket unfreeze");
	needHome("unfreeze", homeDir);
	const was = readFreeze(homeDir) !== undefined;
	try {
		clearFreeze(homeDir);
	} catch (error) {
		// Whatever blocks the removal or the unfrozen-at stamp: FROZEN stays, the owner learns the path and errno.
		const { code, path, dest } = error as NodeJS.ErrnoException & { dest?: string };
		fail(`unfreeze: ${escapeControl(dest ?? path ?? freezePath(homeDir))}: ${escapeControl(code ?? String(error))}`);
	}
	out(was ? "unfrozen" : "not frozen");
	return 0;
});
