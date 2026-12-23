import { existsSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import { escapeControl } from "../escape-control";

// Lazy `../ops/freeze` imports keep `jabbu-pocket --help` and unrelated commands from loading the freeze module
// (the CLI loads each command's imports only where its `case` runs — see src/cli/index.ts).

/** A mistyped `JABBU_HOME` must not read as "not frozen" while the real bot stays frozen. */
function hasHome(command: string, homeDir: string): boolean {
	if (existsSync(homeDir) && statSync(homeDir).isDirectory()) return true;
	process.stderr.write(`${command}: no home at ${escapeControl(homeDir)} (not a directory)\n`);
	return false;
}

export async function freezeCommand(args: string[], homeDir: string): Promise<number> {
	const { writeFreeze } = await import("../ops/freeze");
	const { values } = parseArgs({ args, options: { reason: { type: "string" } } });
	if (!hasHome("freeze", homeDir)) return 1;
	const state = writeFreeze(homeDir, {
		...(values.reason === undefined ? {} : { reason: values.reason }),
		by: "cli",
		now: Date.now(),
	});
	process.stdout.write(
		`frozen since=${state.since} by=${state.by}${state.reason === "" ? "" : ` reason=${JSON.stringify(state.reason)}`}\n`,
	);
	return 0;
}

export async function unfreezeCommand(args: string[], homeDir: string): Promise<number> {
	const { clearFreeze, freezePath, readFreeze } = await import("../ops/freeze");
	if (parseArgs({ args, options: {}, allowPositionals: true }).positionals.length > 0) {
		process.stderr.write("usage: jabbu-pocket unfreeze\n");
		return 2;
	}
	if (!hasHome("unfreeze", homeDir)) return 1;
	const was = readFreeze(homeDir) !== undefined;
	try {
		clearFreeze(homeDir);
	} catch (error) {
		// Whatever blocks the removal or the unfrozen-at stamp: FROZEN stays, the owner learns the path and errno.
		const { code, path, dest } = error as NodeJS.ErrnoException & { dest?: string };
		process.stderr.write(
			`unfreeze: ${escapeControl(dest ?? path ?? freezePath(homeDir))}: ${escapeControl(code ?? String(error))}\n`,
		);
		return 1;
	}
	process.stdout.write(was ? "unfrozen\n" : "not frozen\n");
	return 0;
}
