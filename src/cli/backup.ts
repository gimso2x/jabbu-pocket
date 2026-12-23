import { parseArgs } from "node:util";
import type { JabbuConfig } from "../config";
import { escapeControl } from "../escape-control";
import { type BackupResult, DEFAULT_KEEP, runBackup } from "../ops/backup";
import { BackupError } from "../ops/backup-error";
import { OffsiteError, type OffsiteResult, runOffsite } from "../ops/offsite";
import { reportUnreadableDatabase } from "./db-error";
import { loadConfigIfPresent } from "./home-config";

/** Runs the off-site copy and prints its lines; 0 on success, 4 on any off-site failure. */
async function offsiteRun(config: JabbuConfig, homeDir: string, json: boolean): Promise<number> {
	if (config.offsite === undefined) {
		process.stderr.write("offsite: config.json has no offsite {ssh, remoteDir} section\n");
		return 2;
	}
	let result: OffsiteResult;
	try {
		result = await runOffsite({ homeDir, target: config.offsite });
	} catch (error) {
		if (error instanceof OffsiteError) {
			process.stderr.write(`offsite failed: ${escapeControl(error.message)}\n`);
			return 4;
		}
		throw error;
	}
	if (json) {
		process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
	} else {
		for (const file of result.files)
			process.stdout.write(`offsite ${file.status} file=${escapeControl(file.name)} sha256=${file.sha256}\n`);
		for (const name of result.removed) process.stdout.write(`offsite pruned file=${escapeControl(name)}\n`);
		process.stdout.write(
			`offsite_done files=${result.files.length} removed=${result.removed.length} stamp=${escapeControl(result.stamp)}\n`,
		);
	}
	if (result.retentionWarning !== undefined)
		process.stderr.write(`offsite retention warning: ${escapeControl(result.retentionWarning)}\n`);
	return 0;
}

/** `jabbu-pocket backup [--keep N] [--max-bundle-bytes N]`: local backup, then the off-site copy when configured. */
export async function backupCommand(args: string[], homeDir: string): Promise<number> {
	const { values } = parseArgs({ args, options: { keep: { type: "string" }, "max-bundle-bytes": { type: "string" } } });
	let keep = DEFAULT_KEEP;
	if (values.keep !== undefined) {
		keep = /^\d+$/.test(values.keep) ? Number(values.keep) : Number.NaN;
		if (!Number.isSafeInteger(keep)) {
			process.stderr.write("backup: --keep must be a non-negative integer\n");
			return 2;
		}
	}
	let flagBytes: number | undefined;
	if (values["max-bundle-bytes"] !== undefined) {
		const raw = values["max-bundle-bytes"];
		const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
		if (!Number.isSafeInteger(parsed) || parsed < 1) {
			process.stderr.write("backup: --max-bundle-bytes must be a positive integer\n");
			return 2;
		}
		flagBytes = parsed;
	}
	// The operator lever for homes whose sessions outgrew the 512MB default: config sets it, the flag overrides.
	const config = loadConfigIfPresent(homeDir, { checkTokens: false });
	const maxBundleBytes = flagBytes ?? config?.maxBundleBytes;
	let result: BackupResult;
	try {
		result = runBackup({ homeDir, keep, ...(maxBundleBytes === undefined ? {} : { maxBundleBytes }) });
	} catch (error) {
		if (error instanceof BackupError) {
			process.stderr.write(`backup failed: ${escapeControl(error.message)}\n`);
			return 1;
		}
		if (reportUnreadableDatabase(error, "backup")) return 1;
		throw error;
	}
	for (const path of result.removed) process.stdout.write(`backup pruned path=${escapeControl(path)}\n`);
	process.stdout.write(
		`backup written file=${escapeControl(result.file)} bytes=${result.bytes} sha256=${result.sha256} integrity=ok\n`,
	);
	if (result.bundle !== undefined)
		process.stdout.write(
			`backup bundle file=${escapeControl(result.bundle)} bytes=${result.bundleBytes} sha256=${result.bundleSha256}\n`,
		);
	process.stdout.write(
		`backup_done kept=${result.kept.length} removed=${result.removed.length} stamp=${escapeControl(String(result.stamp))}\n`,
	);
	return config?.offsite === undefined ? 0 : offsiteRun(config, homeDir, false);
}
