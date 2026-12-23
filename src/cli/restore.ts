import { join } from "node:path";
import { parseArgs } from "node:util";
import { callDaemon } from "../daemon/ipc";
import { escapeControl } from "../escape-control";
import { RestoreError, runRestore } from "../ops/restore";
import { parseArgsReason } from "./linear-text";
import { RESTORE_USAGE } from "./usage";

/** `jabbu-pocket restore`; resolves with the exit code. */
export async function restoreCommand(args: string[], homeDir: string): Promise<number> {
	let parsed: ReturnType<typeof parse>;
	try {
		parsed = parse(args);
	} catch (error) {
		// A parse error is a one-line usage error like every other command (`guide.md` CLI 입력 오류):
		// the reason only, no Node positional hint and no usage dump.
		process.stderr.write(
			`restore: ${parseArgsReason(error instanceof Error ? error.message : String(error))} (jabbu-pocket --help)\n`,
		);
		return 2;
	}
	const [source, ...extra] = parsed.positionals;
	if (source === undefined || extra.length > 0) {
		process.stderr.write(`restore needs exactly one <backup-db-path>\n${RESTORE_USAGE}`);
		return 2;
	}
	const socketPath = join(homeDir, "jabbu.sock");
	try {
		const result = await runRestore({
			homeDir,
			source,
			yes: parsed.values.yes === true,
			probeDaemon: () => callDaemon(socketPath, { op: "status" }, 3_000),
		});
		const { plan } = result;
		if (!result.applied) {
			process.stdout.write(
				`restore plan: replace ${escapeControl(plan.target)} with ${escapeControl(plan.source)}; current files [${escapeControl(plan.moves.join(", ")) || "none"}] move to ${escapeControl(plan.preRestoreDir)}. Re-run with --yes to apply.\n`,
			);
			return 3;
		}
		process.stdout.write(
			`restore_done source=${escapeControl(plan.source)} previous=${plan.moves.length > 0 ? escapeControl(plan.preRestoreDir) : "-"}\n`,
		);
		return 0;
	} catch (error) {
		if (error instanceof RestoreError) {
			process.stderr.write(`restore failed: ${escapeControl(error.message)}\n`);
			return error.code === "bad_source" ? 2 : 1;
		}
		throw error;
	}
}

function parse(args: string[]) {
	return parseArgs({ args, options: { yes: { type: "boolean" } }, allowPositionals: true, strict: true });
}
