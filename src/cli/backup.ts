import { parseArgs } from "node:util";
import type { JabbuConfig } from "../config";
import { escapeControl } from "../escape-control";
import { DEFAULT_KEEP, runBackup } from "../ops/backup";
import { BackupError } from "../ops/backup-error";
import { OffsiteError, runOffsite } from "../ops/offsite";
import { CliExit, command, out, unreadableDatabase, warn, wholeNumber } from "./command";
import { loadConfigIfPresent } from "./home-config";

/** Runs the off-site copy and prints its lines; an off-site failure exits 4. */
async function offsiteRun(target: NonNullable<JabbuConfig["offsite"]>, homeDir: string): Promise<void> {
	const result = await runOffsite({ homeDir, target });
	for (const file of result.files) out(`offsite ${file.status} file=${escapeControl(file.name)} sha256=${file.sha256}`);
	for (const name of result.removed) out(`offsite pruned file=${escapeControl(name)}`);
	out(
		`offsite_done files=${result.files.length} removed=${result.removed.length} stamp=${escapeControl(result.stamp)}`,
	);
	if (result.retentionWarning !== undefined)
		warn(`offsite retention warning: ${escapeControl(result.retentionWarning)}`);
}

/** `jabbu-pocket backup [--keep N] [--max-bundle-bytes N]`: local backup, then the off-site copy when configured. */
export const backupCommand = command(
	async (args: string[], homeDir: string) => {
		const { values } = parseArgs({
			args,
			options: { keep: { type: "string" }, "max-bundle-bytes": { type: "string" } },
		});
		const keep = wholeNumber(values.keep, DEFAULT_KEEP, "backup: --keep must be a non-negative integer");
		const problem = "backup: --max-bundle-bytes must be a positive integer";
		const flagBytes = wholeNumber(values["max-bundle-bytes"], undefined, problem, 1);
		// The operator lever for homes whose sessions outgrew the 512MB default: config sets it, the flag overrides.
		const config = loadConfigIfPresent(homeDir);
		const maxBundleBytes = flagBytes ?? config?.maxBundleBytes;
		const result = runBackup({ homeDir, keep, ...(maxBundleBytes === undefined ? {} : { maxBundleBytes }) });
		for (const path of result.removed) out(`backup pruned path=${escapeControl(path)}`);
		out(`backup written file=${escapeControl(result.file)} bytes=${result.bytes} sha256=${result.sha256} integrity=ok`);
		if (result.bundle !== undefined)
			out(
				`backup bundle file=${escapeControl(result.bundle)} bytes=${result.bundleBytes} sha256=${result.bundleSha256}`,
			);
		out(
			`backup_done kept=${result.kept.length} removed=${result.removed.length} stamp=${escapeControl(String(result.stamp))}`,
		);
		if (config?.offsite !== undefined) await offsiteRun(config.offsite, homeDir);
		return 0;
	},
	(error) => {
		if (error instanceof OffsiteError) return new CliExit(4, `offsite failed: ${escapeControl(error.message)}`);
		if (error instanceof BackupError) return new CliExit(1, `backup failed: ${escapeControl(error.message)}`);
		return unreadableDatabase("backup")(error);
	},
);
