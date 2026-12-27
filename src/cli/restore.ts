import { join } from "node:path";
import { parseArgs } from "node:util";
import { callDaemon } from "../daemon/ipc";
import { escapeControl } from "../escape-control";
import { RestoreError, runRestore } from "../ops/restore";
import { CliExit, command, isParseArgsError, out, usageError } from "./command";
import { parseArgsReason } from "./linear-text";
import { RESTORE_USAGE } from "./usage";

/** `jabbu-pocket restore`; resolves with the exit code. */
export const restoreCommand = command(
	async (args: string[], homeDir: string) => {
		const { values, positionals } = parseArgs({
			args,
			options: { yes: { type: "boolean" } },
			allowPositionals: true,
		});
		const [source, ...extra] = positionals;
		if (source === undefined || extra.length > 0)
			usageError("restore needs exactly one <backup-db-path>", RESTORE_USAGE);
		const { plan, applied } = await runRestore({
			homeDir,
			source,
			yes: values.yes === true,
			probeDaemon: () => callDaemon(join(homeDir, "jabbu.sock"), { op: "status" }, 3_000),
		});
		const [from, previous] = [escapeControl(plan.source), escapeControl(plan.preRestoreDir)];
		if (!applied) {
			out(
				`restore plan: replace ${escapeControl(plan.target)} with ${from}; current files [${escapeControl(plan.moves.join(", ")) || "none"}] move to ${previous}. Re-run with --yes to apply.`,
			);
			return 3;
		}
		out(`restore_done source=${from} previous=${plan.moves.length > 0 ? previous : "-"}`);
		return 0;
	},
	(error) => {
		if (error instanceof RestoreError)
			return new CliExit(error.code === "bad_source" ? 2 : 1, `restore failed: ${escapeControl(error.message)}`);
		// A parse error is a one-line usage error like every other command (`guide.md` CLI 입력 오류):
		// the reason only, no Node positional hint and no usage dump.
		if (isParseArgsError(error))
			return new CliExit(2, `restore: ${parseArgsReason(error.message)} (jabbu-pocket --help)`);
		return undefined;
	},
);
